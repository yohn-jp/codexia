import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** flock(1) exit status for "another holder" (lifecycle.mjs uses the same value). */
export const HOST_LOCK_BUSY = 75;

export class HostLockBusy extends Error {
  constructor() { super('Another Codexia deployment, recovery or infrastructure change holds the host lock'); }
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
  fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600));
  assert.ok(regularPrivate(fs.lstatSync(file)), 'Host lock is not an owner-only regular file');
  return file;
}

/**
 * argv that runs `program` while holding the host lock (flock -xn on the lock file). The lock lives on the open file
 * description that every child inherits, so an orphaned child keeps it until it exits. The program is never started
 * when the lock is busy.
 */
export function underHostLock(stateDirectory, program, args) {
  return ['flock', '-xn', '-E', String(HOST_LOCK_BUSY), hostLockFile(stateDirectory), program, ...args];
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
