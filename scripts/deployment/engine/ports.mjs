import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { ansibleCommand, playbookCommand } from './phases.mjs';
import { publishInitialFrontend } from '../bootstrap/publish-frontend.mjs';

// Minimal canonical adapters that call the existing implementations (Ansible, lifecycle.mjs, the initial Worker
// publication). They are the ports `runDeployment` needs; observation and credential acquisition stay with the caller.

/** A failed Ansible run keeps what the operator needs (stage, failing task, redacted message) and nothing secret. */
export class AnsibleFailure extends Error {
  constructor({ label, code, signal, task, message, unreachable }) {
    super(`Ansible ${label} failed${task ? ` at task "${task}"` : ''}${message ? `: ${message}` : ''}`);
    this.code = unreachable ? 'ANSIBLE_UNREACHABLE' : 'ANSIBLE_STAGE_FAILED';
    this.label = label; this.exitCode = code; this.signal = signal; this.task = task ?? null; this.detail = message ?? null;
  }
}

const OUTPUT_TAIL = 64 * 1024;
const redactOutput = text => text.replace(/age1[0-9a-z]{20,}|AGE-SECRET-KEY-[0-9A-Z]+|[A-Za-z0-9_-]{32,}|((?:token|secret|password|passphrase|grant|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu, (match, key) => (key ? `${key}[redacted]` : '[redacted]'));

/** Reads the failing task and message out of Ansible's output (no_log tasks print only "censored", which is kept as is). */
export function summarizeAnsibleOutput(output) {
  const text = redactOutput(output).replace(/\u001b\[[0-9;]*m/gu, '');
  const tasks = [...text.matchAll(/^TASK \[([^\]\n]{1,160})\]/gmu)];
  const fatal = /(fatal: \[[^\]]*\]: (FAILED|UNREACHABLE)! => )(\{[^\n]{0,600})/u.exec(text);
  const message = fatal ? (/"msg": "([^"]{0,300})"/u.exec(fatal[3]) ?? [])[1] ?? null : null;
  return { task: tasks.at(-1)?.[1] ?? null, message, unreachable: fatal?.[2] === 'UNREACHABLE' };
}

/** Closed-environment Ansible runner (a port: tests and the local Bootstrap can substitute the binary). */
export function ansibleRunner({ binary = 'ansible-playbook', repositoryRoot, inventory, baseEnvironment }) {
  const spawnPlaybook = (label, { program, args, env }, lock) => new Promise((resolve, reject) => {
    const child = spawn(binary === 'ansible-playbook' ? program : binary, args, { cwd: repositoryRoot,
      env: { ...baseEnvironment, ...env }, stdio: lock ? lock.stdio : ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keep = part => { tail = (tail + part).slice(-OUTPUT_TAIL); };
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    child.on('error', error => reject(Object.assign(new Error(`Ansible ${label} could not start: ${error.code ?? error.message}`), { code: 'ANSIBLE_START_FAILED' })));
    child.on('close', (code, signal) => (code === 0 ? resolve() : reject(new AnsibleFailure({ label, code, signal, ...summarizeAnsibleOutput(tail) }))));
  });
  return {
    playbook: (playbook, { target, extraVarsFile }, lock) => spawnPlaybook(playbook, playbookCommand({ inventory, playbook, target, extraVarsFile }), lock),
    run(stage, { target, extraVarsFile }, lock) {
      const { program, args, env } = ansibleCommand({ inventory, stage, target, extraVarsFile });
      return spawnPlaybook(`stage ${stage}`, { program, args, env }, lock);
    },
  };
}


/**
 * The files the Worker receives are exactly the verified archive's files: the ZIP is re-hashed immediately before use,
 * read in memory, and its embedded identity must be the admitted Frontend identity.
 */
async function verifiedAssets(admitted) {
  const archive = Buffer.from(admitted.frontend.archive);
  assert.equal(createHash('sha256').update(archive).digest('hex'), admitted.frontend.archiveSha256, 'The Frontend archive changed after verification');
  const assets = await readArtifactFiles(archive);
  const identityFile = assets.get('desktop/update-identity.json');
  assert.ok(identityFile && isDeepStrictEqual(JSON.parse(identityFile.toString('utf8')), admitted.frontend.identity),
    'The Frontend archive does not contain the admitted identity');
  return assets;
}

const regularFile = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Native lifecycle port. `lifecycle.mjs` owns the journal (`deploy-transaction.json`), its host lock and rollback:
 * recovery runs it as `recover` (a no-op without an intent) and fails closed on anything it cannot verify.
 */
export function lifecyclePort({ stateDirectory, quadletDirectory, lifecycleScript, target, baseEnvironment, nodeBinary = process.execPath }) {
  assert.ok([stateDirectory, quadletDirectory, lifecycleScript].every(file => path.isAbsolute(file)), 'Lifecycle paths must be absolute');
  const environment = () => ({ ...baseEnvironment, CODEXIA_PUSH_STATE_DIR: stateDirectory, CODEXIA_PUSH_QUADLET_DIR: quadletDirectory,
    CODEXIA_TARGET_REPOSITORY: target.repository, CODEXIA_TARGET_REPOSITORY_ID: String(target.repositoryId), CODEXIA_TARGET_OWNER_ID: String(target.ownerId) });
  return {
    journalPresent: async () => regularFile(path.join(stateDirectory, 'deploy-transaction.json')),
    recover: () => new Promise((resolve, reject) => {
      const child = spawn(nodeBinary, [lifecycleScript, 'recover'], { env: environment(), stdio: 'ignore' });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve() : reject(new Error('Native lifecycle recovery stopped; the journal is retained'))));
    }),
    observeRelease: async () => {
      const file = path.join(stateDirectory, 'deployed-release.json');
      return regularFile(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).image ?? null : null;
    },
  };
}

/**
 * Frontend publication through the existing initial-publication implementation. The archive and identity come from
 * the Admission result; the producer receipt may only restate the same certified digest.
 */
export function initialFrontendPublisher({ edge, observeEdge, producer, recordRelease, assertCurrentSource }) {
  return async ({ admitted }) => {
    assert.equal(producer?.artifactDigest, admitted.frontend.archiveSha256, 'The producer receipt does not describe the admitted Frontend archive');
    const candidate = { identity: admitted.frontend.identity, artifactDigest: admitted.frontend.archiveSha256,
      runId: producer.runId, producerAttempt: producer.producerAttempt, artifactId: producer.artifactId };
    const assets = await verifiedAssets(admitted);
    return publishInitialFrontend({ edge, observed: await observeEdge(), candidate, context: admitted.target, assertCurrentSource, recordRelease, assets });
  };
}

/**
 * Ordinary Frontend update (a running Backend and an existing Worker version) through the existing edge client:
 * the verified archive is re-hashed, staged without traffic, then promoted with the ingress/Worker boundary checks.
 * Initial R5 publication has its own adapter above and its own approval.
 */
export function normalFrontendPublisher({ edge, observeEdge }) {
  return async ({ admitted }) => {
    const assets = await verifiedAssets(admitted);
    const artifactDigest = 'sha256:' + admitted.frontend.archiveSha256;
    const observed = await observeEdge();
    assert.ok(observed?.backend && observed.deployment?.versionId, 'An ordinary Frontend update requires a running Backend and an existing Worker version');
    const staged = await edge.stage({ previousVersionId: observed.deployment.versionId, artifactDigest, assets });
    await edge.deployNormalVersion({ observed, staged, artifactDigest });
    return { deployed: true };
  };
}
