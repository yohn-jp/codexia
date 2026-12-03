import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { withHostLock, hostLockFile } from './lock.mjs';

const ansible = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/ansible');
const verifier = path.join(ansible, 'host-lock-held.py');
const wrapper = path.join(ansible, 'with-host-lock.sh');
const state = () => fs.mkdtempSync(path.join(os.tmpdir(), 'held-'));
const run = (file, args, options = {}) => new Promise(resolve => {
  const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe', ...(options.stdio ?? [])], env: { PATH: process.env.PATH, ...options.env } });
  let err = ''; child.stderr.on('data', part => { err += part; });
  child.on('close', code => resolve({ code, err }));
});

test('a nested flock on the engine-held lock can never succeed (the reason a holder must be verified)', async () => {
  const dir = state();
  try {
    await withHostLock(dir, async () => {
      assert.notEqual((await run('flock', ['--exclusive', '--nonblock', hostLockFile(dir), 'true'])).code, 0);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the verifier accepts only the real engine holder that is an ancestor, on exactly the host lock', async () => {
  const dir = state();
  try {
    const lock = hostLockFile(dir);
    // not held at all
    assert.equal((await run('python3', ['-I', verifier, lock, String(process.pid)])).code, 1);
    await withHostLock(dir, async () => {
      assert.equal((await run('python3', ['-I', verifier, lock, String(process.pid)])).code, 0, 'the engine holds the lock and is the parent');
      // a pid that is not an ancestor (init) is refused even though the lock is held
      assert.equal((await run('python3', ['-I', verifier, lock, '1'])).code, 1);
      // another file is not the held lock
      const other = path.join(dir, 'other.lock'); fs.writeFileSync(other, '', { mode: 0o600 });
      assert.equal((await run('python3', ['-I', verifier, other, String(process.pid)])).code, 1);
      // an unsafe mode is refused
      fs.chmodSync(lock, 0o644);
      assert.equal((await run('python3', ['-I', verifier, lock, String(process.pid)])).code, 1);
      fs.chmodSync(lock, 0o600);
    });
    assert.equal((await run('python3', ['-I', verifier, lock, String(process.pid)])).code, 1, 'released');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('with-host-lock.sh runs under the engine lock without a second lock, and takes the lock itself otherwise', async () => {
  const dir = state();
  try {
    const lock = hostLockFile(dir);
    // standalone: takes the lock, so a concurrent holder blocks it
    assert.equal((await run(wrapper, [lock, 'true'])).code, 0);
    await withHostLock(dir, async () => {
      assert.notEqual((await run(wrapper, [lock, 'true'])).code, 0, 'without a declaration it behaves exactly as before and cannot nest');
      assert.equal((await run(wrapper, [lock, 'true'], { env: { CODEXIA_HOST_LOCK_HOLDER_PID: String(process.pid) } })).code, 0, 'the declared engine holder is verified');
      const wrong = await run(wrapper, [lock, 'true'], { env: { CODEXIA_HOST_LOCK_HOLDER_PID: '1' } });
      assert.equal(wrong.code, 75);
    });
    // declared holder but nothing holds the lock: the command never runs
    const marker = path.join(dir, 'ran');
    const unheld = await run(wrapper, [lock, 'touch', marker], { env: { CODEXIA_HOST_LOCK_HOLDER_PID: String(process.pid) } });
    assert.equal(unheld.code, 75);
    assert.ok(!fs.existsSync(marker));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the Python host-lock sites verify the declared engine holder instead of deadlocking on it', async () => {
  const dir = state();
  try {
    const lock = hostLockFile(dir);
    const probe = `
import fcntl, os, subprocess, sys
fd = os.open(${JSON.stringify(lock)}, os.O_RDWR | os.O_NOFOLLOW)
holder = os.environ.get("CODEXIA_HOST_LOCK_HOLDER_PID", "")
if holder:
    ok = subprocess.run([sys.executable, os.environ["CODEXIA_HOST_LOCK_VERIFIER"], ${JSON.stringify(lock)}, holder]).returncode == 0
    sys.exit(0 if ok else 1)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
`;
    await withHostLock(dir, async () => {
      const env = { CODEXIA_HOST_LOCK_HOLDER_PID: String(process.pid), CODEXIA_HOST_LOCK_VERIFIER: verifier };
      assert.equal((await run('python3', ['-c', probe], { env })).code, 0);
      assert.notEqual((await run('python3', ['-c', probe])).code, 0, 'the old nested flock is the self-conflict');
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const ansiblePlaybook = ['/tmp/av/bin/ansible-playbook', 'ansible-playbook'].find(file => spawnSync(file, ['--version'], { stdio: 'ignore' }).status === 0);

test('a real ansible-playbook task started by the engine under its lock passes through with-host-lock.sh with the declared holder', { skip: !ansiblePlaybook }, async () => {
  const dir = state();
  try {
    const lock = hostLockFile(dir);
    const playbook = path.join(dir, 'play.yml');
    fs.writeFileSync(playbook, `- hosts: all\n  gather_facts: false\n  tasks:\n    - ansible.builtin.command:\n        argv: ["${wrapper}", "${lock}", /usr/bin/touch, "${dir}/ran"]\n      environment:\n        CODEXIA_HOST_LOCK_HOLDER_PID: "{{ codexia_host_lock_holder_pid | default('') }}"\n`);
    const inventory = path.join(dir, 'inv'); fs.writeFileSync(inventory, 'localhost ansible_connection=local\n');
    const vars = path.join(dir, 'vars.json');
    await withHostLock(dir, async held => {
      fs.writeFileSync(vars, JSON.stringify({ codexia_host_lock_holder_pid: process.pid }));
      const child = spawn(ansiblePlaybook, ['-i', inventory, playbook, '--extra-vars', `@${vars}`], { stdio: held.stdio, env: { PATH: process.env.PATH, HOME: dir, ANSIBLE_LOCAL_TEMP: path.join(dir, 't'), ANSIBLE_HOME: path.join(dir, 'h') } });
      child.stdout.resume(); child.stderr.resume();
      const code = await new Promise(resolve => child.on('close', resolve));
      assert.equal(code, 0);
    });
    assert.ok(fs.existsSync(path.join(dir, 'ran')), 'the nested task ran under the engine lock');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
