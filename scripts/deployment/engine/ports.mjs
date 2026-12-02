import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ansibleCommand } from './phases.mjs';
import { publishInitialFrontend } from '../bootstrap/publish-frontend.mjs';

// Minimal canonical adapters that call the existing implementations (Ansible, lifecycle.mjs, the initial Worker
// publication). They are the ports `runDeployment` needs; observation and credential acquisition stay with the caller.

/** Closed-environment Ansible runner (a port: tests and the local Bootstrap can substitute the binary). */
export function ansibleRunner({ binary = 'ansible-playbook', repositoryRoot, inventory, baseEnvironment }) {
  return {
    run(stage, { target, extraVarsFile }, lock) {
      const { program, args, env } = ansibleCommand({ inventory, stage, target, extraVarsFile });
      return new Promise((resolve, reject) => {
        const child = spawn(binary === 'ansible-playbook' ? program : binary, args, { cwd: repositoryRoot,
          env: { ...baseEnvironment, ...env }, stdio: lock ? lock.stdio : ['ignore', 'pipe', 'pipe'] });
        child.stdout.resume(); child.stderr.resume();
        child.on('error', reject);
        child.on('close', code => (code === 0 ? resolve() : reject(new Error(`Ansible stage ${stage} failed`))));
      });
    },
  };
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
    // The bytes to publish are the verified snapshot, re-hashed immediately before publication.
    const archive = admitted.frontend.archive;
    assert.equal(createHash('sha256').update(archive).digest('hex'), admitted.frontend.archiveSha256, 'The Frontend archive changed after verification');
    return publishInitialFrontend({ edge, observed: await observeEdge(), candidate, context: admitted.target, assertCurrentSource, recordRelease, archive });
  };
}

/**
 * Ordinary Frontend update (a running Backend and an existing Worker version) through the existing edge client:
 * the verified archive is re-hashed, staged without traffic, then promoted with the ingress/Worker boundary checks.
 * Initial R5 publication has its own adapter above and its own approval.
 */
export function normalFrontendPublisher({ edge, observeEdge }) {
  return async ({ admitted }) => {
    const archive = admitted.frontend.archive;
    assert.equal(createHash('sha256').update(archive).digest('hex'), admitted.frontend.archiveSha256, 'The Frontend archive changed after verification');
    const artifactDigest = 'sha256:' + admitted.frontend.archiveSha256;
    const observed = await observeEdge();
    assert.ok(observed?.backend && observed.deployment?.versionId, 'An ordinary Frontend update requires a running Backend and an existing Worker version');
    const staged = await edge.stage({ previousVersionId: observed.deployment.versionId, artifactDigest, archive });
    await edge.deployNormalVersion({ observed, staged, artifactDigest });
    return { deployed: true };
  };
}
