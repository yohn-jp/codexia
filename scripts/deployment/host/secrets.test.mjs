import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('base Podman secret convergence creates only missing secrets from stdin and is idempotent', async () => {
  const values = new Map();
  const calls = [];
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, input: options.input });
    if (args[0] === 'volume' || args[0] === 'container') return { code: 1, stdout: '' };
    if (args[0] === 'secret' && args[1] === 'exists') return { code: values.has(args[2]) ? 0 : 1, stdout: '' };
    if (args[0] === 'secret' && args[1] === 'inspect')
      return { code: 0, stdout: JSON.stringify([{ Spec: { Name: args.at(-1) }, SecretData: values.get(args.at(-1)) }]) };
    if (args[0] === 'secret' && args[1] === 'create') {
      assert.equal(args[3], '-');
      assert.equal(values.has(args[2]), false);
      values.set(args[2], options.input);
      return { code: 0, stdout: '' };
    }
    assert.fail(`Unexpected command ${file} ${args.join(' ')}`);
  };
  const inputs = { 'codexia-postgres-admin-password': admin, 'codexia-postgres-app-password': `${app}\n` };
  assert.deepEqual(await convergeBaseSecrets({ target, inputs, approved: true }, { execute, user: pwd }), { changed: true, verified: 2 });
  assert.equal(calls.some(call => call.args.includes(admin) || call.args.includes(app)), false, 'credential values never enter argv');
  assert.equal(calls.filter(call => call.args[1] === 'create').length, 2);
  calls.length = 0;
  assert.deepEqual(await convergeBaseSecrets({ target, inputs, approved: true }, { execute, user: pwd }), { changed: false, verified: 2 });
  assert.equal(calls.filter(call => call.args[1] === 'create').length, 0);
});

test('base secret adoption rejects a missing identity beside existing data and refuses implicit rotation', async () => {
  let volumePresent = true;
  const values = new Map([['codexia-postgres-admin-password', admin]]);
  const execute = async (_file, args, options = {}) => {
    if (args[0] === 'volume' && args[1] === 'exists') return { code: volumePresent ? 0 : 1, stdout: '' };
    if (args[0] === 'container') return { code: 1, stdout: '' };
    if (args[0] === 'secret' && args[1] === 'exists') return { code: values.has(args[2]) ? 0 : 1, stdout: '' };
    if (args[0] === 'secret' && args[1] === 'inspect')
      return { code: 0, stdout: JSON.stringify([{ Spec: { Name: args.at(-1) }, SecretData: values.get(args.at(-1)) }]) };
    if (args[0] === 'secret' && args[1] === 'create') {
      values.set(args[2], options.input);
      return { code: 0, stdout: '' };
    }
    assert.fail(`Unexpected command ${args.join(' ')}`);
  };
  const inputs = { 'codexia-postgres-admin-password': admin, 'codexia-postgres-app-password': app };
  await assert.rejects(convergeBaseSecrets({ target, inputs, approved: true }, { execute, user: pwd }), /independent recovery/u);
  assert.equal(values.has('codexia-postgres-app-password'), false);
  volumePresent = false;
  await assert.rejects(
    convergeBaseSecrets({ target, inputs: { ...inputs, 'codexia-postgres-admin-password': 'c'.repeat(64) }, approved: true }, { execute, user: pwd }),
    /implicit rotation is forbidden/u,
  );
  assert.equal(values.has('codexia-postgres-app-password'), false, 'all existing identities are checked before any create');
});

test('rootless Podman probes and creates are serialized against the shared storage lock', async () => {
  const values = new Map();
  let active = 0;
  let maximum = 0;
  const execute = async (_file, args, options = {}) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 1));
    try {
      if (args[0] === 'volume' || args[0] === 'container') return { code: 1, stdout: '' };
      if (args[0] === 'secret' && args[1] === 'exists')
        return { code: values.has(args[2]) ? 0 : 1, stdout: '' };
      if (args[0] === 'secret' && args[1] === 'inspect')
        return { code: 0, stdout: JSON.stringify([{ Spec: { Name: args.at(-1) }, SecretData: values.get(args.at(-1)) }]) };
      if (args[0] === 'secret' && args[1] === 'create') {
        values.set(args[2], options.input);
        return { code: 0, stdout: '' };
      }
      assert.fail(`Unexpected command ${args.join(' ')}`);
    } finally {
      active -= 1;
    }
  };
  await convergeBaseSecrets({
    target,
    inputs: { 'codexia-postgres-admin-password': admin, 'codexia-postgres-app-password': app },
    approved: true,
  }, { execute, user: pwd });
  assert.equal(maximum, 1);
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
  const result = await convergeManagedSecrets({
    target,
    hostId: '1'.repeat(64),
    secretHashes: { 'codexia-postgres-admin-password': '2'.repeat(64) },
    installing: true,
    lockHolderPid: 4321,
  }, { execute, user });
  assert.equal(result.changed, true);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].args[1], 'install');
  assert.equal(observed[0].args[0].includes('1'.repeat(64)), true);
  assert.equal(observed[0].env.CODEXIA_HOST_LOCK_HOLDER_PID, '4321');
  assert.equal(observed[0].env.CODEXIA_TARGET_REPOSITORY, target.repository);
  assert.equal(readFileSync(path.join(home, '.local/bin/codexia-bootstrap-secrets'), 'utf8').startsWith('#!/usr/bin/env python3'), true);
});
