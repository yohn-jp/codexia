import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { followBackupRelease } from './backup-release.mjs';

test('backup release follow leaves a host without an opted-in executor untouched', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codexia-backup-release-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await followBackupRelease({ target: { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 }, home });
  assert.deepEqual(result, { selected: false, changed: false });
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
  const result = await followBackupRelease({
    target,
    home,
    provision: true,
    resumeEnabled: false,
    execute: async (...args) => {
      invocation = args;
      const release = path.join(home, '.local/share/codexia-backup/releases', 'a'.repeat(64));
      await mkdir(release, { recursive: true, mode: 0o700 });
      await symlink(release, path.join(home, '.local/share/codexia-backup/current'));
      return { stdout: 'BACKUP_RELEASE_SELECTED' };
    },
  });
  assert.equal(invocation[0], 'bash');
  assert.equal(invocation[2].env.BACKUP_PROVISION, 'true');
  assert.equal(invocation[2].env.BACKUP_RESUME_ENABLED, 'false');
  assert.deepEqual(result, { selected: true, changed: true, fenced: false });
});
