import assert from 'node:assert/strict';
import test from 'node:test';
import { factDigest, reviewBasis } from '@codexia/contracts/fact-review';
import { type Review, reviewState, reviewsByEvidence } from './fact-review';

test('reopen a preview as a saved fact, keeping unreviewed and changed passages separate without persisting prose', async () => {
  const fact = { statement: '出生地：王都', fieldName: '出生地', fieldValue: '王都' };
  const digest = await factDigest(fact);
  const anchor = { documentId: 'chapter', quoteSha256: 'quote', revisionId: '1' };
  const basis = reviewBasis(digest, 'supports', anchor);
  assert.ok(!basis.includes('王都'));
  const history = reviewsByEvidence([{ evidenceId: 'one', basis, decision: 'checked' }]);
  const later = { ...anchor, revisionId: '2', fromUtf16: 30 };
  const same = reviewBasis(await factDigest({ ...fact, nodeId: 'node' }), 'supports', later);
  const entries = history.get('one') ?? [];
  assert.equal(reviewState(entries, same).pending, false);
  assert.equal(reviewState(history.get('two') ?? [], same).pending, true);
  const changed = await factDigest({ ...fact, statement: '出生地：村', fieldValue: '村' });
  for (const next of [
    null,
    reviewBasis(changed, 'supports', anchor),
    reviewBasis(digest, 'context', anchor),
    reviewBasis(digest, 'supports', { ...anchor, quoteSha256: 'new' }),
  ]) {
    const state = reviewState(entries, next);
    assert.equal(state.pending, true);
    assert.equal(state.current, null);
    assert.equal(state.latest?.decision, 'checked');
  }
});

test('show a decision on an unsaved change without adding it to the saved history', () => {
  const saved: Review[] = [{ evidenceId: 'one', basis: 'saved', decision: 'checked' }];
  const unsaved: Review = { evidenceId: 'one', basis: 'draft', decision: 'revise' };
  assert.equal(reviewState(saved, 'draft', unsaved).current, unsaved);
  // The passage moved on: the unsaved decision stays visible as the previous one.
  assert.equal(reviewState(saved, 'changed', unsaved).latest, unsaved);
  assert.equal(reviewState(saved, 'changed', unsaved).current, null);
  assert.equal(saved.length, 1);
});
