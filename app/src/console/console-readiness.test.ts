import assert from 'node:assert/strict';
import test from 'node:test';
import { backupReadiness, identityReadiness } from './console-readiness.js';

test('console readiness never reports an unverified or inactive provider as active', () => {
  const active = identityReadiness({ status: 'not-configured', managed: 'active' });
  for (const managed of ['unavailable', 'unconfigured', 'staged', 'verified', 'disabled'] as const)
    for (const status of ['not-configured', 'operator-configured-unverified'] as const)
      assert.notEqual(identityReadiness({ status, managed }), active);
  assert.match(identityReadiness({ status: 'operator-configured-unverified', managed: 'unconfigured' }), /未確認/u);
});

test('console readiness puts a degraded backup ahead of its enabled state', () => {
  assert.equal(backupReadiness({ enabled: true, degraded: true }), backupReadiness({ enabled: false, degraded: true }));
  assert.notEqual(backupReadiness({ enabled: true, degraded: false }), backupReadiness({ enabled: false, degraded: false }));
});
