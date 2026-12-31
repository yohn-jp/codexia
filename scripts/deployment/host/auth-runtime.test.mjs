import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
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

// The real runtime fixture covers initialization, role/schema privileges, config contents and mode.
// Here record the host adapter's command boundary: admission, secret transport and the retained lock.
async function fixture(t, { initialized = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const execute = async (file, args, { env, input } = {}) => {
    calls.push({ file, args, env, input });
    switch (args[0]) {
      case 'inspect':
        return {
          code: 0,
          stdout: JSON.stringify({ applicationConverged: initialized, roleExists: initialized, schemaExists: false, schemaOwner: '' }),
        };
      case 'secret':
        if (args[1] === 'exists') return { code: 1, stdout: '' };
        if (args[1] === 'create') return { code: 0, stdout: '' };
        break;
      case 'import-auth':
        return { code: 0, stdout: 'AUTH_SECRETS_INITIALIZED' };
      case 'initialize-application':
      case 'verify':
      case 'verify-permissions':
      case 'converge':
      case '--initialize':
        return { code: 0, stdout: '' };
    }
    assert.fail(`Unexpected operation: ${args[0]}`);
  };
  const apply = (overrides = {}, request = {}) =>
    prepareAuthRuntime(
      { target, variables: { ...variables, ...overrides }, ...request },
      { execute, user: userFor(home), verifyDatabase: () => {} },
    );
  return { home, calls, apply };
}

test('operator supplied Auth secrets reach the credential helper through stdin only', async t => {
  const { apply, calls } = await fixture(t);
  const inputs = {
    'codexia-auth-database-url': 'postgresql://codexia_auth_runtime:Auth%40fixture%3Asecret-3981@codexia-db:5432/codexia',
    'codexia-auth-secret': 'auth-secret-value-'.repeat(2),
    'codexia-oauth-introspection-client-secret': 'oauth-client-secret-'.repeat(2),
  };
  await apply({ codexia_managed_bootstrap_secrets: false }, { inputs });
  const imported = calls.find(call => call.args[0] === 'import-auth');
  assert.deepEqual(JSON.parse(imported.input), { approved: true, values: inputs });
  assert.equal(path.basename(imported.file), 'codexia-bootstrap-secrets');
  assert.ok(calls.every(call => !Object.values(inputs).some(secret => call.args.some(arg => arg.includes(secret)))));
  assert.ok(!calls.some(call => call.args[0] === 'secret' && call.args[1] === 'create'));
});

test('a symlinked config path cannot reach database helpers', async t => {
  const { home, calls, apply } = await fixture(t);
  await symlink(home, path.join(home, '.config'));
  await assert.rejects(apply(), HostFailure);
  assert.deepEqual(calls, []);
});

test('retired enrollment and continuation without a resume binding stop before helper work', async t => {
  const { apply, calls } = await fixture(t);
  for (const settings of [
    { codexia_auth_registration_pending: true },
    { codexia_database_initialization_approved: false, codexia_auth_continuation_approved: true, codexia_owner_setup_install_intent: true },
  ]) {
    await assert.rejects(apply(settings), HostFailure);
    assert.deepEqual(calls, []);
  }
});

test('owner setup on an initialized database cannot mint an installation binding', async t => {
  const { apply, calls } = await fixture(t, { initialized: true });
  await assert.rejects(apply({ codexia_owner_setup_install_intent: true }), HostFailure);
  assert.deepEqual(
    calls.map(call => call.args[0]),
    ['inspect'],
  );
});

test('private Auth setup forwards the admitted image, managed secrets and lock to the helpers', async t => {
  const { apply, calls } = await fixture(t);
  await apply({ codexia_owner_setup_install_intent: true, codexia_connector_deferred: true }, { lockHolderPid: 9123 });
  assert.deepEqual(
    calls.map(call => call.args[0]),
    ['inspect', 'initialize-application', 'converge', '--initialize'],
  );
  assert.ok(calls[1].args.includes(image));
  assert.equal(calls[2].env.CODEXIA_AUTH_PASSWORD_SOURCE, 'podman');
  for (const { env } of calls.slice(1)) {
    assert.equal(env.CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR, '1');
    assert.equal(env.CODEXIA_HOST_LOCK_HOLDER_PID, '9123');
  }
});

test('the shared Drive sync client is stored as a Podman secret and staged without its value', async t => {
  const { home, calls, apply } = await fixture(t, { initialized: true });
  const drive = { codexia_drive_sync_google_client_id: 'fixture-client-id', codexia_drive_sync_google_client_secret: 'fixture-secret' };
  await apply(drive);
  const create = calls.find(call => call.args[1] === 'create');
  assert.equal(create.env.CODEXIA_SECRET_VALUE, 'fixture-secret');
  assert.ok(!create.args.includes('fixture-secret'));
  const dropIn = await readFile(path.join(home, '.config/containers/systemd/codexia-api.container.d/20-drive-sync-client.conf'), 'utf8');
  assert.match(dropIn, /CODEXIA_DRIVE_SYNC_GOOGLE_CLIENT_ID=fixture-client-id\n/u);
  assert.doesNotMatch(dropIn, /fixture-secret/u);
  await assert.rejects(apply({ codexia_drive_sync_google_client_id: 'fixture-client-id' }), HostFailure);
});
