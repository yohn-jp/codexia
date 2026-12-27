import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from '../../../ios/CodexiaEditor/Tests/CodexiaEditorTests/Fixtures/work-completion.json' with { type: 'json' };
import { lookupWorkCompletion } from './workCompletion';

test('work completion resolves every shared case (S-14, T01-T06)', () => {
  for (const { id, source, selection, expected } of fixture.cases) {
    const { accept: _, ...lookup } = expected;
    const result = lookupWorkCompletion(source, selection.anchor, selection.head);
    const projected =
      result.status === 'candidates'
        ? { ...result, candidates: result.candidates.map(({ text, reading }) => ({ text, reading })) }
        : result;
    assert.deepEqual(projected, lookup, id);
  }
});

test('work completion refuses a split source grapheme, even when selection itself is a valid string', () => {
  const source = '｜木《き》\nき\u3099';
  assert.deepEqual(lookupWorkCompletion(source, source.length - 2, source.length - 1), {
    status: 'not-applicable',
    reason: 'invalid-range',
  });
});

test('work completion keeps all source ranges of a deduplicated candidate and bounds long readings', () => {
  const source = '｜木《き》｜木《き》\nき';
  const result = lookupWorkCompletion(source, source.length, source.length);
  assert.equal(result.status, 'candidates');
  if (result.status === 'candidates')
    assert.deepEqual(result.candidates[0]?.sources, [
      { from: 5, to: 10 },
      { from: 0, to: 5 },
    ]);
  const long = 'あ'.repeat(100_000);
  assert.deepEqual(lookupWorkCompletion(long, long.length, long.length), { status: 'not-applicable', reason: 'too-long' });
});

test('registered readings join the ruby: exact before prefix, registered first, one entry per spelling and reading', () => {
  for (const { id, source, selection, registered, expected } of fixture.registeredCases) {
    const result = lookupWorkCompletion(source, selection.anchor, selection.head, registered);
    assert.equal(result.status, 'candidates', id);
    if (result.status !== 'candidates') continue;
    assert.deepEqual(
      result.candidates.map(({ text, reading, kind, sources, entryIds }) => ({
        text,
        reading,
        ...(kind ? { kind } : {}),
        ruby: sources.length,
        entries: entryIds,
      })),
      expected,
      id,
    );
  }
});
