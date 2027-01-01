import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertPackageManagerIdle } from '../../../deploy/ansible/lifecycle.mjs';

/** flock(1) exit status for "another holder" (lifecycle.mjs uses the same value). */
export const HOST_LOCK_BUSY = 75;

export class HostLockBusy extends Error {
  constructor() {
    super('Another Codexia deployment, recovery or infrastructure change holds the host lock');
  }
}

const regularPrivate = stat => stat?.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600;

/**
 * The existing host lock file (`<state>/host.lock`, owner-only regular file, never followed through a symlink).
 * lifecycle.mjs on the VM creates it identically; it is not a second lock.
 */
export function hostLockFile(stateDirectory) {
  assert.ok(path.isAbsolute(stateDirectory) && !stateDirectory.includes('\n'), 'Invalid deployment state directory');
  fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const file = path.join(stateDirectory, 'host.lock');
  fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600));
  assert.ok(regularPrivate(fs.lstatSync(file)), 'Host lock is not an owner-only regular file');
  return file;
}

/**
 * Acquire the host lock for a whole transaction with the same technique as lifecycle.mjs: flock(2) attaches to the
 * open file description, which the engine keeps open and passes to every child as descriptor 9. A child that outlives
 * its parent (SIGKILL, orphaned provisioner) keeps the lock until it exits. Throws HostLockBusy without side effects.
 */
/** Written by the root half of `uninstall` while it deletes the VM side (uninstall.py). */
export const removalStarted = () => Boolean(fs.lstatSync('/var/lib/codexia-bootstrap/uninstall.started', { throwIfNoEntry: false }));

const heldHere = new Set();
const activeLocks = [];
/** The innermost lock this process currently holds, or null: observation inside a transaction reuses it instead of re-locking. */
export const currentHostLock = () => activeLocks.at(-1) ?? null;
/** True while this process holds the host lock through a transaction (children verify this process as the holder instead of re-locking). */
export const hostLockHeldHere = () => heldHere.size > 0;

export function acquireHostLock(stateDirectory, { inherited, removing = removalStarted } = {}) {
  const file = hostLockFile(stateDirectory);
  // A parent that already holds the lock passes its open file description: flock on it succeeds without a second holder.
  const fd =
    inherited ?? fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const opened = fs.fstatSync(fd);
  const named = fs.lstatSync(file);
  assert.ok(opened.dev === named.dev && opened.ino === named.ino, 'The inherited descriptor is not the host lock');
  const acquired = spawnSync('flock', ['--exclusive', '--nonblock', '-E', String(HOST_LOCK_BUSY), '9'], {
    stdio: ['ignore', 'ignore', 'pipe', ...Array(6).fill('ignore'), fd],
  });
  if (acquired.status !== 0) {
    fs.closeSync(fd);
    if (acquired.status === HOST_LOCK_BUSY) throw new HostLockBusy();
    throw new Error('Host lock could not be acquired');
  }
  try {
    assertPackageManagerIdle();
    // Read under the lock: a removal that started after an earlier check is seen here. The removal passes its own lock.
    if (inherited === undefined && removing()) throw new Error('撤去が途中です。sudo codexia-bootstrap uninstall を完了してください');
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  let open = true;
  const token = Symbol('host-lock');
  heldHere.add(token);
  const lock = Object.freeze({
    file,
    /** stdio for a child that must keep the lock alive after the engine ends. */
    stdio: ['ignore', 'pipe', 'pipe', ...Array(6).fill('ignore'), fd],
    held: () => open,
    release() {
      if (open) {
        open = false;
        heldHere.delete(token);
        activeLocks.splice(activeLocks.indexOf(lock), 1);
        fs.closeSync(fd);
      }
    },
  });
  activeLocks.push(lock);
  return lock;
}

/** Run one transaction while holding the host lock; the lock is released when it ends, however it ends. */
export async function withHostLock(stateDirectory, transaction, options) {
  const lock = acquireHostLock(stateDirectory, options);
  try {
    return await transaction(lock);
  } finally {
    lock.release();
  }
}

/** Hold a read-only snapshot lease on the existing host lock without creating files or downgrading an engine lease. */
export async function withExistingHostReadLock(file, transaction, verifyHolder) {
  let fd;
  try {
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const opened = fd === undefined ? undefined : fs.fstatSync(fd);
    if (opened) assert.ok(regularPrivate(opened), 'Host lock is not an owner-only regular file');
    const same = observed => (opened ? regularPrivate(observed) && observed.dev === opened.dev && observed.ino === opened.ino : !observed);
    if (verifyHolder) {
      assert.ok(opened, 'The declared holder has no host lock');
      await verifyHolder();
    } else if (opened) {
      const acquired = spawnSync('flock', ['--shared', '--nonblock', '-E', String(HOST_LOCK_BUSY), '9'], {
        stdio: ['ignore', 'ignore', 'pipe', ...Array(6).fill('ignore'), fd],
      });
      if (acquired.status === HOST_LOCK_BUSY) throw new HostLockBusy();
      assert.equal(acquired.status, 0, 'Host read lock could not be acquired');
    }
    assert.ok(same(fs.lstatSync(file, { throwIfNoEntry: false })), 'Host lock identity changed');
    const result = await transaction();
    if (verifyHolder) await verifyHolder();
    assert.ok(same(fs.lstatSync(file, { throwIfNoEntry: false })), 'Host lock identity changed');
    return result;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Observation (not a delay): true when nobody holds the host lock right now. */
export function hostLockFree(stateDirectory) {
  return spawnSync('flock', ['-xn', '-E', String(HOST_LOCK_BUSY), hostLockFile(stateDirectory), 'true']).status === 0;
}

/** Poll an observed condition (host lock released) up to an upper bound. */
export async function waitForHostLockRelease(stateDirectory, { timeoutMs = 30_000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!hostLockFree(stateDirectory)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return true;
}
