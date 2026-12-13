import assert from 'node:assert/strict';
import test from 'node:test';
import { assertBackendIdentity, validateBackendIdentity } from './update-identity.mjs';

const identity = {
  format: 'codexia-backend-identity/v1',
  version: '0.1.0',
  sourceSha: 'a'.repeat(40),
  profile: 'core',
  platform: 'linux/amd64',
  migrationFingerprint: `sha256:${'b'.repeat(64)}`,
  apiEpoch: 1,
  persistenceFormat: 1,
};
const observation = {
  platform: identity.platform,
  sourceSha: identity.sourceSha,
  migrationFingerprint: identity.migrationFingerprint,
  api: { name: 'codexia', version: '0.1.0', profile: 'core', auth: ['oauth-owner', 'oauth-mcp'], apiEpoch: 1 },
};
test('exact identity matches the standalone runtime observation without a Hosted mode declaration', () => {
  assertBackendIdentity(identity, { ...identity }, observation);
  for (const hosted of [false, true]) {
    const api = { ...observation.api, hosted };
    assert.throws(() => assertBackendIdentity(identity, identity, { ...observation, api }), /retired Hosted mode/u);
  }
});
test('invalid and unexpected identity fields fail', () => {
  for (const patch of [
    { version: 'latest' },
    { sourceSha: 'main' },
    { profile: 'unknown' },
    { platform: 'linux/arm64' },
    { migrationFingerprint: 'bad' },
    { apiEpoch: 0 },
    { persistenceFormat: 1.5 },
    { extra: true },
  ]) {
    assert.throws(() => validateBackendIdentity({ ...identity, ...patch }));
  }
});
test('every expected identity field is checked', () => {
  for (const patch of [
    { version: '0.2.0' },
    { sourceSha: 'c'.repeat(40) },
    { profile: 'full' },
    { migrationFingerprint: `sha256:${'d'.repeat(64)}` },
    { apiEpoch: 2 },
    { persistenceFormat: 2 },
  ]) {
    assert.throws(() => assertBackendIdentity(identity, { ...identity, ...patch }, observation));
  }
});
test('runtime mismatches fail closed', () => {
  for (const patch of [
    { platform: 'linux/arm64' },
    { sourceSha: 'c'.repeat(40) },
    { migrationFingerprint: `sha256:${'d'.repeat(64)}` },
    { api: { ...observation.api, profile: 'full' } },
    { api: { ...observation.api, version: '0.2.0' } },
    { api: { ...observation.api, apiEpoch: 2 } },
    { api: { ...observation.api, auth: ['oauth-owner'] } },
  ]) {
    assert.throws(() => assertBackendIdentity(identity, identity, { ...observation, ...patch }));
  }
});
