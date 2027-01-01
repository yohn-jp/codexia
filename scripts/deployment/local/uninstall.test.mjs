import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireHostLock, HostLockBusy } from '../engine/lock.mjs';
import { createUninstallAdmission, validateRemovalMounts } from './operator-uninstall.mjs';
import { unresumableInstallation } from './session.mjs';
import { stateVolumeAbsent, uninstallCloudflare } from './uninstall.mjs';

const resources = [
  { address: 'cloudflare_dns_record.product', attributes: { id: 'dns', name: 'codexia.example.com' } },
  { address: 'cloudflare_zero_trust_tunnel_cloudflared.codexia', attributes: { id: 'tunnel' } },
];

function removal({ read = async () => resources, state = true, retained = false, absent = true, answer = 'codexia.example.com' } = {}) {
  const calls = [];
  const notices = [];
  const run = uninstallCloudflare({
    hasState: () => state,
    stateAbsent: () => absent,
    retainedState: () => retained,
    recover: async () => calls.push('recover'),
    readResources: async () => {
      calls.push('read');
      return read();
    },
    select: async () => {
      calls.push('select');
      return { accountId: 'account', zoneId: 'zone' };
    },
    destroy: async ({ confirm }) => {
      calls.push('plan');
      await confirm({ digest: 'a'.repeat(64), recorded: resources, unrecorded: [] });
      calls.push('apply');
      return { status: 'REMOVED' };
    },
    confirm: async expected => {
      assert.ok(
        notices.some(
          line => line.includes('Cloudflare SSH') && line.includes('切断') && line.includes('別経路') && line.includes('再実行'),
        ),
      );
      calls.push(`confirm:${expected}`);
      return answer;
    },
    stopConnector: async () => calls.push('stop'),
    assertNoConnectors: async () => calls.push('connectors'),
    notice: line => notices.push(line),
  });
  return { run, calls };
}

test('the Plan is approved before the connector stops and the saved Plan is applied', async () => {
  const { run, calls } = removal();
  await run;
  assert.deepEqual(calls, ['read', 'select', 'plan', 'confirm:codexia.example.com', 'stop', 'connectors', 'apply']);
});

test('a wrong confirmation or an unreadable State deletes nothing', async () => {
  const rejected = removal({ answer: 'yes' });
  await assert.rejects(rejected.run, { code: 'NOT_APPROVED' });
  assert.ok(!rejected.calls.includes('stop') && !rejected.calls.includes('apply'));
  const unreadable = removal({ read: () => Promise.reject(new Error('unreadable')) });
  await assert.rejects(unreadable.run, /unreadable/u);
  assert.deepEqual(unreadable.calls, ['read']);
});

test('a retained State goes through the existing recovery before it is read', async () => {
  const { run, calls } = removal({ retained: true });
  await run;
  assert.deepEqual(calls.slice(0, 3), ['select', 'recover', 'read']);
});

test('without a State or a record Cloudflare is not selected and the VM removal is still approved', async () => {
  for (const input of [{ state: false }, { read: async () => [] }]) {
    const { run, calls } = removal({ ...input, answer: 'uninstall' });
    await run;
    assert.ok(calls.includes('confirm:uninstall') && !calls.includes('select'));
  }
});

test('missing credentials never prove that there is no State', async () => {
  for (const input of [{ retained: true }, { absent: false }]) {
    const { run, calls } = removal({ state: false, answer: 'uninstall', ...input });
    await assert.rejects(run, { code: 'STATE_UNPROVEN' });
    assert.deepEqual(calls, []);
  }
});

test('only Podman on the product graph root proves that there is no State volume', () => {
  const observe = (root, exists, status = 0) =>
    stateVolumeAbsent('/home/codexia', (_, [command]) =>
      command === 'info' ? { status, stdout: `${root}\n` } : { status: exists, stdout: '' },
    );
  const product = '/home/codexia/.local/share/containers/storage';
  assert.equal(observe(product, 1), true);
  assert.equal(observe(product, 0), false);
  assert.equal(observe(product, 125), false);
  assert.equal(observe(product, 1, 125), false);
  assert.equal(observe('/srv/other-graphroot', 1), false);
});

test('only an installation this release cannot continue stops, and removal is recommended only when proven empty', () => {
  const plan = (D, blockers) => ({ blockers, candidateRoute: 'R3', observation: { state: { D, A: 'pending', H: 'ok' } } });
  const host = (database, rest = {}) => ({ backend: { state: 'absent' }, database, topology: {}, ...rest });
  const judge = (database, { D = 'compatible', blockers = [], ...rest } = {}) =>
    unresumableInstallation({ plan: plan(D, blockers), host: host(database, rest), image: 'image@new' });

  assert.equal(judge({ setupImage: 'image@old', authoringEmpty: true }).removable, true);
  assert.equal(judge({ setupImage: 'image@old' }).removable, false);
  assert.equal(judge({ setupImage: 'image@old', authoringEmpty: true }, { backend: { state: 'unknown' } }).removable, false);
  assert.match(judge({ setupImage: 'image@new' }, { D: 'incompatible', blockers: ['unsupported'] }).reason, /データベース/u);
  assert.equal(judge({ setupImage: 'image@new' }), null);
  // An untouched database still belongs to the first installation that recorded its image.
  assert.equal(judge({ intentImage: 'image@old', authoringEmpty: true }).removable, true);
  assert.equal(judge(null), null);
  // A completed, serving or data-holding installation is never stopped here.
  assert.equal(judge({ setupImage: 'image@old' }, { topology: { releaseRecord: true } }), null);
  assert.equal(judge({ setupImage: 'image@old' }, { backend: { state: 'running' } }), null);
  assert.equal(judge({ setupImage: 'image@old' }, { transaction: {} }), null);
  assert.equal(judge({ setupImage: 'image@old', authoringEmpty: false }), null);
  assert.equal(judge({ setupImage: 'image@old', authState: 'ready' }), null);
  // Without a plan the recorded image alone decides.
  const early = unresumableInstallation({ plan: null, host: host({ setupImage: 'image@old' }), image: 'image@new' });
  assert.match(early.reason, /版/u);
});

test('the removal shares the parent lock and excludes every other holder', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-uninstall-lock-'));
  try {
    const parent = acquireHostLock(directory);
    const shared = acquireHostLock(directory, { inherited: parent.stdio.at(-1) });
    assert.ok(shared.held());
    assert.throws(() => acquireHostLock(directory), HostLockBusy);
    shared.release();
    // A removal that began after the entry check is still seen once the lock is held, and the lock is given back.
    assert.throws(() => acquireHostLock(directory, { removing: () => true }), /撤去が途中/u);
    acquireHostLock(directory).release();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the fixed uninstall protocol does not authorize a root stop or removal from a successful child alone', async () => {
  let stop = 0;
  const denied = createUninstallAdmission({
    confirm: async () => false,
    stopConnector: async () => {
      stop++;
      return true;
    },
  });
  assert.equal((await denied.handle({ kind: 'stop-connector' })).ok, false);
  assert.equal((await denied.handle({ kind: 'approve-uninstall', expected: 'uninstall' })).ok, false);
  assert.equal(denied.completed, false);
  assert.equal(stop, 0);
  const premature = createUninstallAdmission({ confirm: async () => true, stopConnector: async () => true });
  assert.equal((await premature.handle({ kind: 'complete-uninstall' })).ok, false);
  assert.equal((await premature.handle({ kind: 'approve-uninstall', expected: 'uninstall' })).ok, false);
  assert.equal(premature.completed, false);
  const allowed = createUninstallAdmission({
    confirm: async (_message, expected) => expected === 'codexia.example.com',
    stopConnector: async () => {
      stop++;
      return true;
    },
  });
  assert.equal((await allowed.handle({ kind: 'approve-uninstall', expected: 'codexia.example.com' })).ok, true);
  assert.equal(allowed.completed, false);
  assert.equal((await allowed.handle({ kind: 'stop-connector' })).ok, true);
  assert.equal(allowed.completed, false);
  assert.equal((await allowed.handle({ kind: 'complete-uninstall' })).ok, true);
  assert.equal(allowed.completed, true);
  assert.equal((await allowed.handle({ kind: 'stop-connector' })).ok, false);
  assert.equal(allowed.completed, false);
  assert.equal(stop, 1);
  const absent = createUninstallAdmission({ confirm: async () => true, stopConnector: async () => true });
  assert.equal((await absent.handle({ kind: 'approve-uninstall', expected: 'uninstall' })).ok, true);
  assert.equal((await absent.handle({ kind: 'complete-uninstall' })).ok, true);
  assert.equal(absent.completed, true);
});

test('removal preserves every mounted child and nonlocal or shadowed parent', () => {
  const local = [{ target: '/', fstype: 'ext4' }];
  const targets = ['/home/codexia', '/etc/codexia'];
  assert.doesNotThrow(() => validateRemovalMounts(local, targets));
  for (const mount of [
    { target: '/home/codexia/external', fstype: 'tmpfs' },
    { target: '/home/codexia', fstype: 'ext4' },
    { target: '/home', fstype: 'nfs' },
    { target: '/', fstype: 'nfs' },
  ])
    assert.throws(() => validateRemovalMounts([...local, mount], targets));
});
