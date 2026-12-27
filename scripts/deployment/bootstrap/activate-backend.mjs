import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { actionsRepository } from '../../github/repository.mjs';
import { createHandoffDeploymentOutputs, verifyLifecycleBackendPublication } from '../handoff/verify-push.mjs';
import { assertDeploymentPlanBinding } from '../preflight/plan.mjs';

export {
  admitBackendActivation,
  admitBackendAdoption,
  admitBackendRecovery,
  assertManualActivationSource,
} from '../engine/backend-admission.mjs';

import {
  admitBackendActivation,
  admitBackendAdoption,
  admitBackendRecovery,
  assertAdoptedBackendOnly,
  assertBackendOnly,
  assertManualActivationSource,
  assertRestoredBackendOnly,
} from '../engine/backend-admission.mjs';

async function main(stage, env) {
  const { owner, repo, repository, repositoryId, ownerId } = actionsRepository(env);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  if (stage === 'freshness') {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 60_000 });
    const token = env.GH_TOKEN || env.GITHUB_TOKEN;
    assert.ok(token, 'Protected source freshness requires GitHub Actions read access');
    const { data: reference } = await createGitHubOctokit({ token, repository, repositoryId, timeout: 30_000 }).rest.git.getRef({
      owner,
      repo,
      ref: 'heads/main',
    });
    const liveMain = reference.object?.sha;
    assertManualActivationSource(env.CODEXIA_VERIFIED_MAIN_SHA, env.GITHUB_SHA, liveMain, git);
    await appendFile(env.GITHUB_OUTPUT, 'current=true\n');
    return;
  }
  const receipt = JSON.parse(await readFile(join(env.RUNNER_TEMP, 'reviewed-preflight/codexia-lifecycle-preflight.json'), 'utf8'));
  assert.equal(receipt.repository, repository, 'Reviewed preflight repository mismatch');
  assert.equal(receipt.repositoryId, repositoryId, 'Reviewed preflight repository ID mismatch');
  assert.equal(receipt.ownerId, ownerId, 'Reviewed preflight owner ID mismatch');
  assert.equal(receipt.sourceSha, env.GITHUB_SHA, 'Reviewed preflight source mismatch');
  const { parsePreflightRequest, readLifecycleCandidate, readLifecycleHost } = await import('../preflight/run.mjs');
  const request = parsePreflightRequest(JSON.stringify(receipt.request));
  const { plan, planSha256 } = receipt;
  const recovery = env.CODEXIA_FIRST_ACTIVATION_APPROVAL === 'PUBLISH_RESTORED_CODEXIA_BACKEND';
  const adoption = env.CODEXIA_FIRST_ACTIVATION_APPROVAL === 'ADOPT_EXISTING_CODEXIA_BACKEND';
  if (recovery) {
    assertRestoredBackendOnly(plan);
    // This entry publishes no Frontend: a restored screen is replaced by the local Bootstrap before publication.
    assert.ok(!plan.observation.changeAxes.includes('frontend'), 'The restored Frontend must already serve the certified candidate');
  } else if (adoption) assertAdoptedBackendOnly(plan);
  else {
    assert.equal(env.CODEXIA_FIRST_ACTIVATION_APPROVAL, 'ACTIVATE_CODEXIA_BACKEND');
    assertBackendOnly(plan);
  }
  assert.equal(request.intent, plan.intent);
  assert.deepEqual(request.window, plan.window);
  const grants = recovery
    ? ['maintenance', 'recovery', 'publication']
    : adoption
      ? ['database-adoption', 'publication']
      : ['first-install', 'database-use', 'publication'];
  const deployment = { plan, planSha256, approval: { planSha256, grants } };
  assertDeploymentPlanBinding(deployment);
  if (stage === 'certify') {
    const release = createHandoffDeploymentOutputs(await verifyLifecycleBackendPublication(request.backendPublisherRunId));
    await appendFile(
      env.GITHUB_OUTPUT,
      `full-image=${release.fullImage}\nfull-api-epoch=${release.fullApiEpoch}\n` +
        `verified-main-sha=${release.verifiedMainSha}\nproducer-sha=${release.producerSha}\nfull-certificate=${release.fullCertificate}\n`,
    );
    return;
  }

  assert.equal(stage, 'admit');
  const { deploymentEdgeFromEnvironment } = await import('../../release/frontend/initial-publication.mjs');
  const { planFromObservations, backendExpectedByHost } = await import('../preflight/observe.mjs');
  const releases = await readLifecycleCandidate(request);
  assert.deepEqual(
    releases.candidateBackend,
    JSON.parse(Buffer.from(env.CODEXIA_DEPLOYMENT_CERTIFICATE_B64, 'base64')),
    'Reverified backend certificate differs from the verified deployment handoff',
  );
  const { host, hostPinSha256, authSchemaQuery } = await readLifecycleHost({
    inventory: join(env.RUNNER_TEMP, 'codexia-first-activation-inventory.yml'),
    targetHost: env.CODEXIA_PREFLIGHT_TARGET_HOST,
    recovery,
    adoption,
  });
  const edgeReader = deploymentEdgeFromEnvironment(env);
  const edge = await edgeReader.observeLifecycle({ backendExpected: backendExpectedByHost(host) });
  const { readPreservationEvidence } = await import('../preflight/preservation.mjs');
  const preservationReceipt = adoption
    ? readPreservationEvidence(JSON.stringify(receipt.evidence?.preservationReceipt ?? null), host, { repository, repositoryId, ownerId })
    : null;
  const { plan: current } = planFromObservations({
    host,
    edge,
    hostPinSha256,
    ...releases,
    intent: request.intent,
    window: request.window,
    preservationReceipt,
    context: { repository, repositoryId, ownerId },
  });
  if (!recovery && !adoption)
    assert.equal(host.database.setupImage, releases.candidateBackend.image, 'First activation must use the certified owner setup image');
  const evidence = recovery
    ? admitBackendRecovery({ deployment, current, host })
    : adoption
      ? admitBackendAdoption({
          deployment,
          current,
          host,
          flags: {
            databaseAdoption: env.CODEXIA_DATABASE_ADOPTION_APPROVED === 'true',
            initialInstall: env.CODEXIA_INITIAL_INSTALL_APPROVED === 'true',
            databaseInitialization: env.CODEXIA_DATABASE_INITIALIZATION_APPROVED === 'true',
          },
        })
      : admitBackendActivation({
          deployment,
          current,
          host,
          flags: {
            initialInstall: env.CODEXIA_INITIAL_INSTALL_APPROVED === 'true',
            databaseUse: env.CODEXIA_DATABASE_INITIALIZATION_APPROVED === 'true',
          },
        });
  const name = recovery ? 'codexia-recovery-activation.json' : adoption ? 'codexia-adopt-activation.json' : 'codexia-first-activation.json';
  await writeFile(join(env.RUNNER_TEMP, name), `${JSON.stringify(recovery || adoption ? { ...evidence, authSchemaQuery } : evidence)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(
    recovery
      ? 'Protected R3 restored Backend publication admitted against the deployed Frontend.'
      : adoption
        ? 'Protected R6 existing-owner adoption admitted against the deployed Frontend.'
        : 'Protected R6 Backend-only activation admitted against the deployed Frontend.',
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main(process.argv[2], process.env);
  } catch {
    console.error('Protected Backend activation stopped at source freshness, candidate certification or exact plan admission.');
    process.exitCode = 1;
  }
}
