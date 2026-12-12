import assert from 'node:assert/strict';
import test from 'node:test';
import { assertBreakingComparison, assertCandidateEpoch, assertComparisonEpoch } from '../scripts/breaking-policy.mjs';

const spec = apiEpoch => ({ 'x-codexia-api-epoch': apiEpoch });
const comparison = (baseEpoch, candidateEpoch) => ({ baseSpec: spec(baseEpoch), candidateSpec: spec(candidateEpoch) });

test('the epoch may stay or advance by exactly one, never regress or skip', () => {
  assert.equal(assertComparisonEpoch(comparison(3, 3)), 3);
  assert.equal(assertComparisonEpoch(comparison(5, 6)), 6);
  assert.throws(() => assertComparisonEpoch(comparison(5, 7)), /advance by one/u);
  assert.throws(() => assertComparisonEpoch(comparison(5, 4)), /advance by one/u);
});

test('the candidate epoch must be a positive integer before any approved base exists', () => {
  assert.equal(assertCandidateEpoch(spec(3)), 3);
  assert.throws(() => assertCandidateEpoch({}), /positive API epoch/u);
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
