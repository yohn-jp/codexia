import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { publishInitialFrontend } from '../bootstrap/publish-frontend.mjs';
import { targetEnvironment } from '../host/common.mjs';
import { rootOperation } from '../host/root-operation.mjs';
import { runHostProgram } from './host-program.mjs';
import { authSecretInputs, baseSecretInputs } from './host-secret-inputs.mjs';

// Common local approved-stage entry; all changes go through the fixed host program.
export function bootstrapRootOperations(target, source) {
  const operations = [];
  if (source.codexia_native_host_stage === true)
    operations.push(
      rootOperation('configure-host', {
        ...(source.codexia_deploy_ssh_public_key === undefined ? {} : { deployPublicKey: source.codexia_deploy_ssh_public_key }),
      }),
    );
  if (source.codexia_bootstrap_stages.includes('base'))
    operations.push(
      rootOperation('base-runtime', {
        target,
        baseRuntimeApproved: source.codexia_base_approved === true,
        databaseInitializationApproved: source.codexia_database_initialization_approved === true,
        authRuntimeApproved: source.codexia_auth_runtime_approved === true,
        ownerSetupInstallIntent: source.codexia_owner_setup_install_intent === true,
        connectorDeferred: source.codexia_connector_deferred === true,
        expectedAbsentDatabase: source.codexia_expected_absent_database ?? null,
      }),
    );
  return operations;
}

export function hostRunner({ baseEnvironment, onProgress = null, hostProgram = runHostProgram, rootProgram }) {
  const operation = (name, target, request, timeoutMs) =>
    hostProgram({
      operation: name,
      request: { target, ...request },
      connection: { kind: 'local' },
      env: baseEnvironment,
      targetEnvironment: targetEnvironment(target),
      ...(timeoutMs && { timeoutMs }),
      onProgress,
    });
  const runAuth = (target, variables, lockHolderPid) =>
    operation('auth-runtime', target, {
      variables,
      lockHolderPid,
      ...(variables.codexia_managed_bootstrap_secrets ? {} : { inputs: authSecretInputs(variables) }),
    });
  const runBaseSecrets = (target, variables, lockHolderPid) =>
    operation('base-secrets', target, {
      inputs: baseSecretInputs(variables),
      approved: variables.codexia_secrets_approved === true,
      lockHolderPid,
    });
  const runManagedSecrets = (target, variables, lockHolderPid) =>
    operation('managed-secrets', target, {
      hostId: variables.codexia_bootstrap_host_id,
      secretHashes: variables.codexia_bootstrap_secret_hashes,
      installing: variables.codexia_owner_setup_install_intent === true && variables.codexia_database_initialization_approved === true,
      lockHolderPid,
    });
  const executeRoot = item => rootProgram(item.operation, item.request);
  const bootstrap = async (target, source) => {
    const stages = source.codexia_bootstrap_stages;
    assert.ok(
      Array.isArray(stages) && stages.every(stage => ['secrets', 'base', 'auth-runtime'].includes(stage)),
      'Invalid admitted Bootstrap stages',
    );
    const lockHolderPid = source.codexia_host_lock_holder_pid ?? null;
    const roots = bootstrapRootOperations(target, source);
    const configure = roots.find(item => item.operation === 'configure-host');
    if (configure) await executeRoot(configure);
    // The existing managed helper intentionally validates/generates credentials on every admitted Bootstrap resume.
    if (source.codexia_managed_bootstrap_secrets === true) await runManagedSecrets(target, source, lockHolderPid);
    else if (stages.includes('secrets')) await runBaseSecrets(target, source, lockHolderPid);
    const base = roots.find(item => item.operation === 'base-runtime');
    if (base) await executeRoot(base);
    if (stages.includes('auth-runtime') && source.codexia_auth_runtime_approved === true) await runAuth(target, source, lockHolderPid);
  };
  return {
    run(stage, { target, extraVarsFile, variables: defaults = {} }) {
      const variables = { ...defaults, ...(extraVarsFile && JSON.parse(fs.readFileSync(extraVarsFile, 'utf8'))) };
      if (stage === 'bootstrap') return bootstrap(target, variables);
      const lockHolderPid = variables.codexia_host_lock_holder_pid ?? null;
      if (stage === 'secrets') return runBaseSecrets(target, variables, lockHolderPid);
      if (stage === 'auth-runtime') return runAuth(target, variables, lockHolderPid);
      if (stage === 'base' && variables.codexia_backup_runtime_approved !== true)
        return executeRoot(bootstrapRootOperations(target, { ...variables, codexia_bootstrap_stages: ['base'] })[0]);
      if (stage === 'base' && variables.codexia_backup_runtime_approved === true)
        return operation('backup-runtime', target, {
          provision: true,
          expectedPolicySha256: variables.codexia_backup_expected_policy_sha256,
        });
      throw new Error('Unsupported host stage');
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
