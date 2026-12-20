import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModuleStatus } from '@codexia/contracts';
import { profileLabel } from './profile-label';

const status = (availability: ModuleStatus['availability']): ModuleStatus => ({ id: 'mcp', availability, activeJobs: 0 });

test('the badge only reports observed inclusion of additional modules', () => {
  assert.equal(profileLabel([]), null);
  assert.equal(profileLabel([status('not-included'), status('not-included')]), null);
  assert.equal(profileLabel([status('not-included'), status('disabled')]), '追加モジュールあり');
  assert.equal(profileLabel([status('enabled-idle')]), '追加モジュールあり');
});
