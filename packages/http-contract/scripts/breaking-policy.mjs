import assert from 'node:assert/strict';

function positiveEpoch(value, label) {
  assert.ok(Number.isSafeInteger(value) && value > 0, `${label} is missing a positive API epoch`);
  return value;
}

export function assertCandidateEpoch(spec) {
  return positiveEpoch(spec['x-codexia-api-epoch'], 'Candidate OpenAPI');
}

/**
 * The API epoch declared once in TypeSpec is the only declaration of an incompatible contract change.
 * A candidate may advance the approved base by exactly one epoch. There is no per-fingerprint allowance and no second contract.
 */
export function assertComparisonEpoch({ baseSpec, candidateSpec }) {
  const baseEpoch = positiveEpoch(baseSpec['x-codexia-api-epoch'], 'Approved base OpenAPI');
  const candidateEpoch = assertCandidateEpoch(candidateSpec);
  assert.ok(
    candidateEpoch === baseEpoch || candidateEpoch === baseEpoch + 1,
    `API epoch ${baseEpoch} may only stay or advance by one, not become ${candidateEpoch}`,
  );
  return candidateEpoch;
}

/** Breaking issues are rejected inside one epoch and are reported, never hidden, when the epoch advances. */
export function assertBreakingComparison({ stdout, status, epochAdvanced = false }) {
  let issues;
  try {
    issues = JSON.parse(stdout);
  } catch (error) {
    throw new Error('oasdiff JSON comparison output is invalid', { cause: error });
  }
  assert.ok(Array.isArray(issues), 'oasdiff JSON comparison output must be an array');
  const errors = issues.filter(issue => issue?.level === 3 || issue?.level === 'ERR');
  if (epochAdvanced) {
    assert.equal(status, errors.length ? 1 : 0, 'oasdiff exit does not match reported ERR issues');
    return errors;
  }
  assert.equal(errors.length, 0, `oasdiff reported breaking changes: ${JSON.stringify(errors)}`);
  assert.equal(status, 0, 'oasdiff failed despite reporting no ERR issues');
  return errors;
}
