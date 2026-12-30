import assert from 'node:assert/strict';
import test from 'node:test';
import { type SubjectVisit, soleKnowledgeSubject, soleStorySubject, subjectCategory, visitSubject } from './subject.js';

const visit = (id: string): SubjectVisit => ({ subject: { kind: 'knowledge', id }, tab: 'relations' });

test('Knowledge and Story types of one sort share a category', () => {
  assert.equal(subjectCategory('character'), subjectCategory('person'));
  assert.equal(subjectCategory('faction'), 'organization');
  assert.equal(subjectCategory('custom'), 'custom');
});

test('the history keeps the subject and tab that were left, and ignores reopening the shown one', () => {
  assert.deepEqual(visitSubject([], visit('a'), { kind: 'story', id: 'a' }), [visit('a')]);
  assert.deepEqual(visitSubject([], visit('a'), { kind: 'knowledge', id: 'a' }), []);
  assert.deepEqual(visitSubject([], null, { kind: 'knowledge', id: 'a' }), []);
});

test('Knowledge and Story are one subject only through a single association seen from both sides', () => {
  const link = (knowledgeId: string, storyEntityIds: string[]) => ({ knowledgeId, name: '同じ名前', storyEntityIds });
  const all = (...links: ReturnType<typeof link>[]) => ({ links, complete: true });
  const one = all(link('k1', ['e1']), link('k2', []));
  assert.equal(soleKnowledgeSubject(one, 'e1'), 'k1');
  assert.equal(soleStorySubject(one, 'k1'), 'e1');
  const shared = all(link('k1', ['e1']), link('k2', ['e1']));
  assert.equal(soleKnowledgeSubject(shared, 'e1'), null);
  assert.equal(soleStorySubject(shared, 'k1'), null);
  const several = all(link('k1', ['e1', 'e2']));
  assert.equal(soleKnowledgeSubject(several, 'e1'), null);
  assert.equal(soleStorySubject(several, 'k1'), null);
  const incomplete = { ...one, complete: false };
  assert.equal(soleKnowledgeSubject(incomplete, 'e1'), null);
  assert.equal(soleStorySubject(incomplete, 'k1'), null);
});
