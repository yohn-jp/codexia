import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import { admitBootstrap, assertInitialFrontendReady, ownerSetupFrontendBindings } from './admission.mjs';

// Protected admission for the retired Actions-driven R4/R5 operations. It consumes the
// read-only plan computed by preflight/run.mjs and only then writes admission output or
// publishes the initial Frontend; the read-only Preflight path never reaches it.
export async function runProtectedBootstrap({
  bootstrapMode,
  env,
  binding,
  context,
  request,
  host,
  edge,
  edgeReader,
  config,
  candidateBackend,
  candidateFrontend,
  reviewed,
  result,
  mainSource,
  onStage,
}) {
  const { createGitHubOctokit } = await import('../../github/octokit.mjs');
  onStage('bootstrap-admission');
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
  const authContinuation =
    env.CODEXIA_BOOTSTRAP_AUTH_CONTINUATION_APPROVED === 'true' && reviewed.plan.observation.bootstrapResume !== undefined;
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
    assert.ok(
      env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID === config.accountId,
      'Canonical Worker publication credential and account must match the protected target',
    );
    ownerSetupFrontendBindings(candidateFrontend.identity, edge.origin);
    onStage('canonical-frontend-publication');
    const { publishInitialFrontend } = await import('./publish-frontend.mjs');
    const { recordComponentRelease } = await import('../../release/components/record.mjs');
    await publishInitialFrontend({
      edge: edgeReader,
      observed: edge,
      candidate: candidateFrontend,
      context,
      assertCurrentSource: mainSource,
      recordRelease: release => recordComponentRelease(release, { github: createGitHubOctokit({ token: env.GH_TOKEN }), context }),
    });
    console.log('Certified canonical frontend and immutable release record verified for initial owner enrollment');
    return;
  }
  if (bootstrapMode === 'owner-setup') {
    assertInitialFrontendReady(edge, candidateFrontend.identity);
    const { initialFrontendRelease } = await import('./publish-frontend.mjs');
    const { assertComponentReleaseRecorded } = await import('../../release/components/record.mjs');
    await assertComponentReleaseRecorded(initialFrontendRelease(candidateFrontend, context), {
      github: createGitHubOctokit({ token: env.GH_TOKEN }),
      context,
    });
  }
  const overrides =
    bootstrapMode === 'bootstrap'
      ? {
          codexia_bootstrap_stages: admission.stages,
          codexia_bootstrap_host_id: host.hostId,
          codexia_bootstrap_secret_hashes: host.topology?.secretHashes ?? {},
          codexia_owner_setup_install_intent: admission.installIntent,
          codexia_owner_setup_approved: false,
          ...(admission.installIntent &&
          plan.observation.state.D === 'absent' &&
          (host.database.state === 'missing' || (host.database.state === 'absent' && host.topology?.storagePresent === true))
            ? {
                codexia_expected_absent_database: host.database.state === 'missing' ? host.database.clusterId : 'absent',
              }
            : {}),
          ...(plan.observation.bootstrapResume
            ? {
                codexia_expected_bootstrap_resume: plan.observation.bootstrapResume,
              }
            : {}),
          ...(authContinuation ? { codexia_auth_continuation_approved: true } : {}),
        }
      : {
          codexia_owner_setup_operation: bootstrapMode,
          codexia_expected_owner_secret_set_sha256: digestEvidence(host.topology.secretHashes),
          codexia_expected_owner_setup_checkpoint: {
            ...host.database.ownerSetupCheckpoint,
            settingsSha256: host.database.settingsSha256 ?? null,
          },
        };
  if (admission.installIntent || admission.route === 'R5') {
    Object.assign(overrides, ownerSetupFrontendBindings(candidateFrontend.identity, edge.origin));
  }
  await writeFile(join(env.RUNNER_TEMP, 'codexia-bootstrap/control/admission.json'), JSON.stringify(overrides) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  console.log('Protected operation admitted for ' + admission.route);
  return;
}
