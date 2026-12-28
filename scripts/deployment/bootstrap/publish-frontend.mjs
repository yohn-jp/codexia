import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { buildComponentReleaseRecord } from '../../release/components/record-model.mjs';
import { observeUntil } from '../../release/frontend/initial-publication.mjs';
import { assertInitialFrontendReady, initialFrontendNeedsPublication } from './admission.mjs';

export function initialFrontendRelease(candidate, context) {
  const { identity, runId, producerAttempt, artifactId, artifactDigest } = candidate;
  // The lifecycle artifact verifier certifies a main workflow_run producer.
  // Bind the immutable release to its certified source, not the later dispatch.
  return buildComponentReleaseRecord(
    'frontend',
    identity.sourceSha,
    identity,
    {
      event: 'workflow_run',
      sourceSha: identity.sourceSha,
      version: identity.version,
      workflowRunId: runId,
      workflowAttempt: producerAttempt,
      artifactId,
      artifactDigest,
      profile: identity.profile,
      apiEpoch: identity.apiEpoch,
    },
    undefined,
    context,
  );
}

/** Called only after the protected R5 controller has admitted the exact plan. */
export async function publishInitialFrontend({
  edge,
  observed: observedBefore,
  candidate,
  context,
  assertCurrentSource = async () => {},
  recordRelease,
  assets,
  ensureWorkerRoutes,
  wait,
}) {
  let observed = observedBefore;
  const release = initialFrontendRelease(candidate, context);
  const needsPublication = initialFrontendNeedsPublication(observed, candidate.identity, candidate.artifactDigest);
  await assertCurrentSource();
  let stagedVersionId;
  if (needsPublication) {
    const artifactDigest = `sha256:${candidate.artifactDigest}`;
    const staged = await edge.stage({
      previousVersionId: observed.deployment?.versionId ?? null,
      artifactDigest,
      assets,
    });
    await assertCurrentSource();
    // Cloudflare accepts a route to the Worker only once its first version exists. The routes are declared after the candidate
    // upload and before the deployment; the deployment is bound to the ingress observed after that.
    if (ensureWorkerRoutes) {
      await ensureWorkerRoutes();
      observed = await edge.observeLifecycle({ backendExpected: false, ownerSetup: true });
    }
    stagedVersionId = staged.versionId;
    await edge.deployForOwnerEnrollment({ observed, staged, artifactDigest });
  }
  // The deployment was accepted above. While reads still show the approved previous state, nothing is sent again and
  // nothing is recorded. A third Worker version stops here; a third screen identity ends the wait and is refused below.
  const previousVersionId = observed.deployment?.versionId ?? null;
  const previousFrontend = observed.frontend ?? null;
  const promoted = after => {
    assert.equal(after.ingressDigest, observed.ingressDigest, 'Canonical ingress changed during frontend publication');
    if (!needsPublication) return true;
    const versionId = after.deployment?.versionId ?? null;
    assert.ok(versionId === previousVersionId || versionId === stagedVersionId, 'Frontend Worker version changed after publication');
    const frontend = after.frontend ?? null;
    if (isDeepStrictEqual(frontend, candidate.identity)) return versionId === stagedVersionId;
    return frontend !== null && !isDeepStrictEqual(frontend, previousFrontend);
  };
  const after = await observeUntil(() => edge.observeLifecycle({ backendExpected: false, ownerSetup: true }), promoted, wait);
  assertInitialFrontendReady(after, candidate.identity, candidate.artifactDigest);
  // The bound may end the wait on the previous state: only the promoted version is ever recorded.
  assert.equal(
    after.deployment?.versionId ?? null,
    needsPublication ? stagedVersionId : previousVersionId,
    'Cloudflare did not show the published Frontend Worker version',
  );
  await assertCurrentSource();
  await recordRelease(release);
  return { deployed: needsPublication, releaseTag: release.tag };
}
