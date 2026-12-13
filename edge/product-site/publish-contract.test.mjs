import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseVersionUpload, verifyDeployedVersion } from './publish-contract.mjs';

const versionId = '49ec4d45-6841-459d-9bd2-f69e339a77e4';
const record = {
  type: 'version-upload',
  worker_name: 'codexia-product-site',
  version_id: versionId,
  preview_url: 'https://abc123-codexia-product-site.example.workers.dev',
};
const state = { success: true, result: { deployments: [{ versions: [{ version_id: versionId, percentage: 100 }] }] } };

test('version upload is tied to the named worker and immutable URL', () => {
  const parsed = parseVersionUpload(JSON.stringify({ type: 'wrangler-session' }) + '\n' + JSON.stringify(record) + '\n');
  assert.equal(parsed.versionId, versionId);
  assert.equal(parsed.versionUrl, record.preview_url);
});

test('reject missing, duplicate, and foreign version URLs', () => {
  assert.throws(() => parseVersionUpload('{"type":"wrangler-session"}'));
  assert.throws(() => parseVersionUpload(JSON.stringify(record) + '\n' + JSON.stringify(record)));
  assert.throws(() => parseVersionUpload(JSON.stringify({ ...record, preview_url: 'https://example.org' })));
  assert.throws(() => parseVersionUpload(JSON.stringify({ ...record, preview_url: null })));
});

test('deployment admits only the exact version receiving all traffic', () => {
  verifyDeployedVersion(state, versionId);
  assert.throws(() => verifyDeployedVersion(state, '7ac55a6b-1e76-4235-84ca-57b0d8222b5c'));
  assert.throws(() =>
    verifyDeployedVersion({ ...state, result: { deployments: [{ versions: [{ version_id: versionId, percentage: 50 }] }] } }, versionId),
  );
  assert.throws(() => verifyDeployedVersion({ success: false }, versionId));
});
