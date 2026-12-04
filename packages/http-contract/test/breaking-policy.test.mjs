import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approvedEpochTransition,
  assertBreakingComparison,
  assertCandidateManifestEpoch,
  assertComparisonManifestEpoch,
  REVIEWED_AUTH_TRANSITION_ERR,
  REVIEWED_EPOCH_FOUR_BASE_SHA,
} from '../scripts/breaking-policy.mjs';

const spec = apiEpoch => ({ 'x-codexia-api-epoch': apiEpoch });
const manifest = apiEpoch => ({ apiEpoch, persistenceFormat: 2 });
const comparison = (baseEpoch, candidateEpoch) => ({
  baseSpec: spec(baseEpoch),
  baseUpdate: manifest(baseEpoch),
  baseFrontend: manifest(baseEpoch),
  candidateSpec: spec(candidateEpoch),
  candidateUpdate: manifest(candidateEpoch),
  candidateFrontend: manifest(candidateEpoch),
});

test('the comparison binds both specifications to their manifests and rejects epoch changes', () => {
  assert.equal(assertComparisonManifestEpoch(comparison(3, 3)), 3);
  assert.throws(() => assertComparisonManifestEpoch(comparison(2, 3)), /API epoch changed/u);
  assert.throws(
    () =>
      assertComparisonManifestEpoch({
        ...comparison(3, 3),
        baseFrontend: manifest(2),
      }),
    /differs from frontend/u,
  );
});

test('candidate manifest validation remains active before any approved base exists', () => {
  assert.equal(assertCandidateManifestEpoch(spec(3), manifest(3), manifest(3)), 3);
  assert.throws(() => assertCandidateManifestEpoch(spec(3), manifest(2), manifest(3)), /differs from backend/u);
});

test('OpenAPI comparison requires valid JSON, zero breaking issues and successful exit', () => {
  assert.doesNotThrow(() => assertBreakingComparison({ stdout: '[]', status: 0 }));
  assert.throws(() => assertBreakingComparison({ stdout: '[{"level":3}]', status: 1 }), /breaking changes/u);
  assert.throws(() => assertBreakingComparison({ stdout: '[]', status: 1 }), /oasdiff failed/u);
  assert.throws(() => assertBreakingComparison({ stdout: 'not json', status: 1 }), /JSON comparison output is invalid/u);
});

test('only the reviewed initial-install epoch transition permits scoped breaking changes', () => {
  const baseSha = 'ed11a58d1c92f749d67e2d0db2c3d251c0bc5c87';
  const transition = approvedEpochTransition(baseSha, 3, 4);
  assert.equal(assertComparisonManifestEpoch({ ...comparison(3, 4), baseSha }), 4);
  assert.equal(approvedEpochTransition('f'.repeat(40), 3, 4), undefined);
  assert.equal(approvedEpochTransition(baseSha, 4, 5), undefined);
  assert.throws(() => assertComparisonManifestEpoch({ ...comparison(3, 4), baseSha: 'f'.repeat(40) }), /API epoch changed/u);
  const issue = {
    level: 3,
    id: 'request-property-became-required',
    operation: 'DELETE',
    path: '/api/v1/persistence/projects/{projectId}/documents/{documentId}',
  };
  const check = (item, status = 1) => assertBreakingComparison({ stdout: JSON.stringify([item]), status, transition });
  assert.doesNotThrow(() => check(issue));
  const mcp = { level: 3, id: 'response-required-property-removed', operation: 'POST', path: '/mcp', fingerprint: 'f77122ab7504' };
  assert.doesNotThrow(() => check(mcp));
  assert.throws(() => check({ ...mcp, fingerprint: 'unreviewed' }), /outside approved/u);
  assert.throws(() => check({ ...issue, path: '/api/auth/codexia/setup/complete' }), /outside approved/u);
  assert.throws(() => check({ ...issue, id: 'api-security-removed' }), /outside approved/u);
  assert.throws(() => check(issue, 2), /exit does not match/u);
  assert.throws(() => assertBreakingComparison({ stdout: JSON.stringify([issue]), status: 1 }), /breaking changes/u);
});

test('epoch 4 to 5 is tied to reviewed contract identity, not to a growing SHA list', () => {
  const reviewedBase = { spec: spec(4), update: manifest(4), frontend: manifest(4) };
  const anchor = REVIEWED_EPOCH_FOUR_BASE_SHA;
  const updated = '56855a1716ad0ce149cdcd86c47053918173dca4';
  assert.deepEqual(approvedEpochTransition(anchor, 4, 5), { from: 4, to: 5 });
  assert.equal(assertComparisonManifestEpoch({ ...comparison(4, 5), baseSha: anchor }), 5);
  assert.throws(() => assertComparisonManifestEpoch({ ...comparison(4, 5), baseSha: updated }), /API epoch changed/u);
  assert.equal(approvedEpochTransition(updated, 4, 5, { reviewedBase: {} }), undefined);
  assert.equal(assertComparisonManifestEpoch({ ...comparison(4, 5), baseSha: updated, reviewedBase }), 5);
  assert.equal(assertComparisonManifestEpoch({ ...comparison(4, 5), baseSha: 'f'.repeat(40), reviewedBase }), 5);
  assert.throws(
    () =>
      assertComparisonManifestEpoch({
        ...comparison(4, 5),
        baseSha: updated,
        baseSpec: { ...spec(4), paths: { '/unexpected': {} } },
        reviewedBase,
      }),
    /API epoch changed/u,
  );
  assert.throws(
    () =>
      assertComparisonManifestEpoch({
        ...comparison(4, 5),
        baseSha: updated,
        baseUpdate: { ...manifest(4), persistenceFormat: 3 },
        reviewedBase,
      }),
    /API epoch changed/u,
  );
  assert.throws(
    () =>
      assertComparisonManifestEpoch({
        ...comparison(4, 5),
        baseSha: updated,
        reviewedBase: { ...reviewedBase, frontend: manifest(5) },
      }),
    /API epoch changed/u,
  );
  assert.equal(approvedEpochTransition(anchor, 5, 6), undefined);
  assert.throws(() => assertComparisonManifestEpoch({ ...comparison(5, 6), baseSha: anchor }), /API epoch changed/u);
});

test('epoch 4 to 5 ERR evidence must exactly match every reviewed operation and fingerprint', () => {
  const transition = { from: 4, to: 5 };
  const all = REVIEWED_AUTH_TRANSITION_ERR.map(([fingerprint, id, operation, operationId, path]) => ({
    level: 3,
    fingerprint,
    id,
    ...(operation === null ? {} : { operation }),
    ...(operationId === null ? {} : { operationId }),
    ...(path === null ? {} : { path }),
  }));
  const check = (issues, status = 1) => assertBreakingComparison({ stdout: JSON.stringify(issues), status, transition });
  assert.doesNotThrow(() => check(all));
  assert.doesNotThrow(() => check([...all].reverse()));
  assert.throws(() => check(all.slice(1)), /complete reviewed auth transition/u);
  assert.throws(() => check([...all, all[0]]), /complete reviewed auth transition/u);
  assert.throws(
    () => check(all.map((issue, index) => (index === 0 ? { ...issue, fingerprint: 'unexpected' } : issue))),
    /complete reviewed auth transition/u,
  );
  assert.throws(
    () => check(all.map((issue, index) => (index === 1 ? { ...issue, operationId: 'different_operation' } : issue))),
    /complete reviewed auth transition/u,
  );
  assert.throws(() => check(all, 0), /exit does not match/u);
});
