import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
