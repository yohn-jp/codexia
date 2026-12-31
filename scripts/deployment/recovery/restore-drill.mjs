#!/usr/bin/env node
// Independent Restic restore drill controller. backup.sh owns restore, database isolation and cleanup.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { aquaToolIdentity } from '../../shared/aqua.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const backupProgram = `${root}deploy/backup/backup.sh`;
const isHex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const absolute = value => typeof value === 'string' && value.startsWith('/') && !value.includes('\n') && !value.includes('\r');

async function protectedPath(file, directory) {
  const stat = await lstat(file).catch(error =>
    error.code === 'ENOENT'
      ? null
      : (() => {
          throw new Error(`Recovery input cannot be inspected (${error.code})`);
        })(),
  );
  assert.ok(
    stat && (directory ? stat.isDirectory() : stat.isFile()) && !stat.isSymbolicLink(),
    'Independent Restic settings must be present without symlinks',
  );
  assert.equal(stat.uid, process.getuid(), 'Independent Restic settings must belong to the recovery user');
  assert.equal(stat.mode & 0o777, directory ? 0o700 : 0o600, 'Independent Restic settings have unsafe permissions');
}

async function readRequest() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [backupProgram, ...args], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const out = [];
    child.stdout.on('data', value => out.push(value));
    child.on('error', error => reject(new Error(`Restic restore drill could not start (${error.code})`)));
    child.on('close', code =>
      code === 0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(`Restic restore drill failed (${code ?? 'signal'})`)),
    );
  });
}

function oneLine(lines, pattern, label) {
  const found = lines.filter(line => pattern.test(line));
  assert.equal(found.length, 1, `Restore evidence is missing or ambiguous: ${label}`);
  return found[0];
}

export async function runRestoreDrill(request, env = process.env) {
  assert.equal(request?.approved, true, 'Explicit restore drill approval is required');
  assert.ok(Number.isSafeInteger(request.revision) && request.revision > 0, 'A positive Restic revision is required');
  assert.ok(isHex(request.snapshotId), 'One exact Restic snapshot ID is required');
  const candidate = request.candidateImage;
  const candidateReady = request.candidateApiReady === true;
  if (candidate !== undefined) {
    const imageRepository = env.CODEXIA_IMAGE_REPOSITORY;
    assert.ok(
      typeof imageRepository === 'string' && /^ghcr\.io\/[a-z0-9][a-z0-9-]*\/codexia-backend$/u.test(imageRepository),
      'The admitted Full image repository is unavailable',
    );
    assert.ok(
      typeof candidate === 'string' &&
        candidate.startsWith(`${imageRepository}@sha256:`) &&
        /^ghcr\.io\/[a-z0-9][a-z0-9-]*\/codexia-backend@sha256:[a-f0-9]{64}$/u.test(candidate),
      'The optional candidate must be a fixed Full image digest for the admitted repository',
    );
  }
  if (candidateReady)
    assert.ok(
      candidate !== undefined &&
        absolute(request.candidateSettings) &&
        absolute(request.candidateIntrospectionSecretFile) &&
        absolute(request.candidateAuthSecretFile),
      'Candidate API readiness inputs are incomplete',
    );
  const home = env.HOME;
  assert.ok(absolute(home), 'The independent recovery home is unavailable');
  const config = `${home}/.config/codexia-backup`;
  const resticRoot = `${config}/restic`;
  const revisionDirectory = `${resticRoot}/${request.revision}`;
  await protectedPath(config, true);
  await protectedPath(resticRoot, true);
  await protectedPath(revisionDirectory, true);
  for (const name of ['repository', 'password', 'repository-id']) await protectedPath(`${revisionDirectory}/${name}`, false);

  const restic = `${home}/.local/bin/restic`;
  const approvedVersion = aquaToolIdentity('restic', { platform: 'linux', arch: 'x64' }).version;
  await access(restic, constants.X_OK).catch(() => {
    throw new Error(`Install the approved Restic ${approvedVersion} binary on the independent recovery host`);
  });
  const version = await new Promise((resolve, reject) => {
    const child = spawn(restic, ['version'], { env: { PATH: '/usr/bin:/bin', HOME: home }, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', value => chunks.push(value));
    child.on('error', () => reject(new Error('The approved Restic binary could not start')));
    child.on('close', code =>
      code === 0 ? resolve(Buffer.concat(chunks).toString('utf8').trim()) : reject(new Error('The approved Restic binary failed')),
    );
  });
  assert.equal(
    version.split(' ', 3).slice(0, 2).join(' '),
    `restic ${approvedVersion}`,
    'The independent recovery Restic version is not admitted',
  );

  const args = ['restic-drill', String(request.revision), request.snapshotId, '--approved'];
  if (candidate !== undefined) args.push('--candidate-full-image', candidate);
  if (candidateReady) {
    args.push(
      '--candidate-api-ready',
      '--candidate-runtime-settings',
      request.candidateSettings,
      '--candidate-introspection-secret-file',
      request.candidateIntrospectionSecretFile,
      '--candidate-auth-secret-file',
      request.candidateAuthSecretFile,
    );
  }
  const output = await run(args, {
    PATH: `${home}/.local/bin:/usr/bin:/bin`,
    HOME: home,
    CODEXIA_IMAGE_REPOSITORY: env.CODEXIA_IMAGE_REPOSITORY ?? '',
  });
  const lines = output.trim().split('\n');
  assert.ok(lines.includes('Isolated restore verified: database fingerprint matches'), 'Isolated database fingerprint did not match');
  const repositoryId = oneLine(lines, /^Verified Restic repository ID: [a-f0-9]{64}$/u, 'repository ID')
    .split(' ')
    .at(-1);
  const dumpSha256 = oneLine(lines, /^Verified Restic dump sha256: [a-f0-9]{64}$/u, 'dump SHA-256')
    .split(' ')
    .at(-1);
  const databaseFingerprint = oneLine(lines, /^Verified database logical sha256: [a-f0-9]{64}$/u, 'database fingerprint')
    .split(' ')
    .at(-1);
  assert.ok(
    lines.includes(`Verified Restic snapshot ID: ${request.snapshotId}`),
    'The verified snapshot differs from the selected snapshot',
  );
  if (candidateReady) assert.ok(lines.includes('Isolated candidate API readiness verified'), 'Candidate API readiness is missing');

  const receipt = {
    format: 'codexia-restore-receipt/v2',
    repositoryId,
    snapshotId: request.snapshotId,
    databaseFingerprint,
    dumpSha256,
    databaseLogicalSha256: databaseFingerprint,
    ...(candidateReady ? { readyImageDigest: candidate.split('@').at(-1), directSchemaDiffVerified: true } : {}),
  };
  if (request.receiptFile !== undefined) {
    assert.ok(absolute(request.receiptFile), 'Restore receipt path must be absolute');
    const bytes = `${JSON.stringify(receipt)}\n`;
    await writeFile(request.receiptFile, bytes, { flag: 'wx', mode: 0o600 }).catch(error => {
      if (error.code === 'EEXIST') throw new Error('Refusing to overwrite existing restore evidence');
      throw new Error(`Restore receipt could not be written (${error.code})`);
    });
    const written = await lstat(request.receiptFile);
    assert.ok(
      written.isFile() && !written.isSymbolicLink() && (written.mode & 0o777) === 0o600 && written.uid === process.getuid(),
      'Restore receipt is not private',
    );
  }
  return receipt;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await runRestoreDrill(await readRequest());
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.message ?? 'Restore drill failed'}\n`);
    process.exitCode = 1;
  }
}
