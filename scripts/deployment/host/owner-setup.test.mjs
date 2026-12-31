import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostFailure } from './common.mjs';
import { runOwnerSetup } from './owner-setup.mjs';

const target = { repository: 'yohn-jp/codexia', repositoryId: 123, ownerId: 456 };
const base = {
  operation: 'prepare-activation',
  target,
  image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`,
  expectedOrigin: 'https://codexia.example',
  expectedIosClientId: 'codexia-ios',
  expectedSecretSetSha256: 'b'.repeat(64),
  expectedCheckpoint: { grantBindingSha256: null, setupMarkerPresent: true },
  lockHolderPid: 200,
};

const user = { username: 'codexia', homedir: '/home/codexia', uid: 1001 };

test('Owner helper receives the admitted activation or initialization binding', async t => {
  for (const [request, args, expectedEnv] of [
    [base, ['--prepare-activation', base.image], { CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT: JSON.stringify(base.expectedCheckpoint) }],
    [
      { ...base, operation: 'initialize', resumeBootstrap: '12345:67890', privateAuthBeforeConnector: true },
      ['--initialize', base.image, '--resume-bootstrap', '12345:67890'],
      { CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR: '1' },
    ],
  ]) {
    const execute = t.mock.fn(() => ({ code: 0, stdout: 'ok' }));
    assert.deepEqual(await runOwnerSetup(request, { user, execute }), { completed: true, output: 'ok' });
    const [call] = execute.mock.calls;
    const [file, argv, { env }] = call.arguments;
    assert.equal(file, '/home/codexia/.local/bin/codexia-owner-setup');
    assert.deepEqual(argv, args);
    for (const [name, value] of Object.entries({
      ...expectedEnv,
      CODEXIA_OWNER_SETUP_EXPECTED_ORIGIN: base.expectedOrigin,
      CODEXIA_HOST_LOCK_HOLDER_PID: String(request.lockHolderPid),
    }))
      assert.equal(env[name], value);
  }
});

test('Owner propagates a rejected helper exit', async t => {
  const execute = t.mock.fn(() => ({ code: 1 }));
  await assert.rejects(runOwnerSetup(base, { user, execute }), HostFailure);
  assert.equal(execute.mock.callCount(), 1);
});

test('approved Owner registration stages the exact Access binding before calling the existing helper', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codexia-owner-setup-'));
  const config = join(home, '.config/codexia-auth');
  await mkdir(config, { recursive: true, mode: 0o700 });
  try {
    const execute = t.mock.fn(() => ({ code: 0, stdout: '' }));
    const options = { user: { ...user, homedir: home, uid: process.getuid() }, execute };
    const request = {
      ...base,
      operation: 'owner-setup',
      accessTeam: 'yohn-team',
      accessAudience: 'c'.repeat(64),
      grantDigest: 'd'.repeat(64),
    };
    await runOwnerSetup(request, options);
    const unit = await readFile(join(config, 'owner-setup.container'), 'utf8');
    assert.match(unit, new RegExp(`^Environment=CODEXIA_OWNER_SETUP_ACCESS_TEAM=${request.accessTeam}$`, 'mu'));
    assert.match(unit, new RegExp(`^Environment=CODEXIA_OWNER_SETUP_ACCESS_AUD=${request.accessAudience}$`, 'mu'));
    assert.ok(unit.includes(`Image=${request.image}\n`));
    assert.equal(execute.mock.calls[0].arguments[2].env.CODEXIA_OWNER_SETUP_DIGEST, request.grantDigest);

    await runOwnerSetup(
      {
        ...base,
        operation: 'owner-setup-resume',
        expectedCheckpoint: { setupMarkerPresent: true, grantBindingSha256: 'e'.repeat(64) },
      },
      options,
    );
    assert.deepEqual(execute.mock.calls[1].arguments[1], ['--converge', base.image, 'OBSERVE_ONLY']);
    assert.equal(await readFile(join(config, 'owner-setup.container'), 'utf8'), unit);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('Owner operation rejects unadmitted operations and non-service execution', async () => {
  await assert.rejects(runOwnerSetup({ ...base, operation: 'owner-setup --replace-explicitly-approved' }, { user }), HostFailure);
  await assert.rejects(
    runOwnerSetup(base, { user: { username: 'root' }, execute: async () => assert.fail('Unexpected helper invocation') }),
    HostFailure,
  );
});
