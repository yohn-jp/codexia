import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DriveConnection, DriveLink } from './drive-sync-client';
import { workStateLabel } from './drive-sync-labels';

const connection: DriveConnection = { state: 'active', clientConfigured: true, notifications: false, overwriteEnabled: false };
const link = (counts: Partial<DriveLink['counts']>, paused = false): DriveLink => ({
  folderName: 'work',
  folderUrl: 'https://drive.google.com/drive/folders/x',
  autoApply: false,
  paused,
  version: 1,
  counts: { total: 2, synced: 2, pendingUpload: 0, awaitingApproval: 0, conflict: 0, attention: 0, ...counts },
  files: [],
  incoming: [],
  chapters: [],
  events: [],
});

test('a work shows the most urgent state and never claims synced while something remains', () => {
  assert.equal(workStateLabel(connection, undefined), '未設定');
  assert.equal(workStateLabel(connection, link({})), '同期済み');
  assert.equal(workStateLabel(connection, link({ synced: 1 })), '同期中');
  assert.equal(workStateLabel(connection, link({ synced: 0, pendingUpload: 1, conflict: 1 })), '競合あり');
  assert.equal(workStateLabel(connection, link({ conflict: 1 }, true)), '停止中');
  assert.equal(workStateLabel({ ...connection, state: 'reauth_required' }, link({})), '認可が失効');
});
