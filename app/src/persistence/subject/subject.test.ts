import assert from 'node:assert/strict';
import test from 'node:test';
import { type SubjectVisit, soleKnowledgeSubject, subjectCategory, visitSubject } from './subject.js';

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

test('a Story entity is one subject with Knowledge only through a single explicit association', () => {
  const link = (knowledgeId: string, storyEntityIds: string[]) => ({ knowledgeId, name: '同じ名前', storyEntityIds });
  assert.equal(soleKnowledgeSubject([link('k1', ['e1']), link('k2', [])], 'e1'), 'k1');
  assert.equal(soleKnowledgeSubject([link('k1', ['e1']), link('k2', ['e1'])], 'e1'), null);
  assert.equal(soleKnowledgeSubject([link('k1', ['e1', 'e2'])], 'e1'), null);
  assert.equal(soleKnowledgeSubject([link('k1', [])], 'e1'), null);
});
