import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from '../../../ios/CodexiaEditor/Tests/CodexiaEditorTests/Fixtures/work-completion.json' with { type: 'json' };
import { lookupWorkCompletion } from './workCompletion';

test('work completion resolves every shared case (S-14, T01-T06)', () => {
  for (const { id, source, selection, expected } of fixture.cases) {
    const { accept: _, ...lookup } = expected;
    assert.deepEqual(lookupWorkCompletion(source, selection.anchor, selection.head), lookup, id);
  }
});
