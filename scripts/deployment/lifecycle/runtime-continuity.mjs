import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const rawPolicy = readFileSync(new URL('./runtime-continuity.policy.json', import.meta.url));
export const policySha256 = createHash('sha256').update(rawPolicy).digest('hex');
export const continuityPolicies = JSON.parse(rawPolicy.toString('utf8'));

// The policy is the only editable checkpoint comparison inventory. Reject a
// partial/unknown policy before any checkpoint can be reported as passed.
const comparable = new Set([
  'apiContainer', 'apiImage', 'dbContainer', 'dbImage',
  'quadletSha', 'releaseSha', 'volumes',
]);
const required = ['apiContainer', 'apiImage', 'quadletSha', 'releaseSha', 'dbContainer', 'dbImage'];
const volumeNames = ['postgres', 'data', 'history'];
const operators = new Set(['changed', 'unchanged']);
const checkpointNames = [
  'first-activation', 'better-auth-activation', 'same-digest-reapply',
  'better-auth-same-digest', 'missing-executor', 'private-backup-socket-restart',
  'console-unconfigured', 'compatible-update', 'better-auth-compatible-update',
  'failed-candidate-rollback', 'better-auth-rollback', 'interrupted-recovery',
];

function validatePolicy() {
  assert.equal(continuityPolicies.format, 'codexia-lifecycle-continuity-policy/v1');
  assert.deepEqual(continuityPolicies.common, {
    apiHealth: 'healthy', apiUnit: 'active', apiWriterCount: 1,
  }, 'Invalid common runtime invariant policy');
  assert.deepEqual(Object.keys(continuityPolicies.checkpoints).sort(), [...checkpointNames].sort(),
    'Checkpoint policy inventory is incomplete');
  for (const [checkpoint, policy] of Object.entries(continuityPolicies.checkpoints)) {
    assert.ok(['absent', 'required'].includes(policy.previous), `${checkpoint}: invalid previous policy`);
    assert.ok(['not-created', 'preserved'].includes(policy.sentinel),
      `${checkpoint}: invalid sentinel policy`);
    assert.ok(Array.isArray(policy.dlvIds) && policy.dlvIds.length > 0 &&
      policy.dlvIds.every(value => /^DLV-(?:R6|R8)-[0-9]{2}$/u.test(value)),
    `${checkpoint}: invalid DLV contract reference`);
    assert.ok(policy.compare && typeof policy.compare === 'object' &&
      Object.keys(policy.compare).every(field => comparable.has(field) && operators.has(policy.compare[field])),
    `${checkpoint}: invalid comparison operator`);
    if (policy.previous === 'absent') {
      assert.deepEqual(policy.compare, {}, `${checkpoint}: initial state cannot compare previous evidence`);
    } else {
      for (const field of ['dbContainer', 'dbImage', 'volumes']) {
        assert.ok(Object.hasOwn(policy.compare, field), `${checkpoint}: missing continuity of ${field}`);
      }
    }
  }
}
validatePolicy();

function assertObservation(current, checkpoint) {
  assert.ok(current && typeof current === 'object' && !Array.isArray(current),
    `${checkpoint}: runtime observation missing`);
  for (const field of required) {
    assert.ok(typeof current[field] === 'string' && current[field].length > 0,
      `${checkpoint}: invalid ${field} observation`);
  }
  for (const volume of volumeNames) {
    const item = current.volumes?.[volume];
    assert.ok(item && ['name', 'mountpoint', 'createdAt'].every(field =>
      typeof item[field] === 'string' && item[field].length > 0),
    `${checkpoint}: invalid ${volume} volume observation`);
  }
  assert.ok(Number.isSafeInteger(current.apiWriterCount) && current.apiWriterCount >= 0,
    `${checkpoint}: invalid writer count observation`);
  assert.ok(typeof current.apiHealth === 'string' && typeof current.apiUnit === 'string' &&
    typeof current.databaseSentinel === 'string',
  `${checkpoint}: incomplete runtime status observation`);
}

export function assertRuntimeContinuity({ checkpoint, expectedImageId, current, previous = null }) {
  const policy = continuityPolicies.checkpoints[checkpoint];
  assert.ok(policy, `Unknown runtime continuity checkpoint: ${checkpoint}`);
  assert.ok(typeof expectedImageId === 'string' && expectedImageId.length > 0,
    'The exact run-bound candidate image ID is required');
  assertObservation(current, checkpoint);
  for (const [field, value] of Object.entries(continuityPolicies.common)) {
    assert.equal(current[field], value, `${checkpoint}: ${field} must equal ${String(value)}`);
  }
  assert.equal(current.apiImage, expectedImageId,
    `${checkpoint}: candidate image ID does not match run-bound evidence`);
  assert.equal(current.databaseSentinel, policy.sentinel,
    `${checkpoint}: database sentinel violates declared contract`);
  if (policy.previous === 'absent') {
    assert.equal(previous, null, `${checkpoint}: first activation requires a fresh observation history`);
  } else {
    assertObservation(previous, `${checkpoint}: previous`);
    for (const [field, operator] of Object.entries(policy.compare)) {
      const equal = assert.deepStrictEqual; // Use Node's structural equality for volumes.
      const same = field === 'volumes'
        ? (() => { try { equal(current[field], previous[field]); return true; } catch { return false; } })()
        : current[field] === previous[field];
      assert.equal(same, operator === 'unchanged',
        `${checkpoint}: ${field} must be ${operator} relative to previous observation`);
    }
  }
  return { checkpoint, dlvIds: policy.dlvIds, policySha256 };
}
