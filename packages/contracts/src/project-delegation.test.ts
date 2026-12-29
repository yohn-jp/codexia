import assert from 'node:assert/strict';
import test from 'node:test';
import { delegationDecision, delegationPreset, type EffectClass, projectDelegationsSchema } from './index.js';

test('the single delegation distinguishes atomic apply, proposal and deny across a mixed batch', () => {
  const grant = delegationPreset('apply');
  grant.effects.structure = 'propose';
  grant.effects.metadata = 'deny';
  assert.equal(delegationDecision(grant, ['manuscript']), 'apply');
  assert.equal(delegationDecision(grant, ['manuscript', 'structure']), 'propose');
  assert.equal(delegationDecision(grant, ['manuscript', 'metadata']), 'deny');
  assert.equal(delegationDecision(grant, ['toString' as EffectClass]), 'deny');
  assert.equal(delegationDecision(grant, []), 'deny');
  assert.equal(delegationDecision(grant, ['settings']), 'propose');
  grant.effects.settings = 'apply';
  assert.equal(projectDelegationsSchema.safeParse({ '00000000-0000-4000-8000-000000000001': grant }).success, false);
});
