import assert from 'node:assert/strict';
import test from 'node:test';
import { assertBreakingComparison, assertCandidateManifestEpoch, assertComparisonManifestEpoch } from '../scripts/breaking-policy.mjs';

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

test('the comparison binds both specifications to their manifests', () => {
  assert.equal(assertComparisonManifestEpoch(comparison(3, 3)), 3);
  assert.throws(() => assertComparisonManifestEpoch({ ...comparison(3, 3), baseFrontend: manifest(2) }), /differs from frontend/u);
  assert.throws(() => assertComparisonManifestEpoch({ ...comparison(3, 4), candidateUpdate: manifest(3) }), /differs from backend/u);
});

test('the epoch may stay or advance by exactly one, never regress or skip', () => {
  assert.equal(assertComparisonManifestEpoch(comparison(5, 6)), 6);
  assert.throws(() => assertComparisonManifestEpoch(comparison(5, 7)), /advance by one/u);
  assert.throws(() => assertComparisonManifestEpoch(comparison(5, 4)), /advance by one/u);
});

test('candidate manifest validation is active before any approved base exists', () => {
  assert.equal(assertCandidateManifestEpoch(spec(3), manifest(3), manifest(3)), 3);
  assert.throws(() => assertCandidateManifestEpoch(spec(3), manifest(2), manifest(3)), /differs from backend/u);
});

test('inside one epoch the comparison requires valid JSON, zero breaking issues and a successful exit', () => {
  assert.doesNotThrow(() => assertBreakingComparison({ stdout: '[]', status: 0 }));
  assert.throws(() => assertBreakingComparison({ stdout: '[{"level":3}]', status: 1 }), /breaking changes/u);
  assert.throws(() => assertBreakingComparison({ stdout: '[]', status: 1 }), /oasdiff failed/u);
  assert.throws(() => assertBreakingComparison({ stdout: 'not json', status: 1 }), /JSON comparison output is invalid/u);
});

test('an advanced epoch reports every breaking issue without a fingerprint allowance', () => {
  const errors = assertBreakingComparison({
    stdout: JSON.stringify([
      { level: 3, id: 'response-body-type-changed' },
      { level: 2, id: 'warning' },
    ]),
    status: 1,
    epochAdvanced: true,
  });
  assert.equal(errors.length, 1);
  assert.deepEqual(assertBreakingComparison({ stdout: '[]', status: 0, epochAdvanced: true }), []);
  assert.throws(
    () => assertBreakingComparison({ stdout: '[{"level":3}]', status: 0, epochAdvanced: true }),
    /oasdiff exit does not match/u,
  );
  assert.throws(() => assertBreakingComparison({ stdout: 'not json', status: 1, epochAdvanced: true }), /invalid/u);
});
