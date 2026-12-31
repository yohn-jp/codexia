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

test('Owner activation directly calls the installed helper with the admitted binding', async () => {
  let invocation;
  const result = await runOwnerSetup(base, {
    user: { username: 'codexia', homedir: '/home/codexia', uid: 1001 },
    execute: async (...args) => {
      invocation = args;
      return { code: 0, stdout: 'prepared' };
    },
  });
  assert.deepEqual(invocation[0], '/home/codexia/.local/bin/codexia-owner-setup');
  assert.deepEqual(invocation[1], ['--prepare-activation', base.image]);
  assert.equal(invocation[2].env.CODEXIA_HOST_LOCK_HOLDER_PID, '200');
  assert.equal(invocation[2].env.CODEXIA_OWNER_SETUP_EXPECTED_CHECKPOINT, JSON.stringify(base.expectedCheckpoint));
  assert.deepEqual(result, { completed: true, output: 'prepared' });
});

test('Owner helper failures are not treated as a successful transition', async () => {
  let invoked = false;
  await assert.rejects(
    runOwnerSetup(base, {
      user: { username: 'codexia', homedir: '/home/codexia', uid: 1001 },
      execute: async () => {
        invoked = true;
        return { code: 1, stdout: '' };
      },
    }),
    HostFailure,
  );
  assert.equal(invoked, true);
});

test('Owner bootstrap initialization directly delegates the locked resume checkpoint to the existing helper', async () => {
  let invocation;
  const request = {
    operation: 'initialize',
    target,
    image: base.image,
    expectedOrigin: base.expectedOrigin,
    expectedIosClientId: base.expectedIosClientId,
    resumeBootstrap: '12345:67890',
    privateAuthBeforeConnector: true,
    lockHolderPid: '301',
  };
  const result = await runOwnerSetup(request, {
    user: { username: 'codexia', homedir: '/home/codexia', uid: 1001 },
    execute: async (...args) => {
      invocation = args;
      return { code: 0, stdout: 'initialized' };
    },
  });
  assert.deepEqual(invocation[1], ['--initialize', base.image, '--resume-bootstrap', '12345:67890']);
  assert.equal(invocation[2].env.CODEXIA_HOST_LOCK_HOLDER_PID, '301');
  assert.equal(invocation[2].env.CODEXIA_PRIVATE_AUTH_BEFORE_CONNECTOR, '1');
  assert.equal(invocation[2].env.CODEXIA_OWNER_SETUP_EXPECTED_ORIGIN, base.expectedOrigin);
  assert.deepEqual(result, { completed: true, output: 'initialized' });
});

test('approved Owner registration stages the exact Access binding before calling the existing helper', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codexia-owner-setup-'));
  const config = join(home, '.config/codexia-auth');
  await mkdir(config, { recursive: true, mode: 0o700 });
  try {
    let invocation;
    const request = {
      ...base,
      operation: 'owner-setup',
      accessTeam: 'yohn-team',
      accessAudience: 'c'.repeat(64),
      grantDigest: 'd'.repeat(64),
    };
    await runOwnerSetup(request, {
      user: { username: 'codexia', homedir: home, uid: process.getuid() },
      execute: async (...args) => {
        invocation = args;
        return { code: 0, stdout: '' };
      },
    });
    const unit = await readFile(join(config, 'owner-setup.container'), 'utf8');
    assert.match(unit, new RegExp(`^Environment=CODEXIA_OWNER_SETUP_ACCESS_TEAM=${request.accessTeam}$`, 'mu'));
    assert.match(unit, new RegExp(`^Environment=CODEXIA_OWNER_SETUP_ACCESS_AUD=${request.accessAudience}$`, 'mu'));
    assert.ok(unit.includes(`Image=${request.image}\n`));
    assert.equal(invocation[2].env.CODEXIA_OWNER_SETUP_DIGEST, request.grantDigest);

    await runOwnerSetup(
      {
        ...base,
        operation: 'owner-setup-resume',
        expectedCheckpoint: { setupMarkerPresent: true, grantBindingSha256: 'e'.repeat(64) },
      },
      {
        user: { username: 'codexia', homedir: home, uid: process.getuid() },
        execute: async (...args) => {
          invocation = args;
          return { code: 0, stdout: '' };
        },
      },
    );
    assert.deepEqual(invocation[1], ['--converge', base.image, 'OBSERVE_ONLY']);
    assert.equal(await readFile(join(config, 'owner-setup.container'), 'utf8'), unit);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('Owner operation rejects unadmitted operations and non-service execution', async () => {
  await assert.rejects(
    runOwnerSetup({ ...base, operation: 'owner-setup --replace-explicitly-approved' }, { user: { username: 'codexia' } }),
  );
  await assert.rejects(
    runOwnerSetup(base, { user: { username: 'root' }, execute: async () => assert.fail('Unexpected helper invocation') }),
    HostFailure,
  );
});
