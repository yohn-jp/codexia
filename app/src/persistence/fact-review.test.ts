import assert from 'node:assert/strict';
import test from 'node:test';
import { factDigest, readReviews, recordReview, reviewBasis, reviewKey, reviewState, reviewsByEvidence } from './fact-review';

function fixture() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

test('reopen a preview as a saved fact, keeping unreviewed and revised passages separate without persisting prose', async () => {
  const storage = fixture();
  const key = reviewKey('author/project/node', 'assertion');
  const fact = { statement: '出生地：王都', fieldName: '出生地', fieldValue: '王都' };
  const digest = await factDigest(fact);
  const anchor = { documentId: 'chapter', quoteSha256: 'quote', revisionId: '1' };
  const basis = reviewBasis(digest, 'supports', anchor);
  recordReview(storage, key, { evidenceId: 'one', basis, decision: 'checked' });
  assert.ok(!storage.getItem(key)?.includes('王都'));
  assert.deepEqual(readReviews(storage, reviewKey('someone else', 'assertion')), []);
  assert.deepEqual(readReviews(storage, reviewKey('author/project/node', 'other')), []);
  const history = reviewsByEvidence(readReviews(storage, key));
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

test('correct a decision without deleting earlier versions or overwriting unreadable history', () => {
  const storage = fixture();
  const key = 'reviews';
  const entry = { evidenceId: 'one', basis: 'first' };
  recordReview(storage, key, { ...entry, decision: 'checked' });
  const revised = { ...entry, basis: 'second' };
  const pending = recordReview(storage, key, { ...revised, decision: 'revise' });
  assert.equal(reviewState(pending, 'second').pending, true);
  const kept = recordReview(storage, key, { ...revised, decision: 'keep' });
  assert.equal(reviewState(kept, 'second').pending, false);
  assert.deepEqual(
    kept.map(row => row.decision),
    ['keep', 'checked'],
  );
  storage.setItem(key, 'invalid');
  assert.throws(() => recordReview(storage, key, { ...entry, decision: 'keep' }));
  assert.equal(storage.getItem(key), 'invalid');
});
