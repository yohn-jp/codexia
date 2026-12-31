import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { prepareAuthRuntime } from './auth-runtime.mjs';
import { HostFailure } from './common.mjs';

const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const image = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
const variables = {
  codexia_auth_runtime_approved: true,
  codexia_auth_bootstrap_image: image,
  codexia_managed_bootstrap_secrets: true,
  codexia_database_initialization_approved: true,
  codexia_public_origin: 'https://codexia.example.invalid',
  codexia_oauth_introspection_client_id: 'codexia-resource-server',
  codexia_oauth_owner_subject: 'fixture-provider|stable-owner-subject',
  codexia_oauth_owner_client_ids: 'codexia-ios',
  codexia_owner_setup_expected_origin: 'https://codexia.example.invalid',
  codexia_owner_setup_expected_ios_client_id: 'codexia-ios',
  codexia_api_audience: 'https://codexia.example.invalid/api',
};
const userFor = home => ({ username: 'codexia', uid: process.getuid(), gid: process.getgid(), homedir: home });

test('Auth initialization uses the existing DB helper, stages only nonsecret settings and preserves role-separated helper input', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-runtime-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, input: options.input, env: options.env });
    if (args[0] === 'inspect')
      return { code: 0, stdout: JSON.stringify({ applicationConverged: false, roleExists: false, schemaExists: false, schemaOwner: '' }) };
    if (args[0] === 'initialize-application') return { code: 0, stdout: 'INITIALIZED_FRESH_SCHEMA' };
    if (args[0] === 'converge') return { code: 0, stdout: 'AUTH_RUNTIME_ROLE_AND_SCHEMA_VERIFIED' };
    assert.fail(`Unexpected Auth helper operation: ${args[0]}`);
  };
  const result = await prepareAuthRuntime(
    { target, variables, lockHolderPid: 9123 },
    {
      execute,
      user: userFor(home),
      verifyDatabase: () => {},
    },
  );
  assert.deepEqual(result, { verified: true, initializedApplication: true, ownerSetup: false, runtimeSettings: 'staged' });
  assert.deepEqual(
    calls.map(call => call.args[0]),
    ['inspect', 'initialize-application', 'converge'],
  );
  assert.equal(calls[1].args.at(-1), image);
  assert.equal(calls[2].env.CODEXIA_AUTH_PASSWORD_SOURCE, 'podman');
  assert.equal(calls[2].env.CODEXIA_HOST_LOCK_HOLDER_PID, '9123');
  const settingsPath = path.join(home, '.config/codexia-auth/runtime.env');
  assert.equal(
    await readFile(settingsPath, 'utf8'),
    [
      'CODEXIA_PUBLIC_ORIGIN=https://codexia.example.invalid',
      'CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=codexia-resource-server',
      'CODEXIA_OAUTH_OWNER_SUBJECT=fixture-provider|stable-owner-subject',
      'CODEXIA_OAUTH_OWNER_CLIENT_IDS=codexia-ios',
      'CODEXIA_API_AUDIENCE=https://codexia.example.invalid/api',
      '',
    ].join('\n'),
  );
  const settingsInfo = await lstat(settingsPath);
  assert.equal(settingsInfo.uid, process.getuid());
  assert.equal(settingsInfo.mode & 0o777, 0o600);
});

test('operator supplied Auth secrets use the existing credential helper over stdin', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-explicit-secrets-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const inputs = {
    'codexia-auth-database-url': 'postgresql://codexia_auth_runtime:Auth%40fixture%3Asecret-3981@codexia-db:5432/codexia',
    'codexia-auth-secret': 'auth-secret-value-'.repeat(2),
    'codexia-oauth-introspection-client-secret': 'oauth-client-secret-'.repeat(2),
  };
  const calls = [];
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, input: options.input, env: options.env });
    if (args[0] === 'inspect')
      return { code: 0, stdout: JSON.stringify({ applicationConverged: false, roleExists: false, schemaExists: false, schemaOwner: '' }) };
    if (args[0] === 'initialize-application') return { code: 0, stdout: 'INITIALIZED_FRESH_SCHEMA' };
    if (args[0] === 'converge') return { code: 0, stdout: 'AUTH_RUNTIME_ROLE_AND_SCHEMA_VERIFIED' };
    if (args[0] === 'secret' && args[1] === 'exists') return { code: 1, stdout: '' };
    if (args[0] === 'import-auth') return { code: 0, stdout: 'AUTH_SECRETS_INITIALIZED' };
    assert.fail(`Unexpected Auth helper operation: ${args.join(' ')}`);
  };
  await prepareAuthRuntime(
    { target, variables: { ...variables, codexia_managed_bootstrap_secrets: false }, inputs },
    {
      execute,
      user: userFor(home),
      verifyDatabase: () => {},
    },
  );
  const importCall = calls.find(call => call.args[0] === 'import-auth');
  assert.ok(importCall);
  assert.equal(path.basename(importCall.file), 'codexia-bootstrap-secrets');
  assert.deepEqual(JSON.parse(importCall.input), { approved: true, values: inputs });
  assert.equal(importCall.args.includes(inputs['codexia-auth-secret']), false);
  assert.equal(
    calls.some(call => call.file === 'podman' && call.args[1] === 'create'),
    false,
  );
});

test('Auth preparation refuses a symlinked protected directory before invoking database helpers', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-runtime-link-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-runtime-target-'));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await symlink(elsewhere, path.join(home, '.config'));
  let invoked = false;
  await assert.rejects(
    prepareAuthRuntime(
      { target, variables },
      {
        user: userFor(home),
        execute: async () => {
          invoked = true;
          return { code: 0, stdout: '' };
        },
        verifyDatabase: () => {},
      },
    ),
    HostFailure,
  );
  assert.equal(invoked, false);
});

test('Auth initialization rejects retired enrollment inputs before invoking database helpers', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-retired-input-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let invoked = false;
  await assert.rejects(
    prepareAuthRuntime(
      { target, variables: { ...variables, codexia_auth_registration_pending: true } },
      {
        user: userFor(home),
        execute: async () => {
          invoked = true;
          return { code: 0, stdout: '' };
        },
        verifyDatabase: () => {},
      },
    ),
    HostFailure,
  );
  assert.equal(invoked, false);
});

test('owner setup on an initialized database requires its existing installation binding', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-owner-binding-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    prepareAuthRuntime(
      {
        target,
        variables: { ...variables, codexia_owner_setup_install_intent: true },
      },
      {
        user: userFor(home),
        execute: async (_file, args) =>
          args[0] === 'inspect'
            ? {
                code: 0,
                stdout: JSON.stringify({
                  applicationConverged: true,
                  roleExists: true,
                  schemaExists: false,
                  schemaOwner: 'codexia_auth_runtime',
                }),
              }
            : { code: 0, stdout: '' },
        verifyDatabase: () => {},
      },
    ),
    HostFailure,
  );
});

test('Auth continuation cannot proceed without the admitted resume binding', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-resume-binding-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let invoked = false;
  await assert.rejects(
    prepareAuthRuntime(
      {
        target,
        variables: {
          ...variables,
          codexia_database_initialization_approved: false,
          codexia_auth_continuation_approved: true,
          codexia_owner_setup_install_intent: true,
        },
      },
      {
        user: userFor(home),
        execute: async () => {
          invoked = true;
          return { code: 0, stdout: '' };
        },
        verifyDatabase: () => {},
      },
    ),
    HostFailure,
  );
  assert.equal(invoked, false);
});

test('private Auth-before-connector mode requires managed secrets, owner setup and the held host lock', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-private-stage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  await prepareAuthRuntime(
    {
      target,
      lockHolderPid: 9123,
      variables: {
        ...variables,
        codexia_owner_setup_install_intent: true,
        codexia_connector_deferred: true,
      },
    },
    {
      execute: async (_file, args, options = {}) => {
        calls.push({ operation: args[0], privateStage: options.env?.CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR });
        if (args[0] === 'inspect')
          return {
            code: 0,
            stdout: JSON.stringify({ applicationConverged: false, roleExists: false, schemaExists: false, schemaOwner: '' }),
          };
        return {
          code: 0,
          stdout: args[0] === 'initialize-application' ? 'INITIALIZED_FRESH_SCHEMA' : 'AUTH_RUNTIME_ROLE_AND_SCHEMA_VERIFIED',
        };
      },
      user: userFor(home),
      verifyDatabase: () => {},
    },
  );
  assert.deepEqual(
    calls.map(call => call.operation),
    ['inspect', 'initialize-application', 'converge', '--initialize'],
  );
  assert.deepEqual(
    calls.slice(1).map(call => call.privateStage),
    ['1', '1', '1'],
  );
});

test('the shared Drive sync client is stored as a Podman secret and staged without its value', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-drive-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, env: options.env });
    if (args[0] === 'inspect')
      return { code: 0, stdout: JSON.stringify({ applicationConverged: true, roleExists: false, schemaExists: false, schemaOwner: '' }) };
    if (args[0] === 'converge') return { code: 0, stdout: '' };
    if (args[1] === 'exists') return { code: 1, stdout: '' };
    if (args[1] === 'create') return { code: 0, stdout: '' };
    assert.fail(`Unexpected operation: ${args.join(' ')}`);
  };
  const drive = { codexia_drive_sync_google_client_id: 'fixture-client-id', codexia_drive_sync_google_client_secret: 'fixture-secret' };
  await prepareAuthRuntime(
    { target, variables: { ...variables, ...drive }, lockHolderPid: 9123 },
    { execute, user: userFor(home), verifyDatabase: () => {} },
  );
  const create = calls.find(call => call.args[1] === 'create');
  assert.equal(create.env.CODEXIA_SECRET_VALUE, 'fixture-secret');
  assert.ok(!create.args.includes('fixture-secret'));
  const dropIn = await readFile(path.join(home, '.config/containers/systemd/codexia-api.container.d/20-drive-sync-client.conf'), 'utf8');
  assert.match(dropIn, /CODEXIA_DRIVE_SYNC_GOOGLE_CLIENT_ID=fixture-client-id\n/u);
  assert.doesNotMatch(dropIn, /fixture-secret/u);
  await assert.rejects(
    prepareAuthRuntime(
      { target, variables: { ...variables, codexia_drive_sync_google_client_id: 'fixture-client-id' }, lockHolderPid: 9123 },
      { execute, user: userFor(home), verifyDatabase: () => {} },
    ),
    HostFailure,
  );
});
