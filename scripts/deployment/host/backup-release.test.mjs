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
  assert.deepEqual(result, { provisioningPending: true, changed: false });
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

  for (const [enablement, provisioningPending] of [
    ['', true],
    ['disabled', true],
    ['enabled', false],
    ['masked', false],
  ]) {
    const commands = [];
    const execute = async file => {
      commands.push(file);
      return { stdout: file === 'systemctl' ? enablement : '' };
    };
    const result = await followBackupRelease({ target, home }, { execute });
    assert.equal(result.provisioningPending, provisioningPending, `unit state "${enablement}"`);
    assert.deepEqual(commands, provisioningPending ? ['systemctl'] : ['systemctl', 'bash'], `unit state "${enablement}"`);
  }
});
