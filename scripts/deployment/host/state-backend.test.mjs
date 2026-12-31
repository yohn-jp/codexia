import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { convergeStateBackend } from './state-backend.mjs';

const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const pwd = { username: 'codexia', uid: process.getuid(), gid: process.getgid(), homedir: os.homedir() };
const admin = 'a'.repeat(64);
const app = 'b'.repeat(64);
const state = 'c'.repeat(64);
const dbFalse = "SELECT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname='codexia_state'))::text || '|' || (EXISTS (SELECT 1 FROM pg_database WHERE datname='tofu_state'))::text";
const userHome = home => ({ ...pwd, homedir: home });

test('State operation reuses the protected helper and SQL, then verifies mutually separated DB roles', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-state-backend-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  let created = false;
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, input: options.input, env: options.env });
    if (file === 'podman' && args[0] === 'secret' && args[1] === 'inspect') {
      const name = args.at(-1);
      const value = name === 'codexia-postgres-admin-password' ? admin : app;
      return { code: 0, stdout: JSON.stringify([{ Spec: { Name: name }, SecretData: value }]) };
    }
    if (file === 'psql' && args.at(-1) === dbFalse) return { code: 0, stdout: 'false|false' };
    if (file === 'psql' && options.input?.includes('PG_STATE_PASSWORD')) {
      assert.equal(options.env.PGPASSWORD, admin);
      assert.equal(options.env.PG_STATE_PASSWORD, state);
      assert.match(options.input, /CREATE ROLE codexia_state/u);
      return { code: 0, stdout: 'STATE_BACKEND_CHANGED' };
    }
    if (file === 'psql' && args.at(-1)?.includes('has_database_privilege')) return { code: 0, stdout: 'codexia_state:false' };
    if (file === 'psql' && args.at(-1) === 'SELECT 1')
      return { code: 2, stdout: '', stderr: 'FATAL: permission denied for database "tofu_state"' };
    if (args[0] === 'ensure') {
      created = true;
      const directory = args[1];
      await writeFile(path.join(directory, 'state.passphrase'), `${'p'.repeat(64)}\n`, { mode: 0o600 });
      await writeFile(path.join(directory, 'state.pgpass'), `*:*:tofu_state:codexia_state:${state}\n`, { mode: 0o600 });
      return { code: 0, stdout: 'CREATED state.passphrase state.pgpass' };
    }
    if (args[0] === 'verify') return { code: 0, stdout: '' };
    if (args[0] === 'password') return { code: 0, stdout: state };
    assert.fail(`Unexpected command ${file} ${args.join(' ')}`);
  };
  const verifyDatabase = () => {};
  assert.deepEqual(await convergeStateBackend({ target, lockHolderPid: 500 }, { execute, user: userHome(home), verifyDatabase }), {
    changed: true,
    verified: true,
  });
  assert.equal(created, true);
  assert.equal(calls.some(call => call.args.includes(admin) || call.args.includes(app) || call.args.includes(state)), false);
  assert.equal(calls.at(-1).env.PGPASSWORD, app);
  assert.equal(calls.some(call => call.env.CODEXIA_HOST_LOCK_HOLDER_PID === '500'), true);
  assert.match(await readFile(path.join(home, '.local/bin/codexia-state-credentials'), 'utf8'), /def ensure\(/u);
});

test('State operation refuses missing credentials beside an existing database without generating a new key', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-state-existing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const execute = async (file, args) => {
    calls.push({ file, args });
    if (file === 'podman') return { code: 0, stdout: JSON.stringify([{ Spec: { Name: args.at(-1) }, SecretData: admin }]) };
    if (file === 'psql') return { code: 0, stdout: 'true|true' };
    assert.fail('State credential creation must stop before invoking its helper');
  };
  await assert.rejects(
    convergeStateBackend({ target }, { execute, user: userHome(home), verifyDatabase: () => {} }),
    /independent recovery/u,
  );
  assert.equal(calls.some(call => call.args[0] === 'ensure'), false);
  assert.equal(calls.some(call => call.args[0] === 'password'), false);
});

test('State operation rejects symlinked credential directories before database or helper work', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-state-link-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'codexia-state-target-'));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await mkdir(path.join(home, '.local'), { mode: 0o700 });
  await writeFile(path.join(home, '.local/sentinel'), 'untouched');
  await mkdir(path.join(home, '.config'), { mode: 0o700 });
  await symlink(elsewhere, path.join(home, '.config/codexia-opentofu'));
  let invoked = false;
  await assert.rejects(convergeStateBackend({ target }, {
    user: userHome(home),
    execute: async () => { invoked = true; return { code: 0, stdout: '' }; },
    verifyDatabase: () => {},
  }), /unsafe owner, type or mode/u);
  assert.equal(invoked, false);
});
