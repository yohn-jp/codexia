import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const worker = 'codexia-product-site';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

export function parseVersionUpload(ndjson) {
  const records = ndjson
    .split(/\r?\n/u)
    .filter(Boolean)
    .map(line => JSON.parse(line));
  const uploads = records.filter(entry => entry.type === 'version-upload');
  assert.equal(uploads.length, 1, 'Exactly one successful version upload is required');
  const upload = uploads[0];
  assert.equal(upload.worker_name, worker);
  assert.match(upload.version_id, uuid);
  assert.equal(typeof upload.preview_url, 'string', 'Version URL must be enabled');
  const url = new URL(upload.preview_url);
  assert.equal(url.protocol, 'https:');
  assert.match(url.hostname, /^[a-z0-9-]+-codexia-product-site\.[a-z0-9-]+\.workers\.dev$/u);
  assert.equal(url.pathname, '/');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  assert.equal(url.username, '');
  assert.equal(url.password, '');
  return { versionId: upload.version_id, versionUrl: url.origin };
}

export function verifyDeployedVersion(payload, expectedVersionId) {
  assert.match(expectedVersionId, uuid);
  assert.equal(payload.success, true, 'Cloudflare deployment API must succeed');
  const deployments = payload.result?.deployments;
  assert.ok(Array.isArray(deployments) && deployments.length > 0, 'Deployment state is missing');
  const active = deployments[0];
  assert.equal(active.versions?.length, 1, 'Production must have a single active version');
  assert.equal(active.versions[0].version_id, expectedVersionId, 'Production version mismatch');
  assert.equal(active.versions[0].percentage, 100, 'Production traffic must be 100%');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === 'upload') {
    assert.equal(process.argv.length, 5);
    const result = parseVersionUpload(readFileSync(process.argv[3], 'utf8'));
    appendFileSync(process.argv[4], 'version_id=' + result.versionId + '\nversion_url=' + result.versionUrl + '\n');
  } else if (command === 'deployment') {
    assert.equal(process.argv.length, 4);
    verifyDeployedVersion(JSON.parse(readFileSync(0, 'utf8')), process.argv[3]);
    console.log('Production deployment references the verified version at 100%.');
  } else {
    throw new Error('Expected upload or deployment command');
  }
}
