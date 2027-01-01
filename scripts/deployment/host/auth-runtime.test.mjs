import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
async function fixture(t, { initialized = false, managed = true } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-auth-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const store = new Map();
  const authName = 'codexia-auth-database-url';
  const state = path.join(home, '.local/state/codexia-deploy');
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(path.join(state, 'host.lock'), '', { mode: 0o600 });
  const put = (name, value) => store.set(name, { ID: `fixture-${name}`, Spec: { Name: name }, SecretData: value });
  if (managed) {
    put(authName, `postgresql://codexia_auth_runtime:${'a'.repeat(64)}@codexia-db:5432/codexia`);
    const hash = createHash('sha256')
      .update(JSON.stringify(store.get(authName).ID))
      .digest('hex');
    await writeFile(path.join(state, 'bootstrap-secret-ids.json'), JSON.stringify({ [authName]: hash }), { mode: 0o600 });
  }
  const execute = async (file, args, { env, input } = {}) => {
    calls.push({ file, args, env, input });
    if (file === 'python3') return { code: 0, stdout: '' };
    if (file === 'podman') {
      if (args[1] === 'ls') return { code: 0, stdout: [...store].map(([name, record]) => `${name} ${record.ID}`).join('\n') };
      if (args[1] === 'exists') return { code: Number(!store.has(args[2])), stdout: '' };
      if (args[1] === 'inspect') return { code: 0, stdout: JSON.stringify([store.get(args.at(-1))]) };
      if (args[1] === 'create') {
        assert.equal(args[2], '--env');
        put(args[3], env[args[4]]);
        return { code: 0, stdout: '' };
      }
    }
    switch (args[0]) {
      case 'inspect':
        return {
          code: 0,
          stdout: JSON.stringify({ applicationConverged: initialized, roleExists: initialized, schemaExists: false, schemaOwner: '' }),
        };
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

test('operator supplied Auth secrets reach Podman only through the child environment and DB password through stdin', async t => {
  const { apply, calls } = await fixture(t, { managed: false });
  const inputs = {
    'codexia-auth-database-url': 'postgresql://codexia_auth_runtime:Auth%40fixture%3Asecret-3981@codexia-db:5432/codexia',
    'codexia-auth-secret': 'auth-secret-value-'.repeat(2),
    'codexia-oauth-introspection-client-secret': 'oauth-client-secret-'.repeat(2),
  };
  await apply({ codexia_managed_bootstrap_secrets: false }, { inputs });
  const created = calls.filter(call => call.args[0] === 'secret' && call.args[1] === 'create');
  assert.deepEqual(Object.fromEntries(created.map(call => [call.args[3], call.env.CODEXIA_SECRET_VALUE])), inputs);
  assert.ok(calls.every(call => !Object.values(inputs).some(secret => call.args.some(arg => arg.includes(secret)))));
  assert.equal(Buffer.from(calls.find(call => call.args[0] === 'converge').input.trim(), 'base64').toString(), 'Auth@fixture:secret-3981');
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

test('private Auth setup initializes the application before Better Auth convergence under the admitted image and lock', async t => {
  const { apply, calls } = await fixture(t);
  await apply({ codexia_owner_setup_install_intent: true, codexia_connector_deferred: true }, { lockHolderPid: 9123 });
  const helpers = calls.filter(call => call.file !== 'podman' && call.file !== 'python3');
  assert.deepEqual(
    helpers.map(call => call.args[0]),
    ['inspect', 'initialize-application', 'converge', '--initialize'],
  );
  assert.ok(helpers[1].args.includes(image));
  assert.equal(path.basename(helpers[1].file), 'codexia-auth-runtime-bootstrap');
  assert.equal(helpers[2].file, helpers[1].file);
  assert.equal(Buffer.from(helpers[2].input.trim(), 'base64').toString(), 'a'.repeat(64));
  assert.ok(calls.some(call => call.file === 'python3' && call.args.at(-1) === '9123'));
  for (const { env } of helpers.slice(1)) {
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
