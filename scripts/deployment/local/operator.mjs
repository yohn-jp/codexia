// Root half of the existing APT Bootstrap entry. All product orchestration stays in the service account.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import tty from 'node:tty';
import { fileURLToPath } from 'node:url';
import { assertPackageManagerIdle } from '../../../deploy/ansible/lifecycle.mjs';
import { runHostProgram } from '../engine/host-program.mjs';
import { hostDirectory, installNewFile, readProtectedFile, run, statOf, userEnvironment } from '../host/common.mjs';
import { validateServiceIdentityRecords } from '../host/configure.mjs';
import { redactText } from './diagnostics.mjs';
import { assertHeldSlot, createOperatorSession, openLockSlots, operatorSlots } from './operator-protocol.mjs';
import { uninstallOperator } from './operator-uninstall.mjs';

const PACKAGE = '/usr/lib/codexia-bootstrap';
const NODE = `${PACKAGE}/node/bin/node`;
const USER = 'codexia';
const HOME = '/home/codexia';
const STATE = '/var/lib/codexia-bootstrap';
const ADMIN_LOCK = '/run/codexia-bootstrap-sudo.lock';
const accountMarker = path.join(STATE, 'service-account.pending');
const removalMarker = path.join(STATE, 'uninstall.started');
const contract = JSON.parse(fs.readFileSync(new URL('../../../deploy/product-contract.json', import.meta.url)));
export const identity = { uid: contract.serviceUid, gid: contract.serviceGid };

const fixedPath = `${PACKAGE}/bin:/usr/local/bin:/usr/bin:/bin`;
const terminalEnvironment = source =>
  Object.fromEntries(
    ['TERM', 'COLORTERM'].filter(key => /^[A-Za-z0-9._+-]{1,64}$/u.test(source[key] ?? '')).map(key => [key, source[key]]),
  );
const environment = { PATH: fixedPath, HOME: '/root', LANG: 'C.UTF-8' };
const serviceEnv = service => ({
  ...environment,
  ...userEnvironment({ ...service, username: USER }),
  ...terminalEnvironment(process.env),
  ...(process.env.NO_COLOR !== undefined && { NO_COLOR: '1' }),
});
export const rootRun = (file, args, options = {}) => run(file, args, { env: environment, ...options });
const setpriv = service => [`--reuid=${service.uid}`, `--regid=${service.gid}`, '--init-groups', '--'];

export async function getent(database, key, execute) {
  const result = await execute('/usr/bin/getent', [database, ...(key === undefined ? [] : [String(key)])], { allow: [0, 2] });
  return result.code === 0 ? result.stdout : null;
}

export async function readIdentity(execute, expected = identity) {
  const [byName, byUid, groupByName, groupByGid] = await Promise.all([
    getent('passwd', USER, execute),
    getent('passwd', expected.uid, execute),
    getent('group', USER, execute),
    getent('group', expected.gid, execute),
  ]);
  return { byName, byUid, groupByName, groupByGid };
}

export async function groupExclusive(group, member, execute, expected = identity) {
  if (!group) return false;
  const [name, , gid, members] = group.split(':');
  if (
    name !== USER ||
    Number(gid) !== expected.gid ||
    members
      .split(',')
      .filter(Boolean)
      .some(value => value !== member)
  )
    return false;
  const entries = await getent('passwd', undefined, execute);
  return (
    entries !== null &&
    entries.split('\n').every(line => {
      const fields = line.split(':');
      return Number(fields[3]) !== expected.gid || fields[0] === member;
    })
  );
}

export function serviceFrom(records) {
  assert.equal(records.groupByName, records.groupByGid);
  return validateServiceIdentityRecords({ ...records, ...identity, home: HOME }).service;
}

export async function lockedPrivateHome(service, execute) {
  const [info, password] = await Promise.all([statOf(service.home), execute('/usr/bin/passwd', ['--status', USER])]);
  return (
    info?.isDirectory() &&
    info.uid === service.uid &&
    info.gid === service.gid &&
    (info.mode & 0o777) === 0o700 &&
    password.stdout.split(/\s+/u)[1] === 'L'
  );
}

export async function protectedStateDirectory() {
  const info = await statOf(STATE);
  if (info) assert.ok(info.isDirectory() && info.uid === 0 && (info.mode & 0o022) === 0);
  else {
    await hostDirectory(STATE, { uid: 0, gid: 0, mode: 0o755, create: true });
    const parent = await open(path.dirname(STATE), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  }
}

/** The one durable account-creation intent is justified only by a potentially interrupted group/account/home transaction. */
export async function ensureServiceAccount({ confirm, execute = rootRun } = {}) {
  const stateDirectory = await statOf(STATE);
  if (stateDirectory) assert.ok(stateDirectory.isDirectory() && stateDirectory.uid === 0 && (stateDirectory.mode & 0o022) === 0);
  const previous = stateDirectory ? await statOf(accountMarker) : null;
  if (previous) assert.deepEqual(JSON.parse(await readProtectedFile(accountMarker, 0, 0o600)), identity);
  const records = await readIdentity(execute);
  if (records.byName) {
    const service = serviceFrom(records);
    assert.ok(await groupExclusive(records.groupByName, USER, execute));
    if (!previous) {
      assert.ok(await lockedPrivateHome(service, execute), '既存サービスアカウントの保護状態を確認できません');
      return service;
    }
  } else {
    assert.equal(records.byUid, null);
    if (!previous) assert.equal(await statOf(HOME), null);
    if (records.groupByName || records.groupByGid) {
      assert.ok(previous && records.groupByName === records.groupByGid && (await groupExclusive(records.groupByName, null, execute)));
    }
  }
  assert.ok(
    await confirm(`Codexia 専用アカウント ${USER}（uid/gid ${identity.uid}/${identity.gid}、パスワードロック）を作成または再開します。`),
    'NOT_APPROVED',
  );
  if (!previous) {
    await protectedStateDirectory();
    await installNewFile(accountMarker, JSON.stringify(identity), 0o600, 0, 0);
  }
  if (!records.byName) {
    if (!records.groupByName) await execute('/usr/sbin/groupadd', ['--gid', String(identity.gid), USER]);
    await execute('/usr/sbin/useradd', [
      '--uid',
      String(identity.uid),
      '--gid',
      String(identity.gid),
      '--no-create-home',
      '--home-dir',
      HOME,
      '--shell',
      '/bin/bash',
      USER,
    ]);
  }
  const service = serviceFrom(await readIdentity(execute));
  await execute('/usr/bin/passwd', ['--lock', USER]);
  if (!(await statOf(HOME))) await fs.promises.mkdir(HOME, { mode: 0o700 });
  const directory = await open(HOME, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const info = await directory.stat();
    assert.ok(info.isDirectory() && [0, service.uid].includes(info.uid));
    await directory.chown(service.uid, service.gid);
    await directory.chmod(0o700);
  } finally {
    await directory.close();
  }
  assert.ok(await lockedPrivateHome(service, execute));
  await rm(accountMarker);
  const state = await open(STATE, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    await state.sync();
  } finally {
    await state.close();
  }
  return service;
}

async function verifyPackage(expectedVersion) {
  // The wrapper starts exactly this already installed, root-owned Node. Never locate a distribution or user Node.
  assert.equal(process.execPath, NODE);
  for (const file of [
    PACKAGE,
    `${PACKAGE}/node`,
    path.dirname(NODE),
    NODE,
    `${PACKAGE}/scripts`,
    `${PACKAGE}/scripts/deployment`,
    path.dirname(fileURLToPath(import.meta.url)),
  ]) {
    const info = await statOf(file);
    assert.ok(info && info.uid === 0 && info.gid === 0 && (info.mode & 0o022) === 0);
  }
  const writable = await rootRun('/usr/bin/find', [
    PACKAGE,
    '-xdev',
    '(',
    '!',
    '-user',
    'root',
    '-o',
    '!',
    '-group',
    'root',
    '-o',
    '(',
    '!',
    '-type',
    'l',
    '-a',
    '-perm',
    '/022',
    ')',
    ')',
    '-print',
    '-quit',
  ]);
  assert.equal(writable.stdout, '');
  await rootRun('/bin/bash', [`${PACKAGE}/scripts/deployment/package/package-integrity.sh`]);
  const result = await rootRun('/usr/bin/dpkg-query', ['-W', '-f=${Version}', 'codexia-bootstrap']);
  assert.ok(result.stdout && (!expectedVersion || result.stdout === expectedVersion), 'APT package changed; restart Bootstrap');
  return result.stdout;
}

export function flock(fd) {
  const result = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '-E', '75', '9'], {
    env: environment,
    stdio: [...Array(9).fill('ignore'), fd],
  });
  assert.equal(result.status, 0, 'Another host operation is active');
}

function acquireAdminLock() {
  const fd = fs.openSync(ADMIN_LOCK, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const info = fs.fstatSync(fd);
    assert.ok(info.isFile() && info.uid === 0 && (info.mode & 0o777) === 0o600);
    flock(fd);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// The service, not root, creates the canonical lock. The parent opens only its existing inode.
export async function prepareSlots(service) {
  const directory = path.join(service.home, '.local/state/codexia-deploy');
  await rootRun(
    '/usr/bin/setpriv',
    [
      ...setpriv(service),
      NODE,
      '--input-type=module',
      '-e',
      `import {hostLockFile} from "${PACKAGE}/scripts/deployment/engine/lock.mjs";hostLockFile(process.argv[1]);`,
      directory,
    ],
    { env: serviceEnv(service) },
  );
  const lock = path.join(directory, 'host.lock');
  return { lock, slots: openLockSlots(lock, service.uid) };
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function planDescription(plan) {
  const lines = [
    `Plan SHA-256: ${plan.planSha256}`,
    `対象: ${plan.target.repository}（repository ID ${plan.target.repositoryId}, owner ID ${plan.target.ownerId}）`,
  ];
  for (const { operation, request } of plan.operations) {
    if (operation === 'configure-host') {
      lines.push('ホスト基盤・標準パッケージ・systemd の収束');
      if (request.deployPublicKey)
        lines.push(`管理SSH公開鍵 SHA-256: ${digest(Buffer.from(request.deployPublicKey.split(' ')[1], 'base64'))}`);
    } else if (operation === 'base-runtime') {
      lines.push('PostgreSQL・State・公開ゲートの収束');
      if (request.databaseInitializationApproved) lines.push('DB初期化の承認を含む');
      if (request.expectedAbsentDatabase !== null) lines.push(`DB復旧対象: ${request.expectedAbsentDatabase}（実観測が一致する場合のみ）`);
    } else {
      lines.push(`管理Connector配置・起動: Tunnel ID ${plan.tunnelId}`);
    }
  }
  return lines.join('\n');
}

async function terminalApproval(question, signal, expected = '2') {
  const fd = fs.openSync('/dev/tty', fs.constants.O_RDONLY | fs.constants.O_NOCTTY);
  const terminal = new tty.ReadStream(fd);
  const prompt = createInterface({ input: terminal, output: process.stderr, terminal: false });
  try {
    const text = expected === '2' ? '1 [中止] / 2 [この内容で実行]（既定: 中止）' : `承認する場合は ${expected} と入力`;
    const answer = await prompt.question(`\n${question}\n${text}: `, { signal });
    return answer === expected && !signal.aborted;
  } catch {
    return false;
  } finally {
    prompt.close();
    terminal.destroy();
  }
}

// Maximum root request is the existing 4,096-character printable connector token (JSON escapes at most double it),
// followed by fixed-size repository/Tunnel IDs and the validated Ed25519 key (no comment).
const FRAME_BOUND = 16384;
async function* frames(stream) {
  let pending = Buffer.alloc(0);
  for await (const part of stream) {
    pending = Buffer.concat([pending, part]);
    for (;;) {
      const end = pending.indexOf(10);
      if (end < 0) break;
      assert.ok(end <= FRAME_BOUND);
      yield JSON.parse(pending.subarray(0, end).toString('utf8'));
      pending = pending.subarray(end + 1);
    }
    assert.ok(pending.length <= FRAME_BOUND);
  }
  assert.equal(pending.length, 0);
}

function writeResponse(stream, response) {
  return new Promise((resolve, reject) => stream.write(`${JSON.stringify(response)}\n`, error => (error ? reject(error) : resolve())));
}

const rootOperationTimeouts = Object.freeze({ 'configure-host': 540_000, 'base-runtime': 600_000, connector: 180_000 });

async function runFixedOperation(operation, request, stage, slots) {
  return runHostProgram({
    operation,
    request,
    env: { ...environment, CODEXIA_OPERATOR_HOST_LOCK_FD: '9' },
    operatorLockFd: slots[stage],
    timeoutMs: rootOperationTimeouts[operation],
    onProgress: ({ task }) => process.stderr.write(`${redactText(task)}\n`),
  });
}

/** Parent and child share only the fixed terminal and private inherited descriptors. */
export async function superviseService(service, args, { signal, handle, descriptors, extraEnvironment = {}, clean = () => true }) {
  let child;
  let exited;
  const stop = () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGUSR2');
  };
  try {
    assert.ok(!signal.aborted);
    child = spawn('/usr/bin/setpriv', [...setpriv(service), NODE, `${PACKAGE}/scripts/deployment/local/bootstrap.mjs`, ...args], {
      cwd: service.home,
      env: {
        ...serviceEnv(service),
        CODEXIA_OPERATOR_REQUEST_FD: '3',
        CODEXIA_OPERATOR_RESPONSE_FD: '4',
        ...extraEnvironment,
      },
      stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe', ...descriptors],
    });
    exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, sig) => resolve(code ?? (sig ? 3 : 1)));
    });
    exited.catch(() => {});
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    for await (const message of frames(child.stdio[3])) await writeResponse(child.stdio[4], await handle(message));
    // Normal EOF occurs just before exit. Unexpected channel loss must never wait indefinitely.
    const status = await Promise.race([exited, delay(2000, null, { ref: false })]);
    if (status === null) throw new Error('Operator channel closed');
    return status === 0 && !clean() ? 3 : status;
  } catch {
    stop();
    child?.stdio[3]?.destroy();
    child?.stdio[4]?.destroy();
    if (exited) {
      const status = await Promise.race([exited.catch(() => 3), delay(2000, null, { ref: false })]);
      if (status === null) {
        // All already dispatched fixed root operations were awaited above. The child or its
        // descendants retain the existing host-lock OFD until their own work finishes.
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        child.unref();
      }
    }
    return 3;
  } finally {
    signal.removeEventListener('abort', stop);
    child?.stdio[3]?.destroy();
    child?.stdio[4]?.destroy();
  }
}

export async function runOperator(args, { signal, confirm, version } = {}) {
  const service = await ensureServiceAccount({ confirm });
  const { lock, slots } = await prepareSlots(service);
  const release = stage => {
    if (slots[stage] === undefined) return;
    fs.closeSync(slots[stage]);
    delete slots[stage];
  };
  const session = createOperatorSession({
    approve: plan => confirm(planDescription(plan)),
    acquire: async stage => {
      flock(slots[stage]);
      assertPackageManagerIdle();
      await verifyPackage(version);
    },
    assertHeld: stage => assertHeldSlot(slots[stage], lock, service.uid),
    execute: (operation, request, stage) => runFixedOperation(operation, request, stage, slots),
    release,
    running: () => !signal.aborted,
  });
  try {
    return await superviseService(service, ['run', ...args], {
      signal,
      handle: message => session.handle(message),
      clean: () => session.clean,
      descriptors: [slots['host-config'], slots.connector],
    });
  } finally {
    session.close();
    for (const stage of Object.keys(operatorSlots)) release(stage);
  }
}

export async function operatorMain([command, ...args]) {
  assert.equal(process.getuid(), 0);
  assert.ok(process.env.SUDO_USER && !['root', USER].includes(process.env.SUDO_USER));
  assert.ok(['run', 'uninstall'].includes(command));
  if (command === 'uninstall' && (args.includes('--help') || args.includes('-h'))) {
    return uninstallOperator(args, {});
  }
  assert.ok(process.stdin.isTTY && process.stderr.isTTY, 'Operator terminal is required');
  const lock = acquireAdminLock();
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(event, interrupt);
  const confirm = (question, expected) => terminalApproval(question, controller.signal, expected);
  try {
    assertPackageManagerIdle();
    const version = await verifyPackage();
    assert.ok(!(await statOf('/etc/sudoers.d/codexia-bootstrap')), 'Remove the retired privilege configuration before continuing');
    if (command === 'uninstall') {
      return await uninstallOperator(args, {
        confirm,
        signal: controller.signal,
        services: {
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
        },
      });
    }
    assert.ok(!(await statOf(removalMarker)), 'Complete the interrupted uninstall before continuing');
    return await runOperator(args, { signal: controller.signal, confirm, version });
  } finally {
    for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(event, interrupt);
    fs.closeSync(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await operatorMain(process.argv.slice(2));
  } catch (error) {
    const code = /^[A-Z][A-Z0-9_]+$/u.test(error?.code ?? '') ? error.code : 'OPERATOR_FAILED';
    process.stderr.write(`特権操作を停止しました（${code}）。対象と配備状態を確認して再実行してください。\n`);
    process.exitCode = 3;
  }
}
