import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertAuthSettings, deployBackend, transactionOutcome } from './deploy.mjs';

const target = { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 };
const image = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
const identity = {
  format: 'codexia-backend-identity/v1',
  version: '0.1.0',
  sourceSha: 'b'.repeat(40),
  profile: 'full',
  platform: 'linux/amd64',
  migrationFingerprint: `sha256:${'c'.repeat(64)}`,
  persistenceFormat: 1,
  apiEpoch: 1,
};
const settings = [
  'CODEXIA_PUBLIC_ORIGIN=https://codexia.example.test',
  'CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=introspection',
  'CODEXIA_OAUTH_OWNER_SUBJECT=owner',
  'CODEXIA_OAUTH_OWNER_CLIENT_IDS=web,mcp',
  '',
].join('\n');
const secretNames = ['codexia-auth-database-url', 'codexia-auth-secret', 'codexia-oauth-introspection-client-secret'];
const variables = {
  codexia_lifecycle_fixture: true,
  codexia_image: image,
  codexia_source_sha: identity.sourceSha,
  codexia_profile: 'full',
  codexia_deployed_ui_epoch: 1,
  codexia_deployment_certificate: { identity },
  codexia_initial_install_approved: true,
  codexia_database_initialization_approved: true,
};

/** A clean API slot on a temporary service home; every process is answered in place of the host. */
function host(t, { secrets = secretNames, transaction = { code: 0, stdout: `UPDATED ${image}\n`, stderr: '' } } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-deploy-host-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.config/codexia-auth'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/codexia-auth/runtime.env'), settings, { mode: 0o600 });
  const calls = [];
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, input: options.input });
    const reply = stdout => ({ code: 0, stdout, stderr: '' });
    if (file === 'podman' && args[0] === 'image') return reply(JSON.stringify([image]));
    if (file === 'podman' && args[0] === 'container') return { code: 1, stdout: '', stderr: '' };
    if (file === 'podman' && args[0] === 'secret') return reply(JSON.stringify(secrets.map(name => ({ Spec: { Name: name } }))));
    if (file === 'grep') return { code: 1, stdout: '', stderr: '' };
    if (file === 'node' && args[1] === 'deploy') return transaction;
    return reply('');
  };
  const system = {
    execute,
    user: { username: 'codexia', uid: process.getuid(), gid: process.getgid(), homedir: home },
    readIdentity: async () => identity,
  };
  return { home, calls, system };
}

const fixtureHost = t => {
  const previous = process.env.CODEXIA_DISPOSABLE_HOST;
  process.env.CODEXIA_DISPOSABLE_HOST = 'push-app-lifecycle';
  t.after(() => {
    if (previous === undefined) delete process.env.CODEXIA_DISPOSABLE_HOST;
    else process.env.CODEXIA_DISPOSABLE_HOST = previous;
  });
};

test('a first activation prepares the host and hands the admitted plan to the lifecycle transaction on stdin', async t => {
  fixtureHost(t);
  const { home, calls, system } = host(t);
  const result = await deployBackend({ target, variables }, system);
  assert.deepEqual(result, { outcome: 'UPDATED', image, apiPresent: false, backupRuntimeSelected: false });
  const transaction = calls.at(-1);
  assert.deepEqual(transaction.args, [`${home}/.local/bin/codexia-lifecycle.mjs`, 'deploy']);
  const plan = JSON.parse(transaction.input);
  assert.equal(plan.image, image);
  assert.equal(plan.admittedContainer, '');
  assert.match(fs.readFileSync(plan.candidateUnit, 'utf8'), new RegExp(`^Image=${image}$`, 'mu'));
  assert.equal(calls.filter(call => call.args.includes('pull')).length, 1);
});

test('a missing Auth secret or approval stops before the lifecycle transaction', async t => {
  fixtureHost(t);
  for (const [options, input, pattern] of [
    [{ secrets: secretNames.slice(1) }, variables, /Podman secret is missing/u],
    [{}, { ...variables, codexia_initial_install_approved: false }, /requires the approved R6 plan/u],
  ]) {
    const { calls, system } = host(t, options);
    await assert.rejects(deployBackend({ target, variables: input }, system), pattern);
    assert.equal(
      calls.some(call => call.args[1] === 'deploy'),
      false,
    );
  }
});

test('the disposable fixture mode is refused on any other host', async t => {
  const { calls, system } = host(t);
  await assert.rejects(deployBackend({ target, variables }, system), /fixture mode is not available/u);
  assert.deepEqual(calls, []);
});

test('Auth settings with a secret, a duplicate or a missing value are refused', () => {
  assert.doesNotThrow(() => assertAuthSettings(settings));
  for (const content of [
    `${settings}CODEXIA_AUTH_SECRET=value\n`,
    `${settings}CODEXIA_PUBLIC_ORIGIN=https://codexia.example.test\n`,
    settings.replace(/^CODEXIA_OAUTH_OWNER_SUBJECT=.*\n/mu, ''),
  ])
    assert.throws(() => assertAuthSettings(content), /fails closed/u);
});

test('a failed transaction reports only the fixed stage and remedy, never command output', () => {
  const stdout = 'FAILURE_STAGE=health\nFAILURE_REMEDY=restore the prior release\npassword=secret\n';
  assert.throws(
    () => transactionOutcome({ code: 1, stdout, stderr: 'password=secret' }, image),
    error => /during health .*restore the prior release/u.test(error.message) && !error.message.includes('password'),
  );
  assert.equal(transactionOutcome({ code: 0, stdout: `HELD_FOR_FRONTEND ${image}`, stderr: '' }, image), 'HELD_FOR_FRONTEND');
});
