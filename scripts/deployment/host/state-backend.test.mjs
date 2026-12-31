import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HostFailure } from './common.mjs';
import { convergeStateBackend } from './state-backend.mjs';

const admin = 'a'.repeat(64);
const app = 'b'.repeat(64);
const state = 'c'.repeat(64);
const identity = { uid: process.getuid(), gid: process.getgid() };

async function serviceHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-state-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, '.config'), { mode: 0o700 });
  return home;
}

const request = home => ({ home, ...identity, socket: path.join(home, 'socket'), adminPassword: admin, appPassword: app });

test('the State backend reuses the credential helper and SQL, keeps credentials out of argv and separates the roles', async t => {
  const home = await serviceHome(t);
  const directory = path.join(home, '.config/codexia-opentofu');
  const calls = [];
  let provisioned = false;
  const userRun = async (executable, args, options) => {
    calls.push({ executable, args, ...options });
    if (args[1]?.endsWith('state-backend-files.py')) {
      if (args[2] === 'ensure') {
        await writeFile(path.join(directory, 'state.passphrase'), `${'p'.repeat(64)}\n`, { mode: 0o600 });
        await writeFile(path.join(directory, 'state.pgpass'), `*:*:tofu_state:codexia_state:${state}\n`, { mode: 0o600 });
        return { code: 0, stdout: 'CREATED state.passphrase state.pgpass' };
      }
      return { code: 0, stdout: args[2] === 'password' ? state : '' };
    }
    if (options.input?.includes('PG_STATE_PASSWORD')) {
      assert.equal(options.env.PG_STATE_PASSWORD, state);
      const stdout = provisioned ? 'STATE_BACKEND_UNCHANGED' : 'STATE_BACKEND_CHANGED';
      provisioned = true;
      return { code: 0, stdout };
    }
    if (args.at(-1).includes('has_database_privilege')) return { code: 0, stdout: 'codexia_state:false' };
    if (args.at(-1) === 'SELECT 1') return { code: 2, stdout: '', stderr: 'FATAL: permission denied for database "tofu_state"' };
    return { code: 0, stdout: provisioned ? 'true|true' : 'false|false' };
  };
  assert.deepEqual(await convergeStateBackend(request(home), { userRun }), { changed: true });
  assert.deepEqual(await convergeStateBackend(request(home), { userRun }), { changed: false });
  assert.equal(calls.filter(call => call.args[2] === 'ensure').length, 1, 'existing credentials are verified, never regenerated');
  assert.equal(calls.filter(call => call.args[2] === 'verify').length, 1);
  assert.equal(
    calls.some(call => call.args.some(value => [admin, app, state].includes(value))),
    false,
  );
});

test('missing credentials beside an existing State database stop before a new key is generated', async t => {
  const home = await serviceHome(t);
  const calls = [];
  const userRun = async executable => {
    calls.push(executable);
    return { code: 0, stdout: 'true|true' };
  };
  await assert.rejects(convergeStateBackend(request(home), { userRun }), HostFailure);
  assert.deepEqual(calls, ['/usr/bin/psql']);
});

test('a symlinked State directory is rejected before database or helper work', async t => {
  const home = await serviceHome(t);
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'codexia-state-target-'));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await symlink(elsewhere, path.join(home, '.config/codexia-opentofu'));
  const userRun = async () => assert.fail('no command may run');
  await assert.rejects(convergeStateBackend(request(home), { userRun }), HostFailure);
  assert.deepEqual(await readdir(elsewhere), []);
});
