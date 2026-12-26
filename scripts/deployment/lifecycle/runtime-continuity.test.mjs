import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertRuntimeContinuity, continuityPolicies, policySha256 } from './runtime-continuity.mjs';

function snapshot(changes = {}) {
  return {
    apiContainer: 'api-a',
    apiImage: 'image-a',
    apiHealth: 'healthy',
    apiUnit: 'active',
    quadletSha: 'quadlet-a',
    releaseSha: 'release-a',
    dbContainer: 'db-a',
    dbImage: 'postgres-a',
    volumes: {
      postgres: { name: 'pg', mountpoint: '/pg', createdAt: 'pg-created' },
      data: { name: 'data', mountpoint: '/data', createdAt: 'data-created' },
    },
    apiWriterCount: 1,
    databaseSentinel: 'preserved',
    ...changes,
  };
}
// Independent domain outcomes: neither the policy nor the evaluator generates
// these expected successful transitions.
const same = () => snapshot();
const updated = () =>
  snapshot({
    apiContainer: 'api-b',
    apiImage: 'image-b',
    quadletSha: 'quadlet-b',
    releaseSha: 'release-b',
  });
const recovered = () => snapshot({ apiContainer: 'api-b' });
const socket = () => snapshot({ apiContainer: 'api-b', dbContainer: 'db-b' });

const golden = {
  'first-activation': { previous: null, current: snapshot({ databaseSentinel: 'not-created' }) },
  'better-auth-activation': { previous: null, current: same() },
  'same-digest-reapply': {
    previous: snapshot({ databaseSentinel: 'not-created' }),
    current: snapshot({ databaseSentinel: 'not-created' }),
  },
  'better-auth-same-digest': { previous: snapshot(), current: same() },
  'missing-executor': { previous: snapshot({ databaseSentinel: 'not-created' }), current: same() },
  'private-backup-socket-restart': { previous: snapshot(), current: socket() },
  'console-unconfigured': { previous: snapshot(), current: same() },
  'backup-interruption-recovery': { previous: snapshot(), current: recovered() },
  'required-off-vm-backup-failure': { previous: snapshot(), current: recovered() },
  'incompatible-refused': { previous: snapshot(), current: same() },
  'compatible-update': { previous: snapshot(), current: updated() },
  'better-auth-compatible-update': { previous: snapshot(), current: updated() },
  'protected-restore-publication': { previous: snapshot(), current: snapshot({ apiContainer: 'api-b', releaseSha: 'release-b' }) },
  'failed-candidate-rollback': { previous: snapshot(), current: recovered() },
  'better-auth-rollback': { previous: snapshot(), current: recovered() },
  'interrupted-recovery': { previous: snapshot(), current: recovered() },
};
const prove = (checkpoint, { current, previous }, expectedImageId = current.apiImage) =>
  assertRuntimeContinuity({ checkpoint, current, previous, expectedImageId });

test('all declared checkpoints have independent golden outcomes and valid DLV links', () => {
  assert.deepEqual(Object.keys(continuityPolicies.checkpoints).sort(), Object.keys(golden).sort());
  assert.match(policySha256, /^[0-9a-f]{64}$/u);
  for (const [checkpoint, pair] of Object.entries(golden)) {
    const proof = prove(checkpoint, pair);
    assert.equal(proof.checkpoint, checkpoint);
    assert.deepEqual(proof.dlvIds, continuityPolicies.checkpoints[checkpoint].dlvIds);
    assert.equal(proof.policySha256, policySha256);
  }
});

test('declarative comparison operators reject counterexamples for every checkpoint and field', () => {
  for (const [checkpoint, pair] of Object.entries(golden)) {
    for (const [field, op] of Object.entries(continuityPolicies.checkpoints[checkpoint].compare)) {
      const current = structuredClone(pair.current);
      // Violate the declared relation, including a deep structural volume change.
      if (field === 'volumes') {
        current.volumes.data.createdAt = 'different-volume';
      } else if (op === 'unchanged') {
        current[field] = 'unexpected-change';
      } else {
        current[field] = pair.previous[field];
      }
      if (field === 'apiImage') {
        // Isolate the relation oracle from exact-source image binding.
        assert.throws(() => prove(checkpoint, { current, previous: pair.previous }, current.apiImage), new RegExp(field, 'u'), checkpoint);
      } else {
        assert.throws(
          () => prove(checkpoint, { current, previous: pair.previous }, pair.current.apiImage),
          new RegExp(field, 'u'),
          `${checkpoint}: ${field}`,
        );
      }
    }
  }
});

test('missing, unknown or malformed observations and previous state always fail closed', () => {
  const first = golden['first-activation'];
  assert.throws(() => prove('first-activation', { ...first, previous: snapshot() }), /fresh observation/u);
  assert.throws(() => prove('better-auth-same-digest', { previous: null, current: snapshot() }), /previous/u);
  assert.throws(() => prove('unknown-checkpoint', { previous: null, current: snapshot() }), /Unknown runtime/u);
  assert.throws(() => prove('compatible-update', golden['compatible-update'], 'other-image'), /candidate image ID/u);
  assert.throws(() => prove('compatible-update', golden['compatible-update'], ''), /candidate image ID/u);
  for (const [field, value] of [
    ['apiWriterCount', 0],
    ['apiWriterCount', 2],
    ['apiHealth', 'unhealthy'],
    ['apiUnit', 'inactive'],
    ['databaseSentinel', 'missing'],
    ['apiContainer', ''],
    ['apiImage', null],
    ['dbImage', undefined],
  ]) {
    const pair = golden['compatible-update'];
    assert.throws(
      () =>
        prove(
          'compatible-update',
          {
            previous: pair.previous,
            current: { ...pair.current, [field]: value },
          },
          pair.current.apiImage,
        ),
      undefined,
      field,
    );
  }
  const damaged = structuredClone(golden['compatible-update']);
  damaged.current.volumes.data.createdAt = '';
  assert.throws(() => prove('compatible-update', damaged), /volume/u);
  assert.throws(
    () =>
      prove('compatible-update', {
        previous: { ...snapshot(), volumes: null },
        current: updated(),
      }),
    /previous/u,
  );
});

test('recorder consumes a JSON document, binds exact run evidence, and never records failed proof', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codexia-continuity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, 'report.json');
  const evidencePath = join(dir, 'evidence.json');
  const runner = fileURLToPath(new URL('./record-runtime-continuity.mjs', import.meta.url));
  const report = { sourceSha: 'a'.repeat(40), runId: 123, runAttempt: 1, scenario: 'app', observations: {} };
  const evidence = {
    sourceSha: report.sourceSha,
    runId: report.runId,
    runAttempt: report.runAttempt,
    candidates: { head: { imageId: 'image-a' } },
  };
  writeFileSync(reportPath, JSON.stringify(report));
  writeFileSync(evidencePath, JSON.stringify(evidence));
  const run = (value, candidate = 'head') =>
    spawnSync(process.execPath, [runner, reportPath, evidencePath, 'first-activation', candidate], {
      input: JSON.stringify(value),
      encoding: 'utf8',
    });
  const first = run(golden['first-activation'].current);
  assert.equal(first.status, 0, first.stderr);
  const saved = readFileSync(reportPath, 'utf8');
  const result = JSON.parse(saved);
  assert.equal(result.observations.continuity[0].checkpoint, 'first-activation');
  assert.deepEqual(result.observations.continuityPolicy[0].dlvIds, ['DLV-R6-01']);
  assert.equal(result.observations.continuityPolicy[0].policySha256, policySha256);
  assert.notEqual(run(golden['first-activation'].current).status, 0, 'replay cannot bypass fresh first-activation');
  assert.notEqual(run(golden['first-activation'].current, 'missing').status, 0);
  assert.equal(readFileSync(reportPath, 'utf8'), saved);
  writeFileSync(evidencePath, JSON.stringify({ ...evidence, sourceSha: 'b'.repeat(40) }));
  assert.notEqual(run(golden['first-activation'].current).status, 0);
  assert.equal(readFileSync(reportPath, 'utf8'), saved);
});
