import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { assertRuntimeContinuity } from './runtime-continuity.mjs';

// Fixture values are intentionally independent of the production algorithm.
// A fixed expected image ID represents the immutable run-bound OCI evidence.
function observed(overrides = {}) {
  return {
    apiContainer: 'api-a',
    apiImage: 'image-a',
    apiHealth: 'healthy',
    apiUnit: 'active',
    quadletSha: 'quadlet-a',
    releaseSha: 'release-a',
    dbContainer: 'db-a',
    dbImage: 'postgres17-a',
    volumes: {
      postgres: { name: 'pg', mountpoint: '/pg', createdAt: 'time-pg' },
      data: { name: 'data', mountpoint: '/data', createdAt: 'time-data' },
      history: { name: 'history', mountpoint: '/history', createdAt: 'time-history' },
    },
    apiWriterCount: 1,
    databaseSentinel: 'preserved',
    ...overrides,
  };
}
const verify = (checkpoint, current, previous = null, expectedImageId = current.apiImage) =>
  assertRuntimeContinuity({ checkpoint, current, previous, expectedImageId });

test('initial installation requires the proven candidate, healthy sole writer and no prior snapshot', () => {
  assert.doesNotThrow(() => verify('first-activation', observed({ databaseSentinel: 'not-created' })));
  assert.doesNotThrow(() => verify('better-auth-activation', observed()));
  assert.throws(() => verify('first-activation', observed({ databaseSentinel: 'preserved' })), /sentinel/u);
  assert.throws(() => verify('better-auth-activation', observed({ databaseSentinel: 'not-created' })), /sentinel/u);
  assert.throws(() => verify('first-activation', observed({ databaseSentinel: 'not-created' }), observed()), /fresh/u);
  assert.throws(() => verify('first-activation', observed({ databaseSentinel: 'not-created' }), null, 'other-image'), /candidate/u);
});

test('same-digest and backup-admission refusal preserve the exact writer, Quadlet and release', () => {
  const initial = observed({ databaseSentinel: 'not-created' });
  assert.doesNotThrow(() => verify('same-digest-reapply', { ...initial }, initial));
  const before = observed();
  for (const checkpoint of ['better-auth-same-digest', 'missing-executor', 'console-unconfigured']) {
    assert.doesNotThrow(() => verify(checkpoint, observed(), before));
    for (const field of ['apiContainer', 'quadletSha', 'releaseSha']) {
      assert.throws(() => verify(checkpoint, observed({ [field]: 'changed' }), before), RegExp('writer|Quadlet|release', 'u'));
    }
  }
  assert.throws(() => verify('same-digest-reapply', observed({ databaseSentinel: 'not-created' })), /previous/u);
});

test('compatible update changes admitted API image and records while preserving DB and volumes', () => {
  const prior = observed();
  const updated = observed({
    apiContainer: 'api-b', apiImage: 'image-b', quadletSha: 'quadlet-b', releaseSha: 'release-b',
  });
  for (const checkpoint of ['compatible-update', 'better-auth-compatible-update']) {
    assert.doesNotThrow(() => verify(checkpoint, updated, prior));
    assert.throws(() => verify(checkpoint, { ...updated, quadletSha: prior.quadletSha }, prior), /Quadlet/u);
    assert.throws(() => verify(checkpoint, { ...updated, releaseSha: prior.releaseSha }, prior), /release/u);
    assert.throws(() => verify(checkpoint, { ...updated, dbContainer: 'db-b' }, prior), /PostgreSQL container/u);
  }
});

test('candidate startup failure must restore the prior admitted Quadlet and release with a new writer', () => {
  const before = observed({ apiImage: 'image-b', quadletSha: 'quadlet-b', releaseSha: 'release-b' });
  const recovered = { ...before, apiContainer: 'api-recovered' };
  for (const checkpoint of ['failed-candidate-rollback', 'better-auth-rollback']) {
    assert.doesNotThrow(() => verify(checkpoint, recovered, before));
    assert.throws(() => verify(checkpoint, before, before), /recreate/u);
    assert.throws(() => verify(checkpoint, { ...recovered, quadletSha: 'failed-candidate-quadlet' }, before), /prior Quadlet/u);
    assert.throws(() => verify(checkpoint, { ...recovered, releaseSha: 'failed-candidate-release' }, before), /prior release/u);
  }
});

test('durable interruption recovery preserves prior admitted identity and PostgreSQL volumes', () => {
  const prior = observed();
  assert.doesNotThrow(() => verify('interrupted-recovery', observed({ apiContainer: 'api-recovered' }), prior));
  assert.throws(() => verify('interrupted-recovery', observed({ releaseSha: 'candidate' }), prior), /previous release/u);
  assert.throws(() => verify('interrupted-recovery', observed({ quadletSha: 'candidate' }), prior), /previous Quadlet/u);
});

test('private backup socket maintenance is the sole exception to DB container continuity', () => {
  const prior = observed();
  const restarted = observed({ dbContainer: 'db-restarted', apiContainer: 'api-restarted' });
  assert.doesNotThrow(() => verify('private-backup-socket-restart', restarted, prior));
  assert.throws(() => verify('private-backup-socket-restart', { ...restarted, dbContainer: prior.dbContainer }, prior), /database container/u);
  assert.throws(() => verify('private-backup-socket-restart', { ...restarted, apiContainer: prior.apiContainer }, prior), /API container/u);
  assert.throws(() => verify('private-backup-socket-restart', { ...restarted, dbImage: 'postgres-changed' }, prior), /PostgreSQL image/u);
  assert.throws(() => verify('private-backup-socket-restart', { ...restarted, apiImage: 'image-changed' }, prior, 'image-changed'), /application image/u);
});

test('every checkpoint requires one healthy writer and unchanged persistent volumes', () => {
  for (const [field, invalid, expected] of [
    ['apiWriterCount', 0, /one API writer/u],
    ['apiWriterCount', 2, /one API writer/u],
    ['apiHealth', 'unhealthy', /not healthy/u],
    ['apiUnit', 'inactive', /not active/u],
    ['databaseSentinel', 'missing', /sentinel/u],
    ['apiContainer', '', /invalid apiContainer/u],
  ]) {
    assert.throws(() => verify('better-auth-same-digest', observed({ [field]: invalid }), observed()), expected);
  }
  const changed = observed();
  changed.volumes.data.createdAt = 'different-data-volume';
  assert.throws(() => verify('better-auth-same-digest', changed, observed()), /persistent volume/u);
  assert.throws(() => verify('unknown-checkpoint', observed(), observed()), /Unknown runtime/u);
  assert.throws(() => verify('better-auth-same-digest', observed(), observed(), ''), /candidate image ID/u);
});

test('real-host observation recorder invokes the deterministic oracle and rejects failed checkpoints', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codexia-continuity-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, 'report.json');
  const evidencePath = join(dir, 'evidence.json');
  const runner = fileURLToPath(new URL('./record-runtime-continuity.mjs', import.meta.url));
  writeFileSync(reportPath, JSON.stringify({ observations: {}, scenario: 'app' }));
  writeFileSync(evidencePath, JSON.stringify({ candidates: { prior: { imageId: 'image-a' } } }));
  const current = observed({ databaseSentinel: 'not-created' });
  const values = [
    reportPath, evidencePath, 'first-activation', 'prior',
    current.apiContainer, current.apiImage, current.apiHealth, current.apiUnit,
    current.quadletSha, current.releaseSha, current.dbContainer, current.dbImage,
    current.volumes.postgres.name, current.volumes.postgres.mountpoint, current.volumes.postgres.createdAt,
    current.volumes.data.name, current.volumes.data.mountpoint, current.volumes.data.createdAt,
    current.volumes.history.name, current.volumes.history.mountpoint, current.volumes.history.createdAt,
    String(current.apiWriterCount), current.databaseSentinel,
  ];
  const first = spawnSync(process.execPath, [runner, ...values], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(readFileSync(reportPath, 'utf8').includes('"checkpoint": "first-activation"'), true);
  const saved = readFileSync(reportPath, 'utf8');
  const repeated = spawnSync(process.execPath, [runner, ...values], { encoding: 'utf8' });
  assert.notEqual(repeated.status, 0);
  assert.match(repeated.stderr, /fresh observation history/u);
  assert.equal(readFileSync(reportPath, 'utf8'), saved, 'failed proof must not append a PASS observation');
  const mismatched = [...values];
  mismatched[3] = 'head';
  const missing = spawnSync(process.execPath, [runner, ...mismatched], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.equal(readFileSync(reportPath, 'utf8'), saved);
});
