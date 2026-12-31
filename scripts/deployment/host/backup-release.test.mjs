import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { followBackupRelease } from './backup-release.mjs';

test('backup release follow leaves a host without an opted-in executor untouched', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-release-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const commands = [];
  const result = await followBackupRelease(
    { target: { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 }, home },
    {
      execute: async file => {
        commands.push(file);
        return { stdout: '' };
      },
    },
  );
  assert.deepEqual(result, { selected: false, provisioningPending: true, changed: false, fenced: false });
  assert.deepEqual(commands, ['systemctl']);
});

test('a selected release without a built executor is left to initial provisioning', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-release-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const target = { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 };
  const state = path.join(home, '.local/state/codexia-deploy');
  const runtime = path.join(home, '.local/share/codexia-backup');
  await mkdir(state, { recursive: true });
  await mkdir(runtime, { recursive: true });
  await symlink('releases/none', path.join(runtime, 'current'));
  const record = {
    ...target,
    format: 'codexia-push-deployment/v1',
    image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`,
    identity: { format: 'codexia-backend-identity/v1', profile: 'full', sourceSha: 'b'.repeat(40) },
  };
  await writeFile(path.join(state, 'deployed-release.json'), JSON.stringify(record), { mode: 0o600 });

  for (const [enablement, provisioningPending, fenced] of [
    ['', true, false],
    ['disabled', true, false],
    ['enabled', false, false],
    ['masked', false, true],
  ]) {
    const commands = [];
    const execute = async file => {
      commands.push(file);
      return { stdout: file === 'systemctl' ? enablement : '' };
    };
    const result = await followBackupRelease({ target, home }, { execute });
    assert.equal(result.provisioningPending, provisioningPending, `unit state "${enablement}"`);
    assert.equal(result.fenced, fenced, `unit state "${enablement}"`);
    assert.equal(result.selected, true, `unit state "${enablement}"`);
    assert.deepEqual(commands, provisioningPending || fenced ? ['systemctl'] : ['systemctl', 'bash'], `unit state "${enablement}"`);
  }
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
  assert.deepEqual(commands, ['systemctl']);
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
