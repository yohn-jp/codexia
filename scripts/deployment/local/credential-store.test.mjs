import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { assertTmpfsDirectory, checkCredentialStorage, CREDENTIAL_PARENT, createCredentialStore, mountFor, swapDisabled } from './credential-store.mjs';
import { scriptedHost } from './credential-store.fixture.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });
function runtimeDirectory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credstore-'));
  dirs.push(dir);
  const runtime = path.join(dir, 'run');
  fs.mkdirSync(runtime, { mode: 0o700 });
  return runtime;
}
const codeOf = fn => { try { fn(); } catch (error) { return error.code; } return null; };
const SWAP_ON = 'Filename\t\tType\t\tSize\tUsed\tPriority\n/swapfile\tfile\t1024\t0\t-2\n';

describe('tmpfs-only credential store', () => {
  it('creates a 0700 session directory and a 0600 owner record on a swapless tmpfs, and inspects as safe', () => {
    const runtime = runtimeDirectory();
    const store = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) });
    assert.ok(store.directory.startsWith(path.join(runtime, CREDENTIAL_PARENT) + path.sep));
    assert.equal(fs.statSync(store.directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(store.directory, 'owner')).mode & 0o777, 0o600);
    // cf-style subdirectories exist for HOME/XDG/TMP and are owner-only
    for (const name of ['home', 'config', 'cache', 'data', 'state', 'tmp']) assert.equal(fs.statSync(store.environment(name)).mode & 0o777, 0o700);
    store.assertSafe();
    store.remove();
    assert.equal(fs.existsSync(store.directory), false);
    assert.equal(codeOf(() => store.assertSafe()), 'CRED_REMOVED');
  });

  it('has no fallback when XDG_RUNTIME_DIR is missing or relative', () => {
    assert.equal(codeOf(() => createCredentialStore({ env: {} })), 'CRED_NO_RUNTIME_DIR');
    assert.equal(codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: 'run/user/1' } })), 'CRED_NO_RUNTIME_DIR');
  });

  it('refuses a directory that is not on tmpfs (ext4, ramfs-like, overlay) and never creates anything there', () => {
    for (const fsType of ['ext4', 'overlay', 'ramfs', 'btrfs']) {
      const runtime = runtimeDirectory();
      assert.equal(codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { fsType }) })), 'CRED_NOT_TMPFS', fsType);
      assert.deepEqual(fs.readdirSync(runtime), []);
    }
  });

  it('refuses a runtime directory with loose permissions or another owner', () => {
    const runtime = runtimeDirectory();
    fs.chmodSync(runtime, 0o755);
    assert.equal(codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) })), 'CRED_PERMISSIONS');
    fs.chmodSync(runtime, 0o700);
    assert.equal(codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { uid: 4242 }) })), 'CRED_PERMISSIONS');
  });

  it('refuses when swap is active, unless the tmpfs mount forbids swapping (noswap)', () => {
    const runtime = runtimeDirectory();
    assert.equal(swapDisabled(SWAP_ON), false);
    assert.equal(codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { swaps: SWAP_ON }) })), 'CRED_SWAP');
    assert.deepEqual(fs.readdirSync(runtime), []);
    const store = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { swaps: SWAP_ON, mountOptions: 'rw,nosuid,noswap' }) });
    store.assertSafe();
    store.remove();
  });

  it('fails closed when the mount table or swap list cannot be read', () => {
    const runtime = runtimeDirectory();
    const host = { ...scriptedHost(runtime), readFile: () => { throw new Error('EACCES'); } };
    assert.equal(codeOf(() => assertTmpfsDirectory(runtime, { fs: host })), 'CRED_UNVERIFIABLE');
  });

  it('re-checks immediately before use: tampered mode, symlink, stray world-readable file, swap enabled later', () => {
    const runtime = runtimeDirectory();
    const store = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) });
    const credential = path.join(store.environment('config'), 'credentials.json');
    fs.writeFileSync(credential, '{}', { mode: 0o600 });
    store.assertSafe();
    fs.chmodSync(credential, 0o644);
    assert.equal(codeOf(() => store.assertSafe()), 'CRED_PERMISSIONS');
    fs.chmodSync(credential, 0o600);
    fs.symlinkSync('/etc/passwd', path.join(store.directory, 'link'));
    assert.equal(codeOf(() => store.assertSafe()), 'CRED_TREE');
    fs.rmSync(path.join(store.directory, 'link'));
    fs.chmodSync(store.directory, 0o750);
    assert.equal(codeOf(() => store.assertSafe()), 'CRED_PERMISSIONS');
    fs.chmodSync(store.directory, 0o700);
    store.assertSafe();
    store.remove();
    // swap switched on after creation is caught by a store bound to the changed host
    const second = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) });
    let swaps = 'Filename Type Size Used Priority\n';
    const dynamic = { ...scriptedHost(runtime), readFile: file => (file === '/proc/swaps' ? swaps : scriptedHost(runtime).readFile(file)) };
    assert.doesNotThrow(() => assertTmpfsDirectory(second.directory, { fs: dynamic }));
    swaps = SWAP_ON;
    assert.equal(codeOf(() => assertTmpfsDirectory(second.directory, { fs: dynamic })), 'CRED_SWAP');
    second.remove();
  });

  it('removes only dead sessions: a live concurrent session and unrelated entries survive', () => {
    const runtime = runtimeDirectory();
    const alive = pid => (pid === 111 ? '5000' : null);
    const first = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { pid: 111, alive }) });
    const parent = path.join(runtime, CREDENTIAL_PARENT);
    const deadSession = path.join(parent, 's-222-0123456789abcdef');
    fs.mkdirSync(path.join(deadSession, 'config'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(deadSession, 'owner'), '222 9999\n', { mode: 0o600 });
    fs.writeFileSync(path.join(deadSession, 'config', 'credentials.json'), '{"oauth_token":"residue"}', { mode: 0o600 });
    const reusedPid = path.join(parent, 's-111-fedcba9876543210'); // same pid but a different start time (pid reuse)
    fs.mkdirSync(reusedPid, { mode: 0o700 });
    fs.writeFileSync(path.join(reusedPid, 'owner'), '111 1\n', { mode: 0o600 });
    const unfinished = path.join(parent, 's-333-aaaaaaaaaaaaaaaa');
    fs.mkdirSync(unfinished, { mode: 0o700 });
    const unrelated = path.join(parent, 'keep-me');
    fs.mkdirSync(unrelated, { mode: 0o700 });
    const notices = [];
    const second = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { pid: 222, alive: pid => (pid === 111 ? '5000' : pid === 222 ? '7000' : null) }), notice: line => notices.push(line) });
    assert.equal(fs.existsSync(first.directory), true, 'live session untouched');
    assert.equal(fs.existsSync(deadSession), false);
    assert.equal(fs.existsSync(reusedPid), false);
    assert.equal(fs.existsSync(unfinished), false);
    assert.equal(fs.existsSync(unrelated), true);
    assert.equal(second.stale.length, 3);
    assert.match(notices.join('\n'), /サーバー側のOAuth失効は未検証/);
    assert.ok(!notices.join('\n').includes('residue'));
    first.remove();
    second.remove();
  });

  it('doctor check reports OK / MISSING / UNKNOWN with a remedy and no persistent fallback', () => {
    const runtime = runtimeDirectory();
    assert.equal(checkCredentialStorage({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) }).status, 'OK');
    const ext4 = checkCredentialStorage({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { fsType: 'ext4' }) });
    assert.equal(ext4.status, 'MISSING');
    assert.match(ext4.remedy, /tmpfs/);
    assert.equal(checkCredentialStorage({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { swaps: SWAP_ON }) }).status, 'MISSING');
    assert.equal(checkCredentialStorage({ env: {} }).status, 'MISSING');
    assert.equal(checkCredentialStorage({ env: { XDG_RUNTIME_DIR: runtime }, fs: { ...scriptedHost(runtime), readFile: () => { throw new Error('x'); } } }).status, 'UNKNOWN');
  });

  it('parses mountinfo with the longest matching mount point and octal escapes', () => {
    const text = ['1 0 0:1 / / rw - ext4 /dev/a rw', '2 1 0:2 / /run rw - tmpfs tmpfs rw', '3 2 0:3 / /run/user/1000 rw,noswap - tmpfs tmpfs rw', '4 1 0:4 / /mnt/a\\040b rw - ext4 /dev/b rw'].join('\n');
    assert.equal(mountFor(text, '/run/user/1000/x').mountPoint, '/run/user/1000');
    assert.deepEqual(mountFor(text, '/run/user/1000/x').options.includes('noswap'), true);
    assert.equal(mountFor(text, '/run/other').mountPoint, '/run');
    assert.equal(mountFor(text, '/mnt/a b/c').fsType, 'ext4');
    assert.equal(mountFor(text, '/home').mountPoint, '/');
  });
});
