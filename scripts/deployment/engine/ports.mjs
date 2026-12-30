import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { publishInitialFrontend } from '../bootstrap/publish-frontend.mjs';
import { AnsibleFailure, runAnsibleProcess, summarizeAnsibleOutput } from './ansible-process.mjs';
import { ansibleCommand, playbookCommand } from './phases.mjs';

export { AnsibleFailure, summarizeAnsibleOutput };

// Minimal canonical adapters that call the existing implementations (Ansible, lifecycle.mjs, the initial Worker
// publication). They are the ports `runDeployment` needs; observation and credential acquisition stay with the caller.

/** Closed-environment Ansible runner (a port: tests and the local Bootstrap can substitute the binary). */
export function ansibleRunner({ binary = 'ansible-playbook', repositoryRoot, inventory, baseEnvironment, onProgress = null }) {
  const spawnPlaybook = (label, { program, args, env }, lock) =>
    runAnsibleProcess({
      label,
      program: binary === 'ansible-playbook' ? program : binary,
      args,
      cwd: repositoryRoot,
      env: { ...baseEnvironment, ...env },
      stdio: lock ? lock.stdio : undefined,
      onProgress,
    });
  return {
    playbook: (playbook, { target, extraVarsFile }, lock) =>
      spawnPlaybook(playbook, playbookCommand({ inventory, playbook, target, extraVarsFile }), lock),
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
  assert.equal(
    createHash('sha256').update(archive).digest('hex'),
    admitted.frontend.archiveSha256,
    'The Frontend archive changed after verification',
  );
  const assets = await readArtifactFiles(archive);
  const identityFile = assets.get('desktop/update-identity.json');
  assert.ok(
    identityFile && isDeepStrictEqual(JSON.parse(identityFile.toString('utf8')), admitted.frontend.identity),
    'The Frontend archive does not contain the admitted identity',
  );
  return assets;
}

const regularFile = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Native lifecycle port. `lifecycle.mjs` owns the journal (`deploy-transaction.json`), its host lock and rollback:
 * recovery runs it as `recover` (a no-op without an intent) and fails closed on anything it cannot verify.
 */
export function lifecyclePort({
  stateDirectory,
  quadletDirectory,
  lifecycleScript,
  target,
  baseEnvironment,
  nodeBinary = process.execPath,
  currentCandidate = () => undefined,
}) {
  assert.ok(
    [stateDirectory, quadletDirectory, lifecycleScript].every(file => path.isAbsolute(file)),
    'Lifecycle paths must be absolute',
  );
  const environment = () => ({
    ...baseEnvironment,
    CODEXIA_PUSH_STATE_DIR: stateDirectory,
    CODEXIA_PUSH_QUADLET_DIR: quadletDirectory,
    CODEXIA_TARGET_REPOSITORY: target.repository,
    CODEXIA_TARGET_REPOSITORY_ID: String(target.repositoryId),
    CODEXIA_TARGET_OWNER_ID: String(target.ownerId),
  });
  return {
    journalPresent: async () => regularFile(path.join(stateDirectory, 'deploy-transaction.json')),
    recover: () =>
      new Promise((resolve, reject) => {
        const image = currentCandidate();
        const child = spawn(nodeBinary, [lifecycleScript, 'recover', ...(image ? [image] : [])], { env: environment(), stdio: 'ignore' });
        child.on('error', reject);
        child.on('close', code =>
          code === 0 ? resolve() : reject(new Error('Native lifecycle recovery stopped; the journal is retained')),
        );
      }),
    observeRelease: async () => {
      const file = path.join(stateDirectory, 'deployed-release.json');
      return regularFile(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')).image ?? null) : null;
    },
  };
}

/**
 * Frontend publication through the existing initial-publication implementation. The archive and identity come from
 * the Admission result; the producer receipt may only restate the same certified digest.
 */
export function initialFrontendPublisher({ edge, observeEdge, producer, recordRelease, assertCurrentSource, ensureWorkerRoutes }) {
  return async ({ admitted }) => {
    assert.equal(
      producer?.artifactDigest,
      admitted.frontend.archiveSha256,
      'The producer receipt does not describe the admitted Frontend archive',
    );
    const candidate = {
      identity: admitted.frontend.identity,
      artifactDigest: admitted.frontend.archiveSha256,
      runId: producer.runId,
      producerAttempt: producer.producerAttempt,
      artifactId: producer.artifactId,
    };
    const [assets, observed] = await Promise.all([verifiedAssets(admitted), observeEdge()]);
    return publishInitialFrontend({
      edge,
      observed,
      candidate,
      context: admitted.target,
      assertCurrentSource,
      recordRelease,
      assets,
      ensureWorkerRoutes,
    });
  };
}

/**
 * Ordinary Frontend update (a running Backend, or none for a protected restore) through the existing edge client:
 * the verified archive is re-hashed, staged without traffic, then promoted with the ingress/Worker boundary checks.
 * Initial R5 publication has its own adapter above and its own approval.
 */
export function normalFrontendPublisher({ edge, observeEdge, recovery = false }) {
  return async ({ admitted }) => {
    const [assets, observed] = await Promise.all([verifiedAssets(admitted), observeEdge()]);
    const artifactDigest = `sha256:${admitted.frontend.archiveSha256}`;
    assert.ok(
      observed?.deployment?.versionId && (recovery ? !observed.backend : observed.backend),
      recovery
        ? 'A restored Frontend update requires an unpublished Backend and an existing Worker version'
        : 'An ordinary Frontend update requires a running Backend and an existing Worker version',
    );
    const staged = await edge.stage({ previousVersionId: observed.deployment.versionId, artifactDigest, assets });
    await edge.deployNormalVersion({ observed, staged, artifactDigest, recovery });
    return { deployed: true };
  };
}
