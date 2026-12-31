import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DriveConnection, DriveLink } from './drive-sync-client';
import { workStateLabel } from './drive-sync-labels';

const connection: DriveConnection = { state: 'active', clientConfigured: true };
const link = (counts: Partial<DriveLink['counts']>, paused = false): DriveLink => ({
  folderName: 'work',
  folderUrl: 'https://drive.google.com/drive/folders/x',
  paused,
  version: 1,
  counts: { total: 2, synced: 2, pending: 0, failed: 0, ...counts },
  files: [],
});

test('a work shows the most urgent state and never claims synced while something remains', () => {
  assert.equal(workStateLabel(connection, undefined), '未設定');
  assert.equal(workStateLabel(connection, link({})), '同期済み');
  assert.equal(workStateLabel(connection, link({ synced: 1 })), '同期中');
  assert.equal(workStateLabel(connection, link({ synced: 0, pending: 1, failed: 1 })), '失敗あり');
  assert.equal(workStateLabel(connection, link({ failed: 1 }, true)), '停止中');
  assert.equal(workStateLabel({ ...connection, state: 'reauth_required' }, link({})), '認可が失効');
});
