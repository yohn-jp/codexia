import assert from 'node:assert/strict';
import test from 'node:test';
import { withFactReview } from './fact-reviews.js';

test('correct a choice for the same passage in place and retain decisions on earlier versions', () => {
  const first = { evidenceId: 'one', basis: 'first', decision: 'checked' as const };
  const other = { evidenceId: 'two', basis: 'first', decision: 'keep' as const };
  const history = [other, first];
  const changed = withFactReview(history, { ...first, basis: 'second', decision: 'revise' });
  const corrected = withFactReview(changed, { ...first, basis: 'second', decision: 'keep' });
  assert.deepEqual(
    corrected.map(({ evidenceId, basis, decision }) => [evidenceId, basis, decision]),
    [
      ['one', 'second', 'keep'],
      ['two', 'first', 'keep'],
      ['one', 'first', 'checked'],
    ],
  );
  assert.deepEqual(history, [other, first]);
});
