import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const worker = 'codexia-product-site';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

function wranglerRecord(ndjson, type) {
  const records = ndjson
    .split(/\r?\n/u)
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(entry => entry.type === type);
  assert.equal(records.length, 1, `Exactly one successful ${type} record is required`);
  assert.equal(records[0].worker_name, worker);
  return records[0];
}

export function parseVersionUpload(ndjson) {
  const upload = wranglerRecord(ndjson, 'version-upload');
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

export function parseVersionDeploy(ndjson) {
  const { deployment_id: deploymentId } = wranglerRecord(ndjson, 'version-deploy');
  assert.match(deploymentId ?? '', uuid);
  return deploymentId;
}

export function verifyDeployment(payload, expectedDeploymentId, expectedVersionId) {
  assert.match(expectedDeploymentId, uuid);
  assert.match(expectedVersionId, uuid);
  assert.equal(payload.success, true, 'Cloudflare deployment API must succeed');
  const deployment = payload.result;
  assert.equal(deployment?.id, expectedDeploymentId, 'Deployment mismatch');
  assert.equal(deployment.versions?.length, 1, 'Production must have a single active version');
  assert.equal(deployment.versions[0].version_id, expectedVersionId, 'Production version mismatch');
  assert.equal(deployment.versions[0].percentage, 100, 'Production traffic must be 100%');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === 'upload') {
    assert.equal(process.argv.length, 5);
    const result = parseVersionUpload(readFileSync(process.argv[3], 'utf8'));
    appendFileSync(process.argv[4], `version_id=${result.versionId}\nversion_url=${result.versionUrl}\n`);
  } else if (command === 'deploy') {
    assert.equal(process.argv.length, 5);
    appendFileSync(process.argv[4], `deployment_id=${parseVersionDeploy(readFileSync(process.argv[3], 'utf8'))}\n`);
  } else if (command === 'deployment') {
    assert.equal(process.argv.length, 5);
    verifyDeployment(JSON.parse(readFileSync(0, 'utf8')), process.argv[3], process.argv[4]);
    console.log('Production deployment references the verified version at 100%.');
  } else {
    throw new Error('Expected upload, deploy, or deployment command');
  }
}
