import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModuleStatus } from '@codexia/contracts';
import { profileLabel } from './profile-label';

const status = (availability: ModuleStatus['availability']): ModuleStatus => ({ id: 'mcp', availability, activeJobs: 0 });

test('the configuration is named only from the module statuses that were read', () => {
  assert.equal(profileLabel([]), null);
  assert.equal(profileLabel([status('not-included'), status('not-included')]), 'Core');
  assert.equal(profileLabel([status('not-included'), status('disabled')]), 'Full');
  assert.equal(profileLabel([status('enabled-idle')]), 'Full');
});
