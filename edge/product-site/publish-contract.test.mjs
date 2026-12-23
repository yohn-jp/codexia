import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseVersionDeploy, parseVersionUpload, verifyDeployment } from './publish-contract.mjs';

const versionId = '49ec4d45-6841-459d-9bd2-f69e339a77e4';
const record = {
  type: 'version-upload',
  worker_name: 'codexia-product-site',
  version_id: versionId,
  preview_url: 'https://abc123-codexia-product-site.example.workers.dev',
};
const deploymentId = '10823a8e-7a84-4952-ae75-0322d0b6bc09';
const state = { success: true, result: { id: deploymentId, versions: [{ version_id: versionId, percentage: 100 }] } };

test('version upload is tied to the named worker and immutable URL', () => {
  const parsed = parseVersionUpload(`${JSON.stringify({ type: 'wrangler-session' })}\n${JSON.stringify(record)}\n`);
  assert.equal(parsed.versionId, versionId);
  assert.equal(parsed.versionUrl, record.preview_url);
});

test('reject missing, duplicate, and foreign version URLs', () => {
  assert.throws(() => parseVersionUpload('{"type":"wrangler-session"}'));
  assert.throws(() => parseVersionUpload(`${JSON.stringify(record)}\n${JSON.stringify(record)}`));
  assert.throws(() => parseVersionUpload(JSON.stringify({ ...record, preview_url: 'https://example.org' })));
  assert.throws(() => parseVersionUpload(JSON.stringify({ ...record, preview_url: null })));
});

test('promotion yields the deployment created by this run', () => {
  const deploy = { type: 'version-deploy', worker_name: 'codexia-product-site', deployment_id: deploymentId };
  assert.equal(parseVersionDeploy(JSON.stringify(deploy)), deploymentId);
  assert.throws(() => parseVersionDeploy('{"type":"wrangler-session"}'));
  assert.throws(() => parseVersionDeploy(JSON.stringify({ ...deploy, deployment_id: undefined })));
});

test('deployment admits only the exact version receiving all traffic', () => {
  verifyDeployment(state, deploymentId, versionId);
  assert.throws(() => verifyDeployment(state, versionId, versionId));
  assert.throws(() => verifyDeployment(state, deploymentId, '7ac55a6b-1e76-4235-84ca-57b0d8222b5c'));
  const partial = { id: deploymentId, versions: [{ version_id: versionId, percentage: 50 }] };
  assert.throws(() => verifyDeployment({ ...state, result: partial }, deploymentId, versionId));
  assert.throws(() => verifyDeployment({ success: false }, deploymentId, versionId));
});
