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

const snapshot = { projectId: 'p', projectVersion: 3 };
const draft = {
  sceneId: 's',
  documentPath: 'manuscript/a.md',
  documentRevision: null,
  sceneRevision: 'r',
  text: 't',
  snapshot,
  baseSnapshot: snapshot,
  baseSceneRevision: null,
};

test('dialogue turn inputs choose exactly one of a speaker or a line count within the selected participants', () => {
  const single = 'assistant.dialogue.turn.preview';
  const bulk = 'assistant.dialogue.turns.preview';
  const base = { participantEntityIds: ['a', 'b', 'a'] };
  assert.deepEqual(parse(single, { ...base, speakerEntityId: 'a' }), {
    participantEntityIds: ['a', 'b'],
    precedingLines: [],
    speakerEntityId: 'a',
  });
  assert.deepEqual(
    parse(bulk, {
      ...base,
      lineCount: 30,
      sketchId: 'k',
      topic: 't',
      situation: 's',
      precedingLines: [{ speakerEntityId: 'a', text: 'x' }],
    }),
    {
      participantEntityIds: ['a', 'b'],
      precedingLines: [{ speakerEntityId: 'a', text: 'x' }],
      lineCount: 30,
      sketchId: 'k',
      topic: 't',
      situation: 's',
    },
  );
  assert.deepEqual(parse(single, { participantEntityIds: ['a'], speakerEntityId: 'a' }), {
    participantEntityIds: ['a'],
    precedingLines: [],
    speakerEntityId: 'a',
  });
  for (const ids of [[], 'a', Array.from({ length: 9 }, (_, index) => `p${index}`), ['a', ''], ['a', 5], ['a', 'x'.repeat(257)]]) {
    rejects(single, { participantEntityIds: ids, speakerEntityId: 'a' }, 'participantEntityIds must contain one to eight entity IDs');
  }
  rejects(single, { ...base, speakerEntityId: 'a', precedingLines: 'x' }, 'precedingLines must contain at most 80 lines');
  rejects(
    single,
    { ...base, speakerEntityId: 'a', precedingLines: Array.from({ length: 81 }, () => ({ speakerEntityId: 'a', text: 'x' })) },
    'precedingLines must contain at most 80 lines',
  );
  rejects(single, { ...base, speakerEntityId: 'a', precedingLines: [null] }, 'precedingLines[0] must be an object');
  rejects(
    single,
    { ...base, speakerEntityId: 'a', precedingLines: [{ speakerEntityId: 'a', text: '' }] },
    /precedingLines\[0\]\.text must be a non-empty string of at most 2000/,
  );
  rejects(
    single,
    { ...base, speakerEntityId: 'a', precedingLines: [{ text: 'x' }] },
    /precedingLines\[0\]\.speakerEntityId must be a non-empty string/,
  );
  for (const lineCount of [0, 31, 1.5, '2']) rejects(bulk, { ...base, lineCount }, 'lineCount must be an integer from 1 to 30');
  rejects(single, base, 'choose exactly one of speakerEntityId or lineCount');
  rejects(single, { ...base, speakerEntityId: 'a', lineCount: 2 }, 'choose exactly one of speakerEntityId or lineCount');
  rejects(single, { ...base, speakerEntityId: 'ghost' }, 'speakerEntityId must be a selected participant');
  rejects(bulk, { participantEntityIds: ['a', 'a'], lineCount: 2 }, 'bulk dialogue requires at least two participants');
  rejects(single, { ...base, speakerEntityId: 'a', topic: 'x'.repeat(2001) }, /topic must be a non-empty string of at most 2000/);
  rejects(single, { ...base, speakerEntityId: 'a', situation: 'x'.repeat(4001) }, /situation must be a non-empty string of at most 4000/);
});

test('continuation preview bounds sentences, retrieval size, token budget and the editor draft', () => {
  const id = 'assistant.continuation.preview';
  assert.deepEqual(parse(id, {}), { k: 8 });
  assert.deepEqual(parse(id, { sceneId: 's', chapterId: 'c', recentSentences: [' a ', ' '], k: 0, tokenBudget: 200000 }), {
    sceneId: 's',
    chapterId: 'c',
    recentSentences: ['a'],
    k: 0,
    tokenBudget: 200000,
  });
  assert.equal((parse(id, { k: 40 }) as { k: number }).k, 40);
  for (const k of [-1, 41, 1.5, '8']) rejects(id, { k }, 'k must be between 0 and 40');
  for (const tokenBudget of [0, 200001, 1.5, '10']) rejects(id, { tokenBudget }, 'tokenBudget must be an integer between 1 and 200000');
  for (const recentSentences of ['x', Array.from({ length: 2001 }, () => 'a'), [5], ['x'.repeat(8001)]]) {
    rejects(id, { recentSentences }, 'recentSentences must be an array of up to 2000 bounded strings');
  }
  rejects(id, { editorDraft: draft }, 'sceneId is required when editorDraft is provided');
  const parsed = parse(id, { sceneId: 's', editorDraft: draft }) as { editorDraft: typeof draft };
  assert.deepEqual(parsed.editorDraft, draft);
});

test('editor drafts bind identity, revisions, text and the recorded remote base', () => {
  const id = 'assistant.continuation.preview';
  const check = (patch: Record<string, unknown>, message: string | RegExp) =>
    rejects(id, { sceneId: 's', editorDraft: { ...draft, ...patch } }, message);
  check({ snapshot: null }, 'editorDraft.snapshot must be an object');
  check({ baseSnapshot: 'x' }, 'editorDraft.baseSnapshot must be an object');
  check({ snapshot: { projectId: '', projectVersion: 3 } }, /editorDraft\.snapshot\.projectId must be a non-empty string/);
  for (const projectVersion of [-1, 1.5, '3']) {
    check({ snapshot: { projectId: 'p', projectVersion } }, 'editorDraft.snapshot.projectVersion must be a non-negative safe integer');
  }
  check({ sceneId: ' ' }, /editorDraft\.sceneId must be a non-empty string/);
  check({ documentPath: '' }, /editorDraft\.documentPath must be a non-empty string/);
  check({ documentPath: '../x.md' }, 'editorDraft.documentPath must be a safe project path');
  for (const documentRevision of ['', 5, 'x'.repeat(257), undefined]) {
    check({ documentRevision }, 'editorDraft.documentRevision must be null or a bounded revision string');
  }
  for (const baseSceneRevision of ['', 5, 'x'.repeat(257), undefined]) {
    check({ baseSceneRevision }, 'editorDraft.baseSceneRevision must be null or a bounded revision string');
  }
  for (const sceneRevision of [null, '', 5, 'x'.repeat(257)])
    check({ sceneRevision }, 'editorDraft.sceneRevision must be a bounded revision string');
  for (const text of [5, 'x'.repeat(256001)]) check({ text }, 'editorDraft.text must be a string of at most 256000 characters');
  assert.doesNotThrow(() =>
    parse(id, { sceneId: 's', editorDraft: { ...draft, documentRevision: 'd', baseSceneRevision: 'b', text: 'x'.repeat(256000) } }),
  );
  assert.throws(() => parse(id, { sceneId: 's', editorDraft: { ...draft, baseSnapshot: { projectId: 'p', projectVersion: 2 } } }), {
    code: 'assistant_editor_draft_stale',
  });
  assert.throws(() => parse(id, { sceneId: 's', editorDraft: { ...draft, baseSnapshot: { projectId: 'q', projectVersion: 3 } } }), {
    code: 'assistant_editor_draft_stale',
  });
});
