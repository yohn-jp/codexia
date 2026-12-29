import assert from 'node:assert/strict';
import test from 'node:test';
import { createVocabularyWrites, draftAfterSave, vocabularyDraft } from './useVocabulary';

test('a late reply neither clears a newer draft nor belongs to a later visit, and is not sent twice', () => {
  const writes = createVocabularyWrites();
  const first = writes.begin('save A');
  assert.ok(first);
  assert.equal(writes.begin('save A'), null, 'a running request is not sent again');
  writes.leave();
  writes.leave();
  assert.equal(first.isCurrentVisit(), false, 'returning to the same work is another visit');
  assert.equal(writes.begin('save A'), null, 'it is still running after the return');
  first.finish(false);
  const retry = writes.begin('save A');
  assert.equal(retry?.key, first.key, 'a retry of a lost reply keeps its key');
  retry?.finish(true);
  assert.notEqual(writes.begin('save A')?.key, first.key);

  const saved = { expression: 'A', rating: '' as const, memo: '' };
  assert.equal(draftAfterSave(saved, saved).expression, '');
  const edited = { ...saved, expression: 'B' };
  assert.equal(draftAfterSave(edited, saved), edited);
});

test('a selection is never cut to the limit and only a manuscript can be its source', () => {
  const document = { documentId: 'd', revisionId: 'r', title: 't', kind: 'scene', unsaved: false };
  const select = (text: string, kind = 'scene') => vocabularyDraft({ from: 0, to: text.length, text }, { ...document, kind });
  assert.ok(select('😀'.repeat(1000)).source, 'the limit counts code points');
  const long = select('a'.repeat(1001));
  assert.equal(long.expression.length, 1001);
  assert.equal(long.source, undefined);
  assert.equal(select('a', 'note').source, undefined);
});
