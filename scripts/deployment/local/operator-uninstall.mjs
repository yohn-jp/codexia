// Root half of the explicitly authorized uninstall. Cloudflare removal stays with the existing service-account operation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertPackageManagerIdle } from '../../../deploy/ansible/lifecycle.mjs';
import { installNewFile, readProtectedFile, statOf } from '../host/common.mjs';

const home = '/home/codexia';
const marker = '/var/lib/codexia-bootstrap/uninstall.started';
const connector = 'codexia-cloudflared.service';
const units = [connector, 'codexia-api.socket', 'codexia-api-gate.service'];
const paths = [
  '/etc/systemd/system/codexia-cloudflared.service',
  '/usr/local/lib/systemd/system/codexia-api.socket',
  '/usr/local/lib/systemd/system/codexia-api-gate.service',
  '/usr/local/sbin/codexia-api-gate',
  '/etc/sudoers.d/codexia-api-gate',
  '/etc/codexia',
  '/opt/codexia',
  '/var/lib/codexia-origin',
  '/var/lib/codexia-bootstrap',
];
const localFilesystems = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs']);
const warning =
  'VM内の原稿を含むDB、秘密、State、VM内バックアップを削除します。元に戻せません。撤去対象の管理SSHから操作中の場合は接続が切断されます。';

export function validateRemovalMounts(mounts, targets = [home, ...paths]) {
  for (const target of targets) {
    assert.ok(!mounts.some(item => item.target === target || item.target.startsWith(`${target}/`)), 'A removal path contains a mount');
    const holding = mounts
      .filter(item => target.startsWith(`${item.target.replace(/\/$/u, '')}/`))
      .sort((a, b) => b.target.length - a.target.length);
    assert.ok(
      holding.length &&
        holding.filter(item => item.target.length === holding[0].target.length).every(item => localFilesystems.has(item.fstype)),
      'A removal path is not on a local filesystem',
    );
  }
}

async function inspectRemoval(expected, rootRun) {
  // findmnt's existing JSON output is the kernel's mount table, avoiding an independent mountinfo parser.
  const { stdout } = await rootRun('/usr/bin/findmnt', ['--kernel', '--list', '--json', '--output', 'TARGET,FSTYPE']);
  const { filesystems } = JSON.parse(stdout);
  assert.ok(Array.isArray(filesystems));
  validateRemovalMounts(filesystems);
  for (const name of [home, ...paths]) {
    for (let parent = path.dirname(name); parent !== '/'; parent = path.dirname(parent)) {
      const info = await statOf(parent);
      if (info) assert.ok(info.isDirectory(), 'A removal path has a linked or invalid parent');
    }
    const info = await statOf(name);
    if (info) assert.equal(info.uid, name === home ? expected.uid : 0);
  }
}

async function inactive(unit, rootRun) {
  const shown = await rootRun('/usr/bin/systemctl', ['show', unit, '--property=ActiveState', '--value'], { allow: null });
  return shown.code === 0 && ['inactive', 'failed'].includes(shown.stdout);
}
async function stopUnit(unit, rootRun) {
  await rootRun('/usr/bin/systemctl', ['disable', '--now', unit], { allow: null });
  assert.ok(await inactive(unit, rootRun), 'Unit shutdown is not verified');
}

async function stopService(service, rootRun) {
  await rootRun('/usr/bin/loginctl', ['disable-linger', service.name], { allow: null });
  await rootRun('/usr/bin/loginctl', ['terminate-user', service.name], { allow: null });
  const unit = `user@${service.uid}.service`;
  await rootRun('/usr/bin/systemctl', ['stop', unit], { allow: null });
  assert.ok(await inactive(unit, rootRun), 'Service manager shutdown is not verified');
  const deadline = Date.now() + 10000;
  do {
    await rootRun('/usr/bin/pkill', ['-KILL', '-u', String(service.uid)], { allow: null });
    const { code } = await rootRun('/usr/bin/pgrep', ['-u', String(service.uid)], { allow: null });
    if (code === 1) return;
    assert.equal(code, 0);
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('Service account still has processes');
}

export async function removeVm(service, expected, { rootRun, readIdentity, groupExclusive }) {
  await inspectRemoval(expected, rootRun);
  for (const unit of units) await stopUnit(unit, rootRun);
  if (service) await stopService(service, rootRun);
  await inspectRemoval(expected, rootRun);
  if (service) await rootRun('/usr/sbin/userdel', ['--remove', service.name]);
  const records = await readIdentity(rootRun, expected);
  if (records.groupByName) {
    assert.ok(records.groupByName === records.groupByGid && (await groupExclusive(records.groupByName, null, rootRun, expected)));
    await rootRun('/usr/sbin/groupdel', ['codexia']);
  }
  for (const name of [home, ...paths]) await fs.promises.rm(name, { recursive: true, force: true });
  await rootRun('/usr/bin/systemctl', ['daemon-reload']);
}

async function ensureUninstallManager(service, rootRun) {
  const shown = await rootRun('/usr/bin/loginctl', ['show-user', service.name, '--property=Linger', '--value'], { allow: null });
  if (shown.stdout.trim() === 'yes') return;
  const manager = await rootRun('/usr/bin/systemctl', ['is-active', `user@${service.uid}.service`], { allow: null });
  assert.ok([0, 3, 4].includes(manager.code));
  if (manager.code !== 0)
    for (const relative of ['.config/containers/systemd', '.config/systemd/user'])
      assert.equal(await statOf(path.join(service.home, relative)), null, 'Stopped runtime requires explicit maintenance');
  await rootRun('/usr/bin/loginctl', ['enable-linger', service.name]);
}

export function createUninstallAdmission({ confirm, stopConnector, running = () => true }) {
  let approved = false;
  let connectorStopped = false;
  let completed = false;
  let failed = false;
  const refused = code => {
    failed = true;
    return { ok: false, code };
  };
  return {
    get completed() {
      return completed && !failed;
    },
    async handle(request) {
      if (!running()) return refused('INTERRUPTED');
      if (failed || completed) return refused('INVALID_REQUEST');
      if (
        request?.kind === 'approve-uninstall' &&
        Object.keys(request).length === 2 &&
        !approved &&
        typeof request.expected === 'string' &&
        /^(?:uninstall|[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)$/u.test(request.expected)
      ) {
        approved = (await confirm(warning, request.expected)) && running();
        return approved ? { ok: true } : refused('NOT_APPROVED');
      }
      if (request?.kind === 'stop-connector' && Object.keys(request).length === 1 && approved && !connectorStopped) {
        connectorStopped = await stopConnector();
        return connectorStopped ? { ok: true } : refused('CONNECTOR_STOP_FAILED');
      }
      if (request?.kind === 'complete-uninstall' && Object.keys(request).length === 1 && approved) {
        completed = true;
        return { ok: true };
      }
      return refused('INVALID_REQUEST');
    },
  };
}

export async function uninstallOperator(args, { confirm, signal, services }) {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`使い方: sudo codexia-bootstrap uninstall\n${warning}\n`);
    return 0;
  }
  const {
    flock,
    groupExclusive,
    identity,
    lockedPrivateHome,
    prepareSlots,
    protectedStateDirectory,
    readIdentity,
    rootRun,
    serviceFrom,
    superviseService,
  } = services;
  const records = await readIdentity(rootRun);
  const service = records.byName ? serviceFrom(records) : null;
  if (!service) assert.equal(records.byUid, null);
  if (records.groupByName || records.groupByGid)
    assert.ok(records.groupByName === records.groupByGid && (await groupExclusive(records.groupByName, service?.name ?? null, rootRun)));
  if (!service && !records.groupByName && !(await Promise.all([home, ...paths].map(statOf))).some(Boolean)) return 0;
  const previous = await statOf(marker);
  if (previous) {
    await protectedStateDirectory();
    assert.deepEqual(JSON.parse(await readProtectedFile(marker, 0, 0o600)), identity);
  }
  const homeInfo = await statOf(home);
  if (!previous) assert.equal(Boolean(service), Boolean(homeInfo), 'The account and its home differ; Cloudflare state is unverified');
  if (service && homeInfo) assert.ok(await lockedPrivateHome(service, rootRun));
  await inspectRemoval(identity, rootRun);
  let slot;
  try {
    if (service && homeInfo) {
      const { slots } = await prepareSlots(service);
      slot = slots['host-config'];
      fs.closeSync(slots.connector);
      flock(slot);
      assertPackageManagerIdle();
    }
    if (!previous && slot !== undefined) {
      await ensureUninstallManager(service, rootRun);
      const admission = createUninstallAdmission({
        confirm,
        running: () => !signal.aborted,
        stopConnector: async () => {
          await rootRun('/usr/bin/systemctl', ['stop', connector], { allow: null });
          return inactive(connector, rootRun);
        },
      });
      const status = await superviseService(service, ['uninstall', ...args], {
        signal,
        descriptors: [slot],
        extraEnvironment: { CODEXIA_UNINSTALL_LOCK_FD: '5' },
        clean: () => admission.completed,
        handle: request => admission.handle(request),
      });
      if (status !== 0 || !admission.completed) return status || 3;
    } else if (!(await confirm(`${warning}\nCloudflare資源は既存の撤去記録に従います。`, 'uninstall'))) return 2;
    if (signal.aborted) return 130;
    await protectedStateDirectory();
    if (!previous) await installNewFile(marker, JSON.stringify(identity), 0o600, 0, 0);
    await removeVm(service, identity, services);
    process.stderr.write(
      '撤去しました。パッケージは sudo apt purge codexia-bootstrap で削除できます。VM外のバックアップは残しています。\n',
    );
    return 0;
  } finally {
    if (slot !== undefined) fs.closeSync(slot);
  }
}
