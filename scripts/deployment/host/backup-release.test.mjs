import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { followBackupRelease } from './backup-release.mjs';
import { provisionBackupRuntime } from './backup-runtime.mjs';
import { HostFailure } from './common.mjs';

test('dormant provisioning distinguishes interrupted installs from operator-disabled or recovered executors', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-release-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const target = { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 };
  const state = path.join(home, '.local/state/codexia-deploy');
  const runtime = path.join(home, '.local/share/codexia-backup');
  await mkdir(state, { recursive: true });
  await mkdir(runtime, { recursive: true });
  const pathToRecord = path.join(state, 'deployed-release.json');
  const record = {
    ...target,
    format: 'codexia-push-deployment/v1',
    image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`,
    identity: { format: 'codexia-backend-identity/v1', profile: 'full', sourceSha: 'b'.repeat(40) },
  };
  const secret = 'a'.repeat(64);
  const probe = (unit, database, secretPresent = false) =>
    followBackupRelease(
      { target, home },
      {
        execute: async (program, args, options) => {
          if (program === 'systemctl') return { stdout: unit };
          if (program === 'psql') {
            assert.equal(options.env.PGPASSWORD, secret);
            assert.equal(args.includes(secret), false);
            return { stdout: database };
          }
          if (program === 'podman') return args[1] === 'exists' ? { code: secretPresent ? 0 : 1 } : { stdout: secret };
          throw new Error('No deployment or activation should run');
        },
      },
    );
  await writeFile(pathToRecord, JSON.stringify(record), { mode: 0o600 });
  assert.equal((await probe('', 'absent')).provisioningPending, true);
  await symlink('releases/selected', path.join(runtime, 'current'));
  for (const [database, expected] of [
    ['t', true],
    ['f', false],
    ['absent', true],
  ])
    assert.equal((await probe('disabled', database)).provisioningPending, expected);
  for (const result of ['', 'orphaned']) await assert.rejects(probe('disabled', result), HostFailure);
  await assert.rejects(probe('disabled', 'absent', true), HostFailure);
  const config = path.join(home, '.config/codexia-backup');
  await mkdir(config, { recursive: true });
  await symlink('missing', path.join(config, 'database.env'));
  await assert.rejects(probe('disabled', 'absent'), HostFailure);
  await writeFile(pathToRecord, JSON.stringify({ ...record, recoveryOperationId: 'restored' }));
  for (const unit of ['', 'disabled']) assert.equal((await probe(unit)).provisioningPending, false);
});

test('masked Backup unit fences a missing release without requesting provisioning', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-release-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const commands = [];
  const result = await followBackupRelease(
    { target: { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 }, home },
    {
      execute: async file => {
        commands.push(file);
        return { stdout: file === 'systemctl' ? 'masked' : '' };
      },
    },
  );
  assert.deepEqual(result, { selected: false, provisioningPending: false, changed: false, fenced: true });
  assert.deepEqual(commands, ['systemctl', 'systemctl', 'systemctl']);
});

test('approved dormant provisioning delegates a missing release to the shared systemd helper', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-release-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const target = { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 };
  const image = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
  const state = path.join(home, '.local/state/codexia-deploy');
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(state, 'deployed-release.json'),
    JSON.stringify({
      format: 'codexia-push-deployment/v1',
      repository: target.repository,
      repositoryId: target.repositoryId,
      ownerId: target.ownerId,
      image,
      identity: { format: 'codexia-backend-identity/v1', profile: 'full', sourceSha: 'b'.repeat(40) },
    }),
    { mode: 0o600 },
  );
  let invocation;
  const result = await followBackupRelease(
    { target, home, provision: true, resumeEnabled: false },
    {
      execute: async (...args) => {
        if (args[0] === 'systemctl') return { stdout: 'disabled' };
        invocation = args;
        const release = path.join(home, '.local/share/codexia-backup/releases', 'a'.repeat(64));
        await mkdir(release, { recursive: true, mode: 0o700 });
        await symlink(release, path.join(home, '.local/share/codexia-backup/current'));
        return { stdout: 'BACKUP_RELEASE_SELECTED' };
      },
    },
  );
  assert.equal(invocation[0], 'bash');
  assert.equal(invocation[2].env.BACKUP_PROVISION, 'true');
  assert.equal(invocation[2].env.BACKUP_RESUME_ENABLED, 'false');
  assert.deepEqual(result, { selected: true, provisioningPending: false, changed: true, fenced: false });
});

test('the provisioning entry never writes on retired-journal, masked or invalid-policy admission', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-release-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const target = { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 };
  const state = path.join(home, '.local/state/codexia-deploy');
  const config = path.join(home, '.config/codexia-backup');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const retired = path.join(state, 'cutover-transaction.json');
  await writeFile(retired, '{}', { mode: 0o600 });
  const request = { target, home, provision: true, dormant: true };
  const execute = async () => assert.fail('No host mutation or command is admitted');
  const follow = async () => ({ selected: false, provisioningPending: false, fenced: true });
  await assert.rejects(provisionBackupRuntime(request, { execute, follow }), HostFailure);
  await rm(retired);
  assert.deepEqual(await provisionBackupRuntime(request, { execute, follow }), { selected: false, fenced: true, changed: false });
  await assert.rejects(lstat(config), { code: 'ENOENT' });
  await mkdir(config, { recursive: true, mode: 0o700 });
  const policy = path.join(config, 'policy.json');
  await writeFile(policy, '{}', { mode: 0o600 });
  await assert.rejects(
    provisionBackupRuntime({ ...request, dormant: false, expectedPolicySha256: '0'.repeat(64) }, { execute, follow }),
    HostFailure,
  );
  assert.equal((await lstat(policy)).mode & 0o777, 0o600);
});
