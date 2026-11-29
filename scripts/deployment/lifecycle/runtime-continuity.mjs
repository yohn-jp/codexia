import assert from 'node:assert/strict';

// The real-host fixture owns observation. This module is only the deterministic
// oracle for already observed values, never a substitute for Podman/systemd/DB.
const firstActivation = new Set(['first-activation', 'better-auth-activation']);
const initialWithoutSentinel = new Set(['first-activation', 'same-digest-reapply']);
const sameWriter = new Set([
  'same-digest-reapply', 'better-auth-same-digest',
  'missing-executor', 'console-unconfigured',
]);
const compatibleUpdate = new Set(['compatible-update', 'better-auth-compatible-update']);
const rollback = new Set(['failed-candidate-rollback', 'better-auth-rollback']);
const socketRestart = 'private-backup-socket-restart';
const interruptedRecovery = 'interrupted-recovery';
const checkpoints = new Set([
  ...firstActivation, ...initialWithoutSentinel, ...sameWriter,
  ...compatibleUpdate, ...rollback, socketRestart, interruptedRecovery,
]);

/**
 * Verify one real-host snapshot against its independently observed predecessor.
 * A PASS here does not attest the source of either observation, and never proves
 * transient single-writer properties between the two checkpoints.
 */
export function assertRuntimeContinuity({ checkpoint, expectedImageId, current, previous = null }) {
  assert.ok(checkpoints.has(checkpoint), `Unknown runtime continuity checkpoint: ${checkpoint}`);
  assert.ok(typeof expectedImageId === 'string' && expectedImageId.length > 0,
    'The exact run-bound candidate image ID is required');
  assert.ok(current && typeof current === 'object', 'Runtime observation is missing');
  assert.equal(current.apiHealth, 'healthy', 'The observed API writer is not healthy');
  assert.equal(current.apiUnit, 'active', 'The observed API unit is not active');
  assert.equal(current.apiWriterCount, 1, 'Exactly one API writer is required');
  assert.equal(current.apiImage, expectedImageId,
    `${checkpoint}: API writer image ID differs from the run-bound candidate`);
  assert.equal(current.databaseSentinel,
    initialWithoutSentinel.has(checkpoint) ? 'not-created' : 'preserved',
    `${checkpoint}: PostgreSQL sentinel data was absent or changed`);

  for (const key of ['apiContainer', 'apiImage', 'quadletSha', 'releaseSha', 'dbContainer', 'dbImage']) {
    assert.ok(typeof current[key] === 'string' && current[key].length > 0,
      `${checkpoint}: invalid ${key} observation`);
  }
  for (const volume of ['postgres', 'data', 'history']) {
    const item = current.volumes?.[volume];
    assert.ok(item && ['name', 'mountpoint', 'createdAt'].every(
      key => typeof item[key] === 'string' && item[key].length > 0),
    `${checkpoint}: invalid ${volume} volume observation`);
  }

  if (firstActivation.has(checkpoint)) {
    assert.equal(previous, null, `${checkpoint}: first activation requires a fresh observation history`);
  } else {
    assert.ok(previous, `${checkpoint}: previous runtime evidence is required`);
  }

  if (previous) {
    if (checkpoint === socketRestart) {
      assert.notEqual(current.dbContainer, previous.dbContainer,
        'Backup socket maintenance did not recreate the database container');
      assert.notEqual(current.apiContainer, previous.apiContainer,
        'Backup socket maintenance did not recreate the API container');
      assert.equal(current.dbImage, previous.dbImage,
        'Backup provisioning changed the PostgreSQL image');
      assert.equal(current.apiImage, previous.apiImage,
        'Backup provisioning changed the admitted application image');
      assert.equal(current.quadletSha, previous.quadletSha,
        'Backup provisioning changed the API Quadlet');
      assert.equal(current.releaseSha, previous.releaseSha,
        'Backup provisioning changed the release record');
    } else {
      assert.equal(current.dbContainer, previous.dbContainer,
        `${checkpoint}: PostgreSQL container identity changed`);
    }
    assert.deepEqual(current.volumes, previous.volumes,
      `${checkpoint}: persistent volume identity changed`);
  }

  if (sameWriter.has(checkpoint)) {
    assert.equal(current.apiContainer, previous.apiContainer,
      `${checkpoint}: existing writer was replaced`);
    assert.equal(current.quadletSha, previous.quadletSha,
      `${checkpoint}: API Quadlet changed without an update`);
    assert.equal(current.releaseSha, previous.releaseSha,
      `${checkpoint}: deployed release record changed without an update`);
  }
  if (compatibleUpdate.has(checkpoint)) {
    assert.notEqual(current.quadletSha, previous.quadletSha,
      `${checkpoint}: compatible update did not change the API Quadlet`);
    assert.notEqual(current.releaseSha, previous.releaseSha,
      `${checkpoint}: compatible update did not change the release record`);
  }
  if (rollback.has(checkpoint)) {
    assert.notEqual(current.apiContainer, previous.apiContainer,
      `${checkpoint}: failed candidate rollback did not recreate the previous API writer`);
    assert.equal(current.quadletSha, previous.quadletSha,
      `${checkpoint}: failed candidate rollback did not restore the prior Quadlet`);
    assert.equal(current.releaseSha, previous.releaseSha,
      `${checkpoint}: failed candidate rollback did not restore the prior release record`);
  }
  if (checkpoint === interruptedRecovery) {
    assert.equal(current.quadletSha, previous.quadletSha,
      'Interrupted transaction recovery did not preserve the previous Quadlet');
    assert.equal(current.releaseSha, previous.releaseSha,
      'Interrupted transaction recovery did not preserve the previous release record');
  }
}
