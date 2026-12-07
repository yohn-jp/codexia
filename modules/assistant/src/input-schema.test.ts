import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantActions } from './actions.js';

const actions = createAssistantActions();
function parse(id: string, value: unknown): unknown {
  const found = actions.find(item => item.id === id);
  assert.ok(found, `missing action ${id}`);
  return found.inputSchema.parse(value);
}
function rejects(id: string, value: unknown, message: RegExp | string): void {
  assert.throws(
    () => parse(id, value),
    (error: unknown) => {
      assert.ok(error instanceof TypeError, String(error));
      if (typeof message === 'string') assert.equal(error.message, message);
      else assert.match(error.message, message);
      return true;
    },
  );
}

test('every action rejects a non-object input as a TypeError', () => {
  for (const item of actions) {
    for (const bad of [null, 'x', 5, []]) rejects(item.id, bad, /must be an object/);
  }
});

test('context preview requires a scene, a known scope, a character for that scope and a bounded budget', () => {
  const id = 'assistant.context.preview';
  assert.deepEqual(parse(id, { sceneId: 's', scope: 'author' }), { sceneId: 's', scope: 'author', budget: 12000 });
  assert.deepEqual(parse(id, { sceneId: 's', scope: 'character', characterId: 'c', budget: 128 }), {
    sceneId: 's',
    scope: 'character',
    characterId: 'c',
    budget: 128,
  });
  rejects(id, { scope: 'author' }, /sceneId must be a non-empty string of at most 256 characters/);
  rejects(id, { sceneId: 's'.repeat(257), scope: 'author' }, /sceneId must be a non-empty string/);
  rejects(id, { sceneId: ' ', scope: 'author' }, /sceneId must be a non-empty string/);
  rejects(id, { sceneId: 's', scope: 'everyone' }, 'Invalid context scope');
  rejects(id, { sceneId: 's', scope: 'character' }, /characterId must be a non-empty string/);
  for (const budget of [127, 200001, 1.5, '1000', Number.NaN])
    rejects(id, { sceneId: 's', scope: 'reader', budget }, 'Invalid context budget');
  assert.equal((parse(id, { sceneId: 's', scope: 'reader', budget: 200000 }) as { budget: number }).budget, 200000);
});

test('shared context prompt preview validates scope, purpose, question and token budget', () => {
  const id = 'assistant.context.prompt.preview';
  const base = { sceneId: 's', scope: 'author', purpose: 'setting-qa', question: 'q' };
  assert.equal((parse(id, base) as { maxTokens: number }).maxTokens, 4096);
  rejects(id, { ...base, scope: 'x' }, 'Invalid context scope');
  rejects(id, { ...base, scope: 'character' }, /characterId must be a non-empty string/);
  rejects(id, { ...base, purpose: 'other' }, 'Invalid context purpose');
  rejects(id, { ...base, question: '' }, /question must be a non-empty string of at most 4000 characters/);
  for (const maxTokens of [511, 32769, 1.5, '1024']) rejects(id, { ...base, maxTokens }, 'Invalid token budget');
  assert.equal((parse(id, { ...base, maxTokens: 32768 }) as { maxTokens: number }).maxTokens, 32768);
});

test('rewrite inputs bound the selection, the sentence index and the instruction', () => {
  const id = 'assistant.rewrite';
  assert.deepEqual(parse(id, { sceneId: 's', selectedText: 't' }), { sceneId: 's', selectedText: 't' });
  assert.deepEqual(parse(id, { sceneId: 's', sentenceIndex: 0, instruction: 'i' }), { sceneId: 's', sentenceIndex: 0, instruction: 'i' });
  rejects(id, { sceneId: 's' }, 'selectedText or sentenceIndex is required');
  for (const sentenceIndex of [-1, 1.5, 100001, '1'])
    rejects(id, { sceneId: 's', sentenceIndex }, /sentenceIndex must be a bounded zero-based/);
  rejects(id, { sceneId: 's', selectedText: 'x'.repeat(20001) }, /selectedText must be a non-empty string of at most 20000/);
  rejects(id, { sceneId: 's', selectedText: 't', instruction: 'x'.repeat(4001) }, /instruction must be a non-empty string of at most 4000/);
  rejects(id, { selectedText: 't' }, /sceneId must be a non-empty string/);

  const propose = 'assistant.rewrite.propose';
  const ok = { sceneId: 's', selectedText: 'a', replacementText: 'b' };
  assert.deepEqual(parse(propose, { ...ok, sentenceIndex: 2 }), { ...ok, sentenceIndex: 2 });
  rejects(propose, { ...ok, sentenceIndex: -1 }, /sentenceIndex must be a bounded zero-based/);
  rejects(propose, { ...ok, replacementText: '' }, /replacementText must be a non-empty string/);
  rejects(propose, { ...ok, selectedText: ' ' }, /selectedText must be a non-empty string/);
});

test('aspect review, scene and chapter previews bind their identifiers', () => {
  rejects(
    'assistant.aspect.review',
    { chapterId: 'c', aspects: Array.from({ length: 101 }, () => 'x') },
    'aspects must contain at most 100 entries',
  );
  rejects('assistant.aspect.review', { aspects: [] }, /chapterId must be a non-empty string/);
  rejects('assistant.aspect.review.preview', { chapterId: '' }, /chapterId must be a non-empty string/);
  rejects('assistant.summary.scene.preview', { chapterId: 'c' }, /sceneId must be a non-empty string/);
  rejects('assistant.summary.chapter.preview', { sceneId: 's' }, /chapterId must be a non-empty string/);
  rejects('assistant.reader.reaction.preview', { sceneId: 's' }, /chapterId must be a non-empty string/);
  assert.deepEqual(parse('assistant.summary.scene.preview', { sceneId: 's' }), { id: 's' });
  assert.deepEqual(parse('assistant.qa.preview', {}), {});
  assert.deepEqual(parse('assistant.qa.preview', { sceneId: 's' }), { sceneId: 's' });
  rejects('assistant.qa.preview', { sceneId: ' ' }, /sceneId must be a non-empty string/);
});

test('synonym, sandbox zukan and dialogue previews validate their structure', () => {
  const synonyms = 'assistant.synonyms.preview';
  assert.deepEqual(parse(synonyms, { original: 'a', sentence: 'an a', reason: 'r' }), { original: 'a', sentence: 'an a', reason: 'r' });
  rejects(synonyms, { original: 'a', sentence: 'bc' }, 'sentence must contain original');
  rejects(synonyms, { original: 'a'.repeat(257), sentence: 'a' }, /original must be a non-empty string/);
  rejects(synonyms, { original: 'a', sentence: 'a'.repeat(8001) }, /sentence must be a non-empty string/);
  rejects(synonyms, { original: 'a', sentence: 'a', reason: 'r'.repeat(513) }, /reason must be a non-empty string/);

  const zukan = 'assistant.zukan.sandbox.preview';
  assert.deepEqual(parse(zukan, { sketchId: 'k', turnRange: { start: 0, end: 0 } }), { sketchId: 'k', turnRange: { start: 0, end: 0 } });
  for (const turnRange of [{ start: -1, end: 1 }, { start: 2, end: 1 }, { start: 0.5, end: 1 }, { start: 0, end: 1.5 }, { start: 0 }]) {
    rejects(zukan, { sketchId: 'k', turnRange }, 'turnRange must contain a valid zero-based inclusive start and end');
  }
  rejects(zukan, { sketchId: 'k', turnRange: 'x' }, 'turnRange must be an object');
  rejects(zukan, { turnRange: { start: 0, end: 1 } }, /sketchId must be a non-empty string/);

  const topics = 'assistant.dialogue.topics.preview';
  assert.deepEqual(parse(topics, { participantEntityIds: ['a', 'b', 'a'] }), { participantEntityIds: ['a', 'b'] });
  for (const ids of [['a'], Array.from({ length: 9 }, (_, index) => `p${index}`), ['a', ''], ['a', 5], 'ab']) {
    rejects(topics, { participantEntityIds: ids }, /participantEntityIds must contain two to eight/);
  }
});
