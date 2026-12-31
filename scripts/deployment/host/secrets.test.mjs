import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { run } from './common.mjs';
import { convergeBaseSecrets, convergeManagedSecrets } from './secrets.mjs';

const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const pwd = { username: 'codexia', uid: process.getuid(), gid: process.getgid(), homedir: os.homedir() };
const admin = 'a'.repeat(64);
const app = 'b'.repeat(64);

test('host commands with protected stdin complete the write before the child exits', async () => {
  const result = await run(
    process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify({cwd:process.cwd(), input:require("node:fs").readFileSync(0, "utf8")}))'],
    {
      input: `${admin}\n`,
    },
  );
  assert.deepEqual(JSON.parse(result.stdout), { cwd: process.env.HOME, input: `${admin}\n` });
});

test('base secret import uses the existing credential helper with approved values on stdin', async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'codexia-base-secrets-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const user = { ...pwd, homedir: home };
  const calls = [];
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, input: options.input, env: options.env });
    return { code: 0, stdout: calls.length === 1 ? 'BASE_SECRETS_INITIALIZED' : 'BASE_SECRETS_VERIFIED' };
  };
  const inputs = { 'codexia-postgres-admin-password': admin, 'codexia-postgres-app-password': `${app}\n` };
  assert.deepEqual(await convergeBaseSecrets({ target, inputs, approved: true }, { execute, user }), { changed: true, verified: 2 });
  assert.equal(calls.length, 1);
  assert.equal(path.basename(calls[0].file), 'codexia-bootstrap-secrets');
  assert.deepEqual(calls[0].args, ['import-base']);
  assert.deepEqual(JSON.parse(calls[0].input), { approved: true, values: inputs });
  assert.equal(calls[0].args.includes(admin), false, 'credential values never enter argv');
  assert.equal(calls[0].env.CODEXIA_TARGET_REPOSITORY, target.repository);
  assert.equal(readFileSync(calls[0].file, 'utf8').startsWith('#!/usr/bin/env python3'), true);
  assert.deepEqual(await convergeBaseSecrets({ target, inputs, approved: true }, { execute, user }), { changed: false, verified: 2 });
});

test('base secret import requires explicit approval and valid independent credentials', async () => {
  let invoked = false;
  const execute = async () => {
    invoked = true;
    return { code: 0, stdout: '' };
  };
  const inputs = { 'codexia-postgres-admin-password': admin, 'codexia-postgres-app-password': app };
  await assert.rejects(convergeBaseSecrets({ target, inputs, approved: false }, { execute, user: pwd }), /explicit approval/u);
  await assert.rejects(
    convergeBaseSecrets(
      { target, inputs: { ...inputs, 'codexia-postgres-app-password': 'invalid' }, approved: true },
      { execute, user: pwd },
    ),
    /database credential is invalid/u,
  );
  assert.equal(invoked, false);
});

test('managed bootstrap reuses the existing helper and keeps the admitted host lock binding', async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'codexia-managed-secrets-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const user = { ...pwd, homedir: home };
  const observed = [];
  const execute = async (file, args, options) => {
    observed.push({ file, args, env: options.env });
    return { code: 0, stdout: 'INITIALIZED' };
  };
  const result = await convergeManagedSecrets(
    {
      target,
      hostId: '1'.repeat(64),
      secretHashes: { 'codexia-postgres-admin-password': '2'.repeat(64) },
      installing: true,
      lockHolderPid: 4321,
    },
    { execute, user },
  );
  assert.equal(result.changed, true);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].args[1], 'install');
  assert.equal(observed[0].args[0].includes('1'.repeat(64)), true);
  assert.equal(observed[0].env.CODEXIA_HOST_LOCK_HOLDER_PID, '4321');
  assert.equal(observed[0].env.CODEXIA_TARGET_REPOSITORY, target.repository);
  assert.equal(readFileSync(path.join(home, '.local/bin/codexia-bootstrap-secrets'), 'utf8').startsWith('#!/usr/bin/env python3'), true);
});
