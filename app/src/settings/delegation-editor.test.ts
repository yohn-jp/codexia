import assert from 'node:assert/strict';
import test from 'node:test';
import { delegationForPreset, delegationLabel } from './delegation-editor';

test('presets respect a member’s operation permissions', () => {
  const readOnly = delegationForPreset('read', ['read']);
  assert.equal(delegationLabel(readOnly), '閲覧・分析');
  assert.equal(readOnly.compute, true);
  assert.ok(Object.values(readOnly.effects).every(mode => mode === 'deny'));
  const contributor = delegationForPreset('apply', ['read', 'propose', 'write', 'approve']);
  assert.equal(contributor.effects.manuscript, 'apply');
  assert.equal(contributor.effects['project-settings'], 'propose');
  assert.equal(contributor.effects.migration, 'propose');
});
