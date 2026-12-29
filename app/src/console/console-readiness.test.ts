import assert from 'node:assert/strict';
import test from 'node:test';
import { backupReadiness, identityReadiness } from './console-readiness.js';

test('console readiness never reports an unverified or inactive provider as active', () => {
  const active = identityReadiness('active');
  for (const provider of ['unavailable', 'unconfigured', 'staged', 'verified', 'disabled'] as const)
    assert.notEqual(identityReadiness(provider), active);
});

test('console readiness puts a degraded backup ahead of its enabled state', () => {
  assert.equal(backupReadiness({ enabled: true, degraded: true }), backupReadiness({ enabled: false, degraded: true }));
  assert.notEqual(backupReadiness({ enabled: true, degraded: false }), backupReadiness({ enabled: false, degraded: false }));
});
