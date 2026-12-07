import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { assertRuntimeContinuity, continuityPolicies, policySha256 } from './runtime-continuity.mjs';

function snapshot(changes = {}) {
  return {
    apiContainer: 'api-a', apiImage: 'image-a', apiHealth: 'healthy',
    apiUnit: 'active', quadletSha: 'quadlet-a', releaseSha: 'release-a',
    dbContainer: 'db-a', dbImage: 'postgres-a',
    volumes: {
      postgres: { name: 'pg', mountpoint: '/pg', createdAt: 'pg-created' },
      data: { name: 'data', mountpoint: '/data', createdAt: 'data-created' },
    },
    apiWriterCount: 1, databaseSentinel: 'preserved', ...changes,
  };
}
// Independent domain outcomes: neither the policy nor the evaluator generates
// these expected successful transitions.
const same = () => snapshot();
const updated = () => snapshot({
  apiContainer: 'api-b', apiImage: 'image-b',
  quadletSha: 'quadlet-b', releaseSha: 'release-b',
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
  'compatible-update': { previous: snapshot(), current: updated() },
  'better-auth-compatible-update': { previous: snapshot(), current: updated() },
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
        assert.throws(() => prove(checkpoint, { current, previous: pair.previous }, current.apiImage),
          new RegExp(field, 'u'), checkpoint);
      } else {
        assert.throws(() => prove(checkpoint, { current, previous: pair.previous }, pair.current.apiImage),
          new RegExp(field, 'u'), `${checkpoint}: ${field}`);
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
    ['apiWriterCount', 0], ['apiWriterCount', 2], ['apiHealth', 'unhealthy'],
    ['apiUnit', 'inactive'], ['databaseSentinel', 'missing'], ['apiContainer', ''],
    ['apiImage', null], ['dbImage', undefined],
  ]) {
    const pair = golden['compatible-update'];
    assert.throws(() => prove('compatible-update', {
      previous: pair.previous, current: { ...pair.current, [field]: value },
    }, pair.current.apiImage), undefined, field);
  }
  const damaged = structuredClone(golden['compatible-update']);
  damaged.current.volumes.data.createdAt = '';
  assert.throws(() => prove('compatible-update', damaged), /volume/u);
  assert.throws(() => prove('compatible-update', {
    previous: { ...snapshot(), volumes: null }, current: updated(),
  }), /previous/u);
});

test('recorder consumes a JSON document, binds exact run evidence, and never records failed proof', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codexia-continuity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, 'report.json');
  const evidencePath = join(dir, 'evidence.json');
  const runner = fileURLToPath(new URL('./record-runtime-continuity.mjs', import.meta.url));
  const report = { sourceSha: 'a'.repeat(40), runId: 123, runAttempt: 1, scenario: 'app', observations: {} };
  const evidence = { sourceSha: report.sourceSha, runId: report.runId, runAttempt: report.runAttempt,
    candidates: { head: { imageId: 'image-a' } } };
  writeFileSync(reportPath, JSON.stringify(report));
  writeFileSync(evidencePath, JSON.stringify(evidence));
  const run = (value, candidate = 'head') => spawnSync(process.execPath, [
    runner, reportPath, evidencePath, 'first-activation', candidate,
  ], { input: JSON.stringify(value), encoding: 'utf8' });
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

test('a malformed continuity policy is refused at load time for its own reason', async t => {
  const { copyFileSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const source = fileURLToPath(new URL('./', import.meta.url));
  const base = JSON.parse(readFileSync(join(source, 'runtime-continuity.policy.json'), 'utf8'));
  const checkpoint = Object.keys(base.checkpoints).find(name => base.checkpoints[name].previous === 'required');
  const initial = Object.keys(base.checkpoints).find(name => base.checkpoints[name].previous === 'absent');
  const clone = () => structuredClone(base);
  const rename = (policy, from, to) => { policy.checkpoints[to] = policy.checkpoints[from]; delete policy.checkpoints[from]; return policy; };
  const cases = [
    ['wrong format', p => { p.format = 'other'; }, /Expected values to be strictly equal/u],
    ['common drift', p => { p.common.apiWriterCount = 2; }, /Invalid common runtime invariant policy/u],
    ['empty inventory', p => { p.checkpoints = {}; }, /Checkpoint policy inventory is empty/u],
    ['checkpoint identity', p => rename(p, checkpoint, 'Bad Name'), /Invalid checkpoint identity/u],
    ['previous policy', p => { p.checkpoints[checkpoint].previous = 'sometimes'; }, /invalid previous policy/u],
    ['sentinel policy', p => { p.checkpoints[checkpoint].sentinel = 'lost'; }, /invalid sentinel policy/u],
    ['dlv reference', p => { p.checkpoints[checkpoint].dlvIds = ['DLV-XX-01']; }, /invalid DLV contract reference/u],
    ['dlv empty', p => { p.checkpoints[checkpoint].dlvIds = []; }, /invalid DLV contract reference/u],
    ['unknown field', p => { p.checkpoints[checkpoint].compare.surprise = 'unchanged'; }, /invalid comparison operator/u],
    ['unknown operator', p => { p.checkpoints[checkpoint].compare.dbImage = 'maybe'; }, /invalid comparison operator/u],
    ['initial compares', p => { p.checkpoints[initial].compare = { dbImage: 'unchanged' }; }, /initial state cannot compare previous evidence/u],
    ...['dbContainer', 'dbImage', 'volumes'].map(field => [`missing ${field}`, p => { delete p.checkpoints[checkpoint].compare[field]; }, new RegExp(`missing continuity of ${field}`, 'u')]),
  ];
  let index = 0;
  const load = async mutate => {
    const directory = mkdtempSync(join(tmpdir(), 'codexia-continuity-policy-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    copyFileSync(join(source, 'runtime-continuity.mjs'), join(directory, 'runtime-continuity.mjs'));
    const policy = clone();
    mutate(policy);
    writeFileSync(join(directory, 'runtime-continuity.policy.json'), JSON.stringify(policy));
    return import(pathToFileURL(join(directory, 'runtime-continuity.mjs')).href + '?case=' + index++);
  };
  await load(() => {});
  for (const [label, mutate, expected] of cases) {
    await assert.rejects(load(mutate), error => error.code === 'ERR_ASSERTION' && expected.test(error.message.split('\n')[0]), label);
  }
});

test('recording refuses a report and image proof from different sources, runs or attempts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codexia-record-continuity-'));
  try {
    const tool = fileURLToPath(new URL('./record-runtime-continuity.mjs', import.meta.url));
    const write = (name, value) => { const file = join(directory, name); writeFileSync(file, JSON.stringify(value)); return file; };
    const identity = { sourceSha: 'a'.repeat(40), runId: '9', runAttempt: 1 };
    const evidence = write('evidence.json', { ...identity, candidates: {} });
    const run = (report, args = [report, evidence, 'first-activation', 'candidate']) =>
      spawnSync(process.execPath, [tool, ...args], { input: '{}', encoding: 'utf8', timeout: 20000 });
    const cases = [
      [{ ...identity, sourceSha: 'b'.repeat(40) }, /Lifecycle report and image proof source mismatch/u],
      [{ ...identity, runId: '10' }, /Lifecycle report and image proof run mismatch/u],
      [{ ...identity, runAttempt: 2 }, /Lifecycle report and image proof attempt mismatch/u],
    ];
    for (const [report, expected] of cases) {
      const result = run(write('report.json', report));
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected);
    }
    const result = run(write('report.json', identity), ['only-one']);
    assert.match(result.stderr, /Expected report, evidence, checkpoint and run-bound candidate role/u);
    const control = run(write('report.json', identity));
    assert.notEqual(control.status, 0);
    assert.doesNotMatch(control.stderr, /Lifecycle report and image proof/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
