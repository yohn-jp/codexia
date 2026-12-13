import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { scriptedHost } from './credential-store.fixture.mjs';
import {
  assertTmpfsDirectory,
  CREDENTIAL_PARENT,
  checkCredentialStorage,
  createCredentialStore,
  isResidue,
  mountFor,
  swapDisabled,
} from './credential-store.mjs';

const dirs = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});
function runtimeDirectory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credstore-'));
  dirs.push(dir);
  const runtime = path.join(dir, 'run');
  fs.mkdirSync(runtime, { mode: 0o700 });
  return runtime;
}
const codeOf = fn => {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return null;
};
const SWAP_ON = 'Filename\t\tType\t\tSize\tUsed\tPriority\n/swapfile\tfile\t1024\t0\t-2\n';

describe('tmpfs-only credential store', () => {
  it('creates a 0700 session directory and a 0600 owner record on a swapless tmpfs, and inspects as safe', () => {
    const runtime = runtimeDirectory();
    const store = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) });
    assert.ok(store.directory.startsWith(path.join(runtime, CREDENTIAL_PARENT) + path.sep));
    assert.equal(fs.statSync(store.directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(store.directory, 'owner')).mode & 0o777, 0o600);
    // cf-style subdirectories exist for HOME/XDG/TMP and are owner-only
    for (const name of ['home', 'config', 'cache', 'data', 'state', 'tmp'])
      assert.equal(fs.statSync(store.environment(name)).mode & 0o777, 0o700);
    store.assertSafe();
    store.remove();
    assert.equal(fs.existsSync(store.directory), false);
    assert.equal(
      codeOf(() => store.assertSafe()),
      'CRED_REMOVED',
    );
  });

  it('has no fallback when XDG_RUNTIME_DIR is missing or relative', () => {
    assert.equal(
      codeOf(() => createCredentialStore({ env: {} })),
      'CRED_NO_RUNTIME_DIR',
    );
    assert.equal(
      codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: 'run/user/1' } })),
      'CRED_NO_RUNTIME_DIR',
    );
  });

  it('refuses a directory that is not on tmpfs (ext4, ramfs-like, overlay) and never creates anything there', () => {
    for (const fsType of ['ext4', 'overlay', 'ramfs', 'btrfs']) {
      const runtime = runtimeDirectory();
      assert.equal(
        codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { fsType }) })),
        'CRED_NOT_TMPFS',
        fsType,
      );
      assert.deepEqual(fs.readdirSync(runtime), []);
    }
  });

  it('refuses a runtime directory with loose permissions or another owner', () => {
    const runtime = runtimeDirectory();
    fs.chmodSync(runtime, 0o755);
    assert.equal(
      codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) })),
      'CRED_PERMISSIONS',
    );
    fs.chmodSync(runtime, 0o700);
    assert.equal(
      codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { uid: 4242 }) })),
      'CRED_PERMISSIONS',
    );
  });

  it('refuses when swap is active, unless the tmpfs mount forbids swapping (noswap)', () => {
    const runtime = runtimeDirectory();
    assert.equal(swapDisabled(SWAP_ON), false);
    assert.equal(
      codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { swaps: SWAP_ON }) })),
      'CRED_SWAP',
    );
    assert.deepEqual(fs.readdirSync(runtime), []);
    const store = createCredentialStore({
      env: { XDG_RUNTIME_DIR: runtime },
      fs: scriptedHost(runtime, { swaps: SWAP_ON, mountOptions: 'rw,nosuid,noswap' }),
    });
    store.assertSafe();
    store.remove();
  });

  it('fails closed when the mount table or swap list cannot be read', () => {
    const runtime = runtimeDirectory();
    const host = {
      ...scriptedHost(runtime),
      readFile: () => {
        throw new Error('EACCES');
      },
    };
    assert.equal(
      codeOf(() => assertTmpfsDirectory(runtime, { fs: host })),
      'CRED_UNVERIFIABLE',
    );
  });

  it('re-checks immediately before use: tampered mode, symlink, stray world-readable file, swap enabled later', () => {
    const runtime = runtimeDirectory();
    const store = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) });
    const credential = path.join(store.environment('config'), 'credentials.json');
    fs.writeFileSync(credential, '{}', { mode: 0o600 });
    store.assertSafe();
    fs.chmodSync(credential, 0o644);
    assert.equal(
      codeOf(() => store.assertSafe()),
      'CRED_PERMISSIONS',
    );
    fs.chmodSync(credential, 0o600);
    fs.symlinkSync('/etc/passwd', path.join(store.directory, 'link'));
    assert.equal(
      codeOf(() => store.assertSafe()),
      'CRED_TREE',
    );
    fs.rmSync(path.join(store.directory, 'link'));
    fs.chmodSync(store.directory, 0o750);
    assert.equal(
      codeOf(() => store.assertSafe()),
      'CRED_PERMISSIONS',
    );
    fs.chmodSync(store.directory, 0o700);
    store.assertSafe();
    store.remove();
    // swap switched on after creation is caught by a store bound to the changed host
    const second = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) });
    let swaps = 'Filename Type Size Used Priority\n';
    const dynamic = { ...scriptedHost(runtime), readFile: file => (file === '/proc/swaps' ? swaps : scriptedHost(runtime).readFile(file)) };
    assert.doesNotThrow(() => assertTmpfsDirectory(second.directory, { fs: dynamic }));
    swaps = SWAP_ON;
    assert.equal(
      codeOf(() => assertTmpfsDirectory(second.directory, { fs: dynamic })),
      'CRED_SWAP',
    );
    second.remove();
  });

  const parentOf = runtime => path.join(runtime, CREDENTIAL_PARENT);
  const session = (runtime, name, owner) => {
    const dir = path.join(parentOf(runtime), name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (owner !== undefined) fs.writeFileSync(path.join(dir, 'owner'), owner, { mode: 0o600 });
    return dir;
  };
  const sweep = (runtime, pid, alive, notice = () => {}) =>
    createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { pid, alive }), notice });

  it('removes only confirmed residue: a dead owner and a confirmed PID reuse; live, initializing, partial and unobservable sessions survive', () => {
    const runtime = runtimeDirectory();
    fs.mkdirSync(parentOf(runtime), { mode: 0o700 });
    const live = session(runtime, 's-111-0000000000000001', '111 5000\n');
    const initializing = session(runtime, 's-111-0000000000000002'); // alive pid, owner not written yet
    const partial = session(runtime, 's-111-0000000000000003', '111 50'); // torn owner record of a live pid
    const unobservable = session(runtime, 's-444-0000000000000004', '444 1\n'); // /proc unreadable: not proven dead
    const unobservableNoOwner = session(runtime, 's-444-0000000000000005');
    const unrelated = session(runtime, 'keep-me', '1 1\n');
    const dead = session(runtime, 's-222-0123456789abcdef', '222 9999\n');
    fs.mkdirSync(path.join(dead, 'config'), { mode: 0o700 });
    fs.writeFileSync(path.join(dead, 'config', 'credentials.json'), '{"oauth_token":"residue"}', { mode: 0o600 });
    const deadNoOwner = session(runtime, 's-333-aaaaaaaaaaaaaaaa'); // owner never written and the process is gone
    const reused = session(runtime, 's-555-fedcba9876543210', '555 1\n'); // pid 555 now runs with another start time
    const notices = [];
    const store = sweep(
      runtime,
      999,
      pid => ({ 111: '5000', 999: '9000', 555: '777', 444: 'unknown' })[pid] ?? null,
      line => notices.push(line),
    );
    for (const kept of [live, initializing, partial, unobservable, unobservableNoOwner, unrelated])
      assert.equal(fs.existsSync(kept), true, kept);
    for (const gone of [dead, deadNoOwner, reused]) assert.equal(fs.existsSync(gone), false, gone);
    assert.equal(store.stale.length, 3);
    assert.match(notices.join('\n'), /サーバー側のOAuth失効は未検証/);
    assert.ok(!notices.join('\n').includes('residue'));
    store.remove();
  });

  it("a sweep running between another session's mkdir and its owner write leaves that session intact", () => {
    const runtime = runtimeDirectory();
    const alive = pid => ({ 111: '5000', 222: '7000' })[pid] ?? null;
    let second = null;
    const hostA = scriptedHost(runtime, { pid: 111, alive });
    const hostWithRace = {
      ...hostA,
      writeFile: (file, data, options) => {
        // session A has created its directory but not its owner record; session B starts its residue sweep right now
        if (file.endsWith('owner.tmp') && !second) second = sweep(runtime, 222, alive);
        return hostA.writeFile(file, data, options);
      },
    };
    const first = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: hostWithRace });
    assert.ok(second, 'the competing sweep ran inside the window');
    assert.deepEqual(second.stale, []);
    assert.equal(fs.existsSync(path.join(first.directory, 'owner')), true, 'A completed its owner record');
    first.assertSafe();
    second.assertSafe();
    first.remove();
    second.remove();
  });

  it('survives concurrent first starts that race on creating the parent directory', () => {
    const runtime = runtimeDirectory();
    let second = null;
    const base = scriptedHost(runtime);
    const racing = {
      ...base,
      mkdir: (dir, options) => {
        // another process creates the parent in the window between our existence check and our mkdir
        if (dir.endsWith(CREDENTIAL_PARENT) && !second) {
          second = true;
          base.mkdir(dir, options);
        }
        return base.mkdir(dir, options);
      },
    };
    const store = createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: racing });
    store.assertSafe();
    assert.ok(second);
    store.remove();
    // an existing parent that is not owner-only is still refused
    fs.chmodSync(path.join(runtime, CREDENTIAL_PARENT), 0o755);
    assert.equal(
      codeOf(() => createCredentialStore({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) })),
      'CRED_PERMISSIONS',
    );
  });

  it('fails closed when it cannot observe its own process', () => {
    const runtime = runtimeDirectory();
    assert.equal(
      codeOf(() => sweep(runtime, 111, () => 'unknown')),
      'CRED_UNVERIFIABLE',
    );
  });

  it('classifies residue conservatively', () => {
    assert.equal(isResidue('1', '1 5\n', { status: 'dead' }), true);
    assert.equal(isResidue('1', null, { status: 'dead' }), true);
    assert.equal(isResidue('1', '1 5\n', { status: 'unknown' }), false);
    assert.equal(isResidue('1', null, { status: 'unknown' }), false);
    assert.equal(isResidue('1', null, { status: 'alive', start: '5' }), false);
    assert.equal(isResidue('1', '1 5', { status: 'alive', start: '5' }), false);
    assert.equal(isResidue('1', '1 5\n', { status: 'alive', start: '5' }), false);
    assert.equal(isResidue('1', '1 4\n', { status: 'alive', start: '5' }), true);
    assert.equal(isResidue('1', '9 5\n', { status: 'alive', start: '5' }), true);
  });

  it('doctor check reports OK / MISSING / UNKNOWN with a remedy and no persistent fallback', () => {
    const runtime = runtimeDirectory();
    assert.equal(checkCredentialStorage({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime) }).status, 'OK');
    const ext4 = checkCredentialStorage({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { fsType: 'ext4' }) });
    assert.equal(ext4.status, 'MISSING');
    assert.match(ext4.remedy, /tmpfs/);
    assert.equal(
      checkCredentialStorage({ env: { XDG_RUNTIME_DIR: runtime }, fs: scriptedHost(runtime, { swaps: SWAP_ON }) }).status,
      'MISSING',
    );
    assert.equal(checkCredentialStorage({ env: {} }).status, 'MISSING');
    assert.equal(
      checkCredentialStorage({
        env: { XDG_RUNTIME_DIR: runtime },
        fs: {
          ...scriptedHost(runtime),
          readFile: () => {
            throw new Error('x');
          },
        },
      }).status,
      'UNKNOWN',
    );
  });

  it('parses mountinfo with the longest matching mount point and octal escapes', () => {
    const text = [
      '1 0 0:1 / / rw - ext4 /dev/a rw',
      '2 1 0:2 / /run rw - tmpfs tmpfs rw',
      '3 2 0:3 / /run/user/1000 rw,noswap - tmpfs tmpfs rw',
      '4 1 0:4 / /mnt/a\\040b rw - ext4 /dev/b rw',
    ].join('\n');
    assert.equal(mountFor(text, '/run/user/1000/x').mountPoint, '/run/user/1000');
    assert.deepEqual(mountFor(text, '/run/user/1000/x').options.includes('noswap'), true);
    assert.equal(mountFor(text, '/run/other').mountPoint, '/run');
    assert.equal(mountFor(text, '/mnt/a b/c').fsType, 'ext4');
    assert.equal(mountFor(text, '/home').mountPoint, '/');
  });
});
