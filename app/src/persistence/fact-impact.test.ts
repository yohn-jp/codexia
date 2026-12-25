import assert from 'node:assert/strict';
import test from 'node:test';
import { groupImpact } from './fact-impact';

test('group linked passages by document identity without losing opposing roles or missing anchors', () => {
  const first = { evidence: { anchor: { documentId: 'one' } }, role: 'supports' };
  const second = { evidence: { anchor: { documentId: 'two' } }, role: 'context' };
  const counter = { ...first, role: 'contradicts' };
  const absent = { evidence: undefined, role: 'quotes' };
  const { documents, missing } = groupImpact([first, absent, second, counter]);
  assert.deepEqual(
    [...documents],
    [
      ['one', [first, counter]],
      ['two', [second]],
    ],
  );
  assert.deepEqual(missing, [absent]);
  assert.equal(groupImpact([]).documents.size, 0);
});
