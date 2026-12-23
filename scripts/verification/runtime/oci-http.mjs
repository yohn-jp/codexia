#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [baseUrlValue, profileName] = process.argv.slice(2);
if (!baseUrlValue || !['core', 'full'].includes(profileName)) {
  console.error('Usage: node scripts/verification/runtime/oci-http.mjs <base-url> <core|full>');
  process.exit(2);
}

const baseUrl = new URL(baseUrlValue);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const profile = JSON.parse(await readFile(path.join(root, 'profiles', `${profileName}.json`), 'utf8'));

async function get(pathname) {
  const response = await fetch(new URL(pathname, baseUrl), { redirect: 'error' });
  assert.equal(response.status, 200, `${pathname} returned HTTP ${response.status}`);
  return response;
}

const startup = await get('/health/startup');
assert.deepEqual(await startup.json(), { ok: true, started: true });

const ready = await get('/api/ready');
const readyBody = await ready.json();
assert.equal(readyBody.ok, true);
assert.equal(readyBody.pendingRequests, 1, 'readiness reports the request currently being served');
assert.equal(readyBody.persistenceReady, true);

const health = await get('/api/health');
assert.deepEqual(await health.json(), { status: 'ok' });

const versionResponse = await get('/api/version');
const version = await versionResponse.json();
assert.equal(version.name, 'codexia');
assert.equal(version.profile, profileName);
assert.equal(version.contractVersion, 1);
assert.ok(Array.isArray(version.modules));
const included = version.modules
  .filter(module => module.availability !== 'not-included')
  .map(module => module.id)
  .sort();
assert.deepEqual(included, [...profile.modules].sort(), 'runtime module metadata matches the selected profile');
assert.ok(
  version.modules.every(module => module.availability === 'not-included' || module.availability === 'enabled-idle'),
  'image starts with included modules idle',
);

console.info(`OCI HTTP checks passed: ${profileName} profile, ${included.length} included module(s) idle, health/readiness.`);
