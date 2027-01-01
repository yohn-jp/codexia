import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HostProgramFailure } from '../engine/host-program.mjs';
import { assertHeldSlot, createOperatorSession, openLockSlots } from './operator-protocol.mjs';

const target = { repository: 'example/codexia', repositoryId: 12, ownerId: 34 };
const base = {
  target,
  baseRuntimeApproved: true,
  databaseInitializationApproved: true,
  authRuntimeApproved: true,
  ownerSetupInstallIntent: true,
  connectorDeferred: true,
  expectedAbsentDatabase: null,
};
const configure = { operation: 'configure-host', request: {} };
const runtime = { operation: 'base-runtime', request: base };
const initial = { kind: 'begin', stage: 'host-config', planSha256: '1'.repeat(64), target, operations: [configure, runtime] };
const execution = op => ({ kind: 'execute', ...op });
const finish = { kind: 'finish', stage: 'host-config' };

function session({ approved = true, fault = null } = {}) {
  const calls = [];
  const value = createOperatorSession({
    approve: async plan => {
      calls.push(['approve', plan.stage]);
      return approved;
    },
    acquire: async stage => calls.push(['acquire', stage]),
    assertHeld: stage => calls.push(['held', stage]),
    execute: async operation => {
      calls.push(['execute', operation]);
      if (fault) throw fault;
      return { operation };
    },
    release: stage => calls.push(['release', stage]),
  });
  return { value, calls };
}

test('only the exact approved operations execute, in order and once per slot', async () => {
  const { value, calls } = session();
  assert.deepEqual(await value.handle({ ...initial, kind: 'authorize' }), { ok: true });
  assert.deepEqual(await value.handle(initial), { ok: true, fd: 5 });
  assert.deepEqual(await value.handle(execution(configure)), { ok: true, result: { operation: 'configure-host' } });
  assert.deepEqual(await value.handle(execution(runtime)), { ok: true, result: { operation: 'base-runtime' } });
  assert.deepEqual(await value.handle(finish), { ok: true });
  assert.deepEqual(await value.handle({ ...initial, kind: 'authorize' }), { ok: false, code: 'SLOT_CONSUMED' });
  assert.deepEqual(calls, [
    ['approve', 'host-config'],
    ['acquire', 'host-config'],
    ['held', 'host-config'],
    ['execute', 'configure-host'],
    ['held', 'host-config'],
    ['execute', 'base-runtime'],
    ['release', 'host-config'],
  ]);
});

test('refusal, substituted request, out-of-order operation and arbitrary operation never reach execution', async () => {
  const denied = session({ approved: false });
  assert.deepEqual(await denied.value.handle({ ...initial, kind: 'authorize' }), { ok: false, code: 'NOT_APPROVED' });
  assert.deepEqual(denied.calls, [['approve', 'host-config']]);
  for (const request of [
    execution(runtime),
    execution({ operation: 'configure-host', request: { path: '/etc/sudoers' } }),
    { kind: 'execute', operation: 'deploy', request: {} },
  ]) {
    const { value, calls } = session();
    await value.handle({ ...initial, kind: 'authorize' });
    await value.handle(initial);
    const reply = await value.handle(request);
    assert.equal(reply.ok, false);
    assert.equal(calls.filter(call => call[0] === 'execute').length, 0);
    assert.equal((await value.handle(finish)).ok, false);
    assert.equal(calls.at(-1)[0], 'release');
  }
});

test('invalid admission latches the session closed while allowing its slot to be released', async () => {
  const { value, calls } = session();
  await value.handle({ ...initial, kind: 'authorize' });
  await value.handle(initial);
  assert.equal((await value.handle({ kind: 'unexpected' })).ok, false);
  assert.equal((await value.handle(execution(configure))).ok, false);
  assert.equal((await value.handle(finish)).ok, false);
  assert.equal(value.clean, false);
  assert.equal(calls.filter(call => call[0] === 'execute').length, 0);
  assert.equal(calls.at(-1)[0], 'release');

  const fault = new HostProgramFailure({
    operation: 'configure-host',
    kind: 'timeout',
    task: 'fixture',
    message: 'timeout',
    timeoutMs: 540_000,
  });
  const timedOut = session({ fault });
  await timedOut.value.handle({ ...initial, kind: 'authorize' });
  await timedOut.value.handle(initial);
  const reply = await timedOut.value.handle(execution(configure));
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'HOST_TIMEOUT');
  assert.deepEqual(reply.diagnostic, fault.diagnostic);
  assert.equal((await timedOut.value.handle(execution(runtime))).ok, false);
  assert.equal(timedOut.calls.filter(call => call[0] === 'execute').length, 1);
  assert.equal((await timedOut.value.handle(finish)).ok, false);
  assert.equal(timedOut.calls.at(-1)[0], 'release');
});

test('the connector secret is bound to the approved operation and independently consumes slot 6', async () => {
  const { value, calls } = session();
  const connector = { operation: 'connector', request: { token: 'first-token' } };
  const plan = {
    kind: 'authorize',
    stage: 'connector',
    planSha256: '2'.repeat(64),
    target,
    tunnelId: 'd52e91e8-74b7-4efc-92a9-9932876e0bfd',
    operations: [connector],
  };
  assert.deepEqual(await value.handle(plan), { ok: true });
  const reply = await value.handle({ ...plan, kind: 'begin' });
  assert.deepEqual(reply, { ok: true, fd: 6 });
  assert.equal((await value.handle(execution({ operation: 'connector', request: { token: 'different-token' } }))).ok, false);
  assert.equal(calls.filter(call => call[0] === 'execute').length, 0);
  assert.equal((await value.handle({ kind: 'finish', stage: 'connector' })).ok, false);
});

test('two inherited open-file descriptions serialize on the existing inode and no unlocked fd passes admission', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-operator-lock-'));
  const lock = path.join(directory, 'host.lock');
  fs.writeFileSync(lock, '', { mode: 0o600 });
  const slots = openLockSlots(lock, process.getuid());
  const a = slots['host-config'];
  const b = slots.connector;
  const flock = fd => spawnSync('/usr/bin/flock', ['-xn', '-E', '75', '9'], { stdio: [...Array(9).fill('ignore'), fd] }).status;
  try {
    assert.throws(() => assertHeldSlot(a, lock, process.getuid()));
    assert.equal(flock(a), 0);
    assertHeldSlot(a, lock, process.getuid());
    assert.equal(flock(b), 75);
    assert.throws(() => assertHeldSlot(b, lock, process.getuid()));
    // A surviving child retains the same OFD even after its parent closes its descriptor.
    const holder = spawn(process.execPath, ['-e', 'process.stdout.write("ready");process.stdin.resume()'], {
      stdio: ['pipe', 'pipe', ...Array(7).fill('ignore'), a],
    });
    const closed = once(holder, 'close');
    await once(holder.stdout, 'data');
    fs.closeSync(a);
    assert.equal(flock(b), 75);
    holder.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal(flock(b), 0);
    assertHeldSlot(b, lock, process.getuid());
  } finally {
    try {
      fs.closeSync(a);
    } catch {}
    fs.closeSync(b);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the actual root entry refuses an unprivileged caller without executing any privileged operation', () => {
  if (process.getuid() === 0) return;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./operator.mjs', import.meta.url)), 'run'], {
    env: { PATH: process.env.PATH, SUDO_USER: 'operator' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 3);
  assert.equal(result.stdout, '');
});
