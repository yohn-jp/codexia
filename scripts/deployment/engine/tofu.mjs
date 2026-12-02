import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOST_LOCK_BUSY, HostLockBusy, underHostLock } from './host-lock.mjs';

const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !/[\n\0]/u.test(value);

/** Owner-only State credentials created by Ansible (`state-backend.yml`); checked before any tofu start. */
export function assertStateCredentials(serviceHome) {
  assert.ok(absolute(serviceHome), 'Invalid service home');
  const directory = path.join(serviceHome, '.config/codexia-opentofu');
  const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
  assert.ok(parent?.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o777) === 0o700,
    'State credential directory is missing or not owner-only');
  const files = { pgpassFile: path.join(directory, 'state.pgpass'), passphraseFile: path.join(directory, 'state.passphrase') };
  for (const file of Object.values(files)) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    assert.ok(stat?.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && stat.size > 0,
      'State credential file is missing or not an owner-only regular file');
  }
  return files;
}

/**
 * The complete OpenTofu child environment. Nothing is inherited: ambient CLOUDFLARE_*, TF_*, PG* and GitHub variables
 * never reach the child. The token is the only secret in it and exists nowhere else (HCL, State, argv, files).
 */
export function tofuEnvironment({ serviceHome, socketDirectory, cliConfigFile, dataDirectory, token }) {
  const { pgpassFile, passphraseFile } = assertStateCredentials(serviceHome);
  assert.ok([socketDirectory, cliConfigFile, dataDirectory].every(absolute) && /^[A-Za-z0-9_./-]+$/u.test(socketDirectory),
    'OpenTofu paths must be absolute and the socket directory must be URI-safe');
  assert.ok(typeof token === 'string' && token.length >= 20 && !/\s/u.test(token), 'A temporary Cloudflare API token is required');
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: dataDirectory,
    PG_CONN_STR: `postgres://codexia_state@/tofu_state?host=${socketDirectory}&sslmode=disable`,
    PGPASSFILE: pgpassFile,
    TF_VAR_state_passphrase_file: passphraseFile,
    TF_CLI_CONFIG_FILE: cliConfigFile,
    TF_DATA_DIR: dataDirectory,
    TF_IN_AUTOMATION: '1',
    CLOUDFLARE_API_TOKEN: token,
  };
}

export class ErroredStateRetained extends Error {
  constructor(file) { super('OpenTofu retained errored.tfstate; recovery needs the lineage/serial check'); this.file = file; }
}

/** errored.tfstate is secret material: owner-only, and further changes stop until it is resolved. */
export function assertNoErroredState(workingDirectory) {
  const file = path.join(workingDirectory, 'errored.tfstate');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  fs.chmodSync(file, 0o600);
  throw new ErroredStateRetained(file);
}

/**
 * Safe-push conditions for a retained State (doc: 技術成立性 実装条件). The caller pulled `remote` and `errored` in
 * separate empty directories; same lineage, strictly newer serial, same identity. Never forced.
 */
export function assertErroredStateRecoverable({ errored, remote, expectedIdentity, observedIdentity }) {
  assert.ok(errored && remote && typeof errored.lineage === 'string' && errored.lineage.length > 0,
    'Retained or remote State is unreadable');
  assert.equal(errored.lineage, remote.lineage, 'Retained State lineage differs from the remote State');
  assert.ok(Number.isSafeInteger(errored.serial) && Number.isSafeInteger(remote.serial) && errored.serial > remote.serial,
    'Retained State is not newer than the remote State');
  assert.deepEqual(observedIdentity, expectedIdentity, 'Retained State identity differs from the approved target');
  return true;
}

/** State DB loss, key loss and an empty State all return to observation and import; apply is never a fallback. */
export function assertStateAvailableForApply({ stateExists, keyReadable, importVerified }) {
  assert.ok(keyReadable, 'State encryption key is unavailable');
  assert.ok(stateExists || importVerified, 'State is absent: observe and import existing resources before apply');
}

export function redact(text, secrets) {
  return secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join('[REDACTED]'), text);
}

/** Private, temporary TF_DATA_DIR for one operation session (init → plan → apply); always removed afterwards. */
export async function withTofuDataDirectory(session) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-tofu-'));
  try { return await session(dataDirectory); } finally { fs.rmSync(dataDirectory, { recursive: true, force: true }); }
}

/**
 * Run OpenTofu under the host lock (host lock → State lock). The child sees only `tofuEnvironment`, and its output
 * is returned redacted and is never written anywhere. A busy host lock stops before OpenTofu starts.
 */
export async function runTofu({ stateDirectory, serviceHome, socketDirectory, cliConfigFile, dataDirectory, tofuBinary,
  workingDirectory, args, token, signal }) {
  assert.ok(absolute(tofuBinary) && absolute(workingDirectory) && Array.isArray(args), 'Invalid OpenTofu invocation');
  assertNoErroredState(workingDirectory);
  const env = tofuEnvironment({ serviceHome, socketDirectory, cliConfigFile, dataDirectory, token });
  const [program, ...argv] = underHostLock(stateDirectory, tofuBinary, args);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(program, argv, { cwd: workingDirectory, env, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', part => { stdout += part; });
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
    child.on('error', reject);
    child.on('close', (code, closedSignal) => resolve({ code: code ?? -1, signal: closedSignal, stdout, stderr }));
  });
  if (result.code === HOST_LOCK_BUSY) throw new HostLockBusy();
  assertNoErroredState(workingDirectory);
  return { code: result.code, signal: result.signal,
    stdout: redact(result.stdout, [token]), stderr: redact(result.stderr, [token]) };
}
