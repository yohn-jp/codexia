import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readPreservationEvidence } from './preservation.mjs';
import { actionsRepository } from '../../github/repository.mjs';
import { digestEvidence } from './evidence-digest.mjs';
import { authSchemaFingerprint, CODEXIA_AUTH_SCHEMA } from '../../../packages/api/src/auth-schema.ts';

const run = promisify(execFile);
const env = process.env;
const positive = value => Number.isSafeInteger(value) && value > 0;
const rawHash = /^[a-f0-9]{64}$/u;
const sha = /^[a-f0-9]{40}$/u;
export const baseQuadletNames = Object.freeze(['codexia.network', 'codexia-data.network',
  'codexia-postgres.volume', 'codexia-data.volume', 'codexia-history.volume', 'codexia-db.container']);
const output = () => join(env.RUNNER_TEMP, 'codexia-lifecycle-preflight.json');

function runBinding() {
  const { repository, repositoryId, ownerId } = actionsRepository(env);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.ok(sha.test(env.GITHUB_SHA ?? '') && positive(Number(env.GITHUB_RUN_ID)) &&
    positive(Number(env.GITHUB_RUN_ATTEMPT)), 'Invalid protected workflow identity');
  assert.ok(env.CODEXIA_DEPLOYMENT_CONFIG_MODE === 'repository' &&
    rawHash.test(env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY ?? ''), 'Protected preflight requires the reviewed repository configuration identity');
  return { repository, repositoryId, ownerId, sourceSha: env.GITHUB_SHA, runId: Number(env.GITHUB_RUN_ID),
    attempt: Number(env.GITHUB_RUN_ATTEMPT), configIdentity: env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY };
}

export function parsePreflightRequest(raw) {
  const request = JSON.parse(raw);
  assert.ok(request && typeof request === 'object' && !Array.isArray(request) &&
    Object.keys(request).every(key => ['backendPublisherRunId', 'priorBackendPublisherRunId',
      'frontend', 'intent', 'window'].includes(key)), 'Invalid preflight request');
  assert.ok(positive(request.backendPublisherRunId));
  assert.ok(request.priorBackendPublisherRunId === undefined || positive(request.priorBackendPublisherRunId));
  assert.ok(['install', 'adopt', 'update', 'maintenance', 'restore'].includes(request.intent));
  const front = request.frontend;
  assert.ok(front && Object.keys(front).sort().join(',') === 'artifactDigest,artifactId,runId,verifyRunId' &&
    [front.artifactId, front.runId, front.verifyRunId].every(positive) &&
    typeof front.artifactDigest === 'string' && rawHash.test(front.artifactDigest), 'Invalid frontend artifact reference');
  if (request.window != null) {
    const window = request.window;
    assert.ok(Object.keys(window).sort().join(',') === 'id,notAfter,notBefore' &&
      typeof window.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(window.id) &&
      ['notBefore','notAfter'].every(key => typeof window[key] === 'string' &&
        new Date(window[key]).toISOString() === window[key]) &&
      Date.parse(window.notBefore) < Date.parse(window.notAfter), 'Invalid preflight window');
  }
  return request;
}

export async function readLifecycleHost({ inventory, targetHost, sshDirectory = 'codexia-ssh', recovery = false, adoption = false }) {
  const { repository, repositoryId, ownerId } = actionsRepository(env);
  const scratch = await mkdtemp(join(env.RUNNER_TEMP, 'codexia-lifecycle-'));
  try {
    const pin = (await readFile(join(env.RUNNER_TEMP, sshDirectory, 'known_hosts'), 'utf8')).trimEnd();
    assert.ok(targetHost && pin);
    const hostPinSha256 = digestEvidence({ repository, repositoryId, ownerId, target: targetHost, pin });
    const out = join(scratch, 'host.json');
    const vars = join(scratch, 'vars.json');
    let query;
    // Invoke the owning auth catalog definition with a read-only query adapter.
    // The reviewed SQL is executed in the existing PostgreSQL instance.
    await authSchemaFingerprint({ query: async (sql, parameters) => {
      assert.deepEqual(parameters, [CODEXIA_AUTH_SCHEMA]);
      assert.equal(sql.split('$1').length, 2);
      query = sql.replace('$1', "'codexia_auth'");
      return { rows: [] };
    }});
    assert.ok(query);
    const quadlets = {};
    // R4 installs only these permanent base Quadlets. The API slot is owned by
    // setup-only R5 or the certified R6/R8 deployment, not host base readiness.
    for (const name of baseQuadletNames) {
      quadlets[name] = createHash('sha256').update(await readFile(new URL('../../../deploy/quadlet/' + name, import.meta.url))).digest('hex');
    }
    const systemUnits = {};
    const systemUnitSources = {
      'codexia-api.socket': '../../../deploy/systemd/codexia-api.socket',
      'codexia-api-gate.service': '../../../deploy/systemd/codexia-api-gate.service',
      'codexia-cloudflared.service': '../../../cmd/codexiactl/assets/codexia-cloudflared.service',
    };
    for (const [name, source] of Object.entries(systemUnitSources)) {
      systemUnits[name] = createHash('sha256').update(await readFile(new URL(source, import.meta.url))).digest('hex');
    }
    await writeFile(vars, JSON.stringify({
      codexia_preflight_observation_file: out, codexia_preflight_auth_schema_query: query,
      codexia_preflight_quadlets: quadlets, codexia_preflight_system_units: systemUnits,
      codexia_preflight_recovery: recovery,
       codexia_preflight_adoption: adoption,
    }), { mode: 0o600, flag: 'wx' });
    await run('ansible-playbook', ['-i', inventory,
      'deploy/ansible/preflight-observe.yml', '--extra-vars', '@' + vars], { timeout: 180_000, maxBuffer: 2 * 1024 * 1024 });
    const host = JSON.parse(await readFile(out, 'utf8'));
    return { hostPinSha256, host, authSchemaQuery: query };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function hostObservation({ bootstrap = false } = {}) {
  const binding = runBinding();
  const { host, hostPinSha256 } = await readLifecycleHost({
    inventory: join(env.RUNNER_TEMP, bootstrap ? 'codexia-bootstrap/control/inventory.yml' : 'codexia-preflight-inventory.yml'),
    targetHost: env.CODEXIA_PREFLIGHT_TARGET_HOST,
    sshDirectory: bootstrap ? 'codexia-bootstrap/ssh' : 'codexia-ssh',
    recovery: !bootstrap && env.CODEXIA_PREFLIGHT_INTENT === 'restore',
    adoption: !bootstrap && env.CODEXIA_PREFLIGHT_INTENT === 'adopt',
  });
  await writeFile(join(env.RUNNER_TEMP, 'codexia-lifecycle-host.json'),
    JSON.stringify({ ...binding, host, hostPinSha256 }) + '\n', { mode: 0o600, flag: 'wx' });
}

async function mainSource() {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  assert.ok(token, 'Protected source check requires GitHub Actions read access');
  const { createGitHubOctokit } = await import('../../github/octokit.mjs');
  const { owner, repo } = actionsRepository(env);
  const { data: reference } = await createGitHubOctokit({ token, timeout: 30_000 }).rest.git.getRef({
    owner, repo, ref: 'heads/main',
  });
  const main = reference.object?.sha;
  assert.equal(main, env.GITHUB_SHA, 'Main changed after protected dispatch');
  return main;
}

async function certifiedAuthSchemas(sourceSha) {
  assert.ok(sha.test(sourceSha));
  const { stdout: contract } = await run('git', ['show', sourceSha + ':packages/api/src/auth-schema.ts'], { timeout: 60_000 });
  // Extract fixed catalog identities from certified source. Never execute older
  // source code on the credentialed runner.
  const values = [...contract.matchAll(/^const EXPECTED_(?:SETUP_)?AUTH_SCHEMA = "(sha256:[a-f0-9]{64})";$/gm)]
    .map(match => match[1]);
  assert.ok(values.length > 0 && new Set(values).size === values.length, 'Certified auth schema identity not found');
  return values;
}

// The ordinary component-impact gate validates source-based Frontend releases.
// A same-SHA manual configuration recertification is also valid when its
// immutable candidate is bound to the exact protected Repository Variables.
// The artifact reader independently verifies the successful main run, source,
// configuration digest and original producer before this predicate is evaluated.
export function frontendCandidateSourceEligible(identity, main, configurationIdentity, selectSource, git) {
  // A source-affect check is not configuration authority. In particular,
  // selectReleaseSource accepts an exact main SHA without a file diff.
  if (!['candidate', 'repository'].includes(identity.deploymentConfigMode) ||
      !/^[a-f0-9]{64}$/u.test(configurationIdentity ?? '') ||
      identity.deploymentConfigIdentity !== configurationIdentity) return false;
  if (identity.sourceSha === main) return true;
  return selectSource('frontend', identity.sourceSha, main, git, null).affected;
}

export async function readLifecycleCandidate(request) {
  runBinding();
  const { verifyLifecycleBackendPublication } = await import('../handoff/verify-push.mjs');
  const { verifyLifecycleFrontendArtifact } = await import('../../verification/artifacts/frontend.mjs');
  const { selectReleaseSource } = await import('../../release/components/source-gate.mjs');
  const main = await mainSource();
  const backend = await verifyLifecycleBackendPublication(request.backendPublisherRunId);
  const candidateBackend = backend.fullCertificate;
  const authSchemas = await certifiedAuthSchemas(candidateBackend.verifiedMainSha);
  const candidateFrontend = await verifyLifecycleFrontendArtifact(request.frontend, {
    expectedEpoch: candidateBackend.identity.apiEpoch,
  });
  const gitSync = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 60_000 });
  assert.ok(selectReleaseSource('backend', candidateBackend.verifiedMainSha, main, gitSync, null).affected);
  assert.ok(frontendCandidateSourceEligible(candidateFrontend.identity, main,
    env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY, selectReleaseSource, gitSync),
  'Frontend candidate is neither an impacted certified source nor an exact configuration-bound main candidate');
  let priorBackend = null;
  if (request.priorBackendPublisherRunId === request.backendPublisherRunId) priorBackend = candidateBackend;
  else if (request.priorBackendPublisherRunId) {
    try {
      priorBackend = (await verifyLifecycleBackendPublication(request.priorBackendPublisherRunId)).fullCertificate;
    } catch { /* normalized plan retains the unverified-source blocker */ }
  }
  await mainSource();
  return { candidateBackend, candidateFrontend, authSchemas, priorBackend };
}

async function candidateObservation() {
  const binding = runBinding();
  const raw = env.CODEXIA_PREFLIGHT_REQUEST ||
    JSON.stringify(await (await import('./discover.mjs')).discoverRequest(env));
  const request = parsePreflightRequest(raw);
  const candidate = await readLifecycleCandidate(request);
  await writeFile(join(env.RUNNER_TEMP, 'codexia-lifecycle-candidate.json'),
    JSON.stringify({ ...binding, request, requestSha256: digestEvidence(request), ...candidate }) + '\n', { mode: 0o600, flag: 'wx' });
}

async function planObservation({ bootstrapMode } = {}) {
  const binding = runBinding();
  const context = actionsRepository(env);
  let stage = 'request';
  try {
    await mainSource();
    stage = 'candidate-evidence';
    const candidate = JSON.parse(await readFile(join(env.RUNNER_TEMP, 'codexia-lifecycle-candidate.json'), 'utf8'));
    for (const [key, value] of Object.entries(binding)) assert.equal(candidate[key], value);
    const request = parsePreflightRequest(env.CODEXIA_PREFLIGHT_REQUEST || JSON.stringify(candidate.request));
    assert.equal(candidate.requestSha256, digestEvidence(request));
    const { candidateBackend, candidateFrontend, authSchemas } = candidate;
    stage = 'host-evidence';
    const receipt = JSON.parse(await readFile(join(env.RUNNER_TEMP, 'codexia-lifecycle-host.json'), 'utf8'));
    for (const [key, value] of Object.entries(binding)) assert.equal(receipt[key], value);
    assert.ok(rawHash.test(receipt.hostPinSha256));
    const host = receipt.host;
    assert.equal(host.format, 'codexia-lifecycle-host/v1');
    stage = 'edge-observation';
    const { createDeploymentEdge, deploymentEdgeFromEnvironment, protectedCloudflareTarget } =
      await import('../../release/frontend/initial-publication.mjs');
    const config = protectedCloudflareTarget(env);
    const edgeReader = bootstrapMode === 'publish-frontend'
      ? createDeploymentEdge({ ...config, origin: env.CODEXIA_PUBLIC_ORIGIN, accessEnv: env,
        readToken: env.CODEXIA_DEPLOYMENT_CLOUDFLARE_READ_TOKEN, workerToken: env.CLOUDFLARE_API_TOKEN,
        // Called only when the approved R5 operation stages the first Worker version.
        async readInitialWorkerAssets(artifactDigest) {
          assert.equal(artifactDigest, 'sha256:' + candidateFrontend.artifactDigest);
          const { verifyLifecycleFrontendArtifact } = await import('../../verification/artifacts/frontend.mjs');
          const { assets, ...receipt } = await verifyLifecycleFrontendArtifact(request.frontend, {
            expectedEpoch: candidateBackend.identity.apiEpoch, readPublicAssets: true,
          });
          assert.deepEqual(receipt, candidateFrontend, 'The certified frontend artifact receipt changed before upload');
          return assets;
        },
      })
      : deploymentEdgeFromEnvironment(env);
    let edge = null;
    try {
      edge = await edgeReader.observeLifecycle({
        backendExpected: host.backend?.state === 'running' ||
          (host.backend?.databaseAbsent === true && host.topology?.containers?.['codexia-api'] === true),
        ownerSetup: ['pending', 'unprepared'].includes(host.database?.authState),
      });
    } catch { /* failed or unauthorized observation is never absence */ }
    stage = 'plan';
    const { planFromObservations } = await import('./observe.mjs');
    // The reviewed, exact-source Preflight artifact carries only redacted proof.
    // For bootstrap adoption, bind that proof again to this live host and DB.
    const reviewed = bootstrapMode
      ? JSON.parse(await readFile(join(env.RUNNER_TEMP, 'reviewed-preflight/codexia-lifecycle-preflight.json'), 'utf8'))
      : null;
    const preservationReceipt = readPreservationEvidence(reviewed
      ? JSON.stringify(reviewed.evidence?.preservationReceipt ?? null)
      : env.CODEXIA_DEPLOYMENT_PRESERVATION, host, context);
    const result = planFromObservations({ host, edge, hostPinSha256: receipt.hostPinSha256,
      candidateBackend, candidateFrontend, authSchemas, priorBackend: candidate.priorBackend,
      intent: request.intent, window: request.window ?? null,
      preservationReceipt, context: { ...context, configIdentity: binding.configIdentity } });
    await mainSource();
    if (bootstrapMode) {
      const { createGitHubOctokit } = await import('../../github/octokit.mjs');
      stage = 'bootstrap-admission';
      const { admitBootstrap, ownerSetupFrontendBindings, assertInitialFrontendReady } = await import('../bootstrap/admission.mjs');
      const { plan } = result;
      if (bootstrapMode !== 'bootstrap') {
        assert.equal(host.database.setupImage, candidateBackend.image, 'Owner setup must use the certified installation image');
      }
      for (const field of ['repository', 'repositoryId', 'ownerId', 'sourceSha', 'configIdentity']) {
        assert.equal(reviewed[field], binding[field], 'Reviewed preflight source or repository mismatch');
      }
      assert.equal(reviewed.runId, Number(env.CODEXIA_BOOTSTRAP_PREFLIGHT_RUN_ID));
      assert.equal(reviewed.attempt, Number(env.CODEXIA_BOOTSTRAP_PREFLIGHT_ATTEMPT));
      assert.equal(reviewed.planSha256, env.CODEXIA_BOOTSTRAP_PLAN_SHA256);
      const authContinuation = env.CODEXIA_BOOTSTRAP_AUTH_CONTINUATION_APPROVED === 'true' &&
        reviewed.plan.observation.bootstrapResume !== undefined;
      const admission = admitBootstrap({
        mode: bootstrapMode,
        plan: reviewed.plan,
        planSha256: reviewed.planSha256,
        current: plan,
        topology: host.topology,
        initializeDatabase: env.CODEXIA_BOOTSTRAP_DATABASE_INITIALIZATION_APPROVED === 'true',
        resumeAuthOnly: authContinuation,
      });
      if (bootstrapMode === 'publish-frontend') {
        assert.equal(env.CODEXIA_INITIAL_FRONTEND_APPROVAL, 'PUBLISH_INITIAL_FRONTEND');
        assert.equal(request.intent, 'install');
        assert.ok(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID === config.accountId,
          'Canonical Worker publication credential and account must match the protected target');
        ownerSetupFrontendBindings(candidateFrontend.identity.oauthConfigIdentity, edge.origin);
        stage = 'canonical-frontend-publication';
        const { publishInitialFrontend } = await import('../bootstrap/publish-frontend.mjs');
        const { recordComponentRelease } = await import('../../release/components/record.mjs');
        await publishInitialFrontend({ edge: edgeReader, observed: edge, candidate: candidateFrontend, context,
          assertCurrentSource: mainSource,
          recordRelease: release => recordComponentRelease(release, { github: createGitHubOctokit({ token: env.GH_TOKEN }), context }),
        });
        console.log('Certified canonical frontend and immutable release record verified for initial owner enrollment');
        return;
      }
      if (bootstrapMode === 'owner-setup') {
        assertInitialFrontendReady(edge, candidateFrontend.identity);
        const { initialFrontendRelease } = await import('../bootstrap/publish-frontend.mjs');
        const { assertComponentReleaseRecorded } = await import('../../release/components/record.mjs');
        await assertComponentReleaseRecorded(initialFrontendRelease(candidateFrontend, context),
          { github: createGitHubOctokit({ token: env.GH_TOKEN }), context });
      }
      const overrides = bootstrapMode === 'bootstrap' ? {
        codexia_bootstrap_stages: admission.stages,
        codexia_bootstrap_host_id: host.hostId,
        codexia_bootstrap_secret_hashes: host.topology?.secretHashes ?? {},
        codexia_owner_setup_install_intent: admission.installIntent,
        codexia_owner_setup_approved: false,
        ...(admission.installIntent && plan.observation.state.D === 'absent' &&
          (host.database.state === 'missing' || (host.database.state === 'absent' && host.topology?.storagePresent === true)) ? {
          codexia_expected_absent_database: host.database.state === 'missing' ? host.database.clusterId : 'absent',
        } : {}),
        ...(plan.observation.bootstrapResume ? {
          codexia_expected_bootstrap_resume: plan.observation.bootstrapResume,
        } : {}),
        ...(authContinuation ? { codexia_auth_continuation_approved: true } : {}),
      } : {
        codexia_owner_setup_operation: bootstrapMode,
        codexia_expected_owner_secret_set_sha256: digestEvidence(host.topology.secretHashes),
        codexia_expected_owner_setup_checkpoint: {
          ...host.database.ownerSetupCheckpoint,
          settingsSha256: host.database.settingsSha256 ?? null,
        },
      };
      if (admission.installIntent || admission.route === 'R5') {
        Object.assign(overrides, ownerSetupFrontendBindings(candidateFrontend.identity.oauthConfigIdentity, edge.origin));
      }
      await writeFile(join(env.RUNNER_TEMP, 'codexia-bootstrap/control/admission.json'),
        JSON.stringify(overrides) + '\n', { mode: 0o600, flag: 'wx' });
      console.log('Protected operation admitted for ' + admission.route);
      return;
    }
    await writeFile(output(), JSON.stringify({ ...binding, management: env.CODEXIA_PREFLIGHT_MANAGEMENT, request, ...result,
      evidence: { ...result.evidence, ...(result.plan.requiresPreservation && preservationReceipt ? { preservationReceipt } : {}) },
    }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log('Read-only lifecycle candidate route: ' + result.plan.candidateRoute +
      '; evidence blockers: ' + (result.plan.blockers.join(', ') || 'none') +
      '; no mutation authority granted');
    if (result.plan.route === 'R0' &&
      (result.plan.candidateRoute === 'R0' || result.plan.blockers.some(reason => reason !== 'approval-required'))) process.exitCode = 1;
  } catch {
    await writeFile(output(), JSON.stringify({ ...binding, format: 'codexia-lifecycle-preflight-failure/v1',
      route: 'R0', reason: stage, observedAt: new Date().toISOString() }) + '\n', { mode: 0o600, flag: 'wx' });
    console.error('Lifecycle operation stopped at ' + stage);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (process.argv[2] === 'candidate') await candidateObservation();
    else if (process.argv[2] === 'host') await hostObservation();
    else if (process.argv[2] === 'plan') await planObservation();
    else if (process.argv[2] === 'bootstrap-host') await hostObservation({ bootstrap: true });
    else if (process.argv[2] === 'initial-frontend') await planObservation({ bootstrapMode: 'publish-frontend' });
    else if (process.argv[2] === 'bootstrap-admission') await planObservation({
      bootstrapMode: env.CODEXIA_BOOTSTRAP_MODE,
    });
    else throw new Error('Unknown lifecycle preflight operation');
  } catch {
    console.error('Protected lifecycle operation failed');
    process.exitCode = 1;
  }
}
