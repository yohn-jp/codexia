import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModule } from './index.js';

const { actions } = await createModule({} as never);

function parse(id: string, value: unknown): unknown {
  const found = actions.find(item => item.id === id);
  assert.ok(found, `missing action ${id}`);
  return found.inputSchema.parse(value);
}
function rejects(id: string, value: unknown, message: string): void {
  assert.throws(
    () => parse(id, value),
    (error: unknown) => {
      assert.ok(error instanceof TypeError, String(error));
      assert.equal(error.message, message);
      return true;
    },
    `${id} ${JSON.stringify(value).slice(0, 80)}`,
  );
}

const sceneMessage = 'sceneId must be a non-empty string of at most 256 characters';

test('every speaker action rejects a non-object input', () => {
  for (const item of actions) for (const bad of [null, 'x', 1, []]) rejects(item.id, bad, 'input must be an object');
});

test('scene scoped inputs require a bounded scene ID and optional bounded text', () => {
  for (const id of ['speaker.attribute', 'speaker.voice.check', 'speaker.override', 'speaker.count.update']) {
    for (const sceneId of [undefined, 1, '', '  ', 'x'.repeat(257)]) {
      rejects(id, { sceneId, sentenceIndex: 1, dialogueText: 'x', speakerEntityId: null, speakerCount: null }, sceneMessage);
    }
  }
  for (const id of ['speaker.attribute', 'speaker.voice.check']) {
    rejects(id, { sceneId: 's', text: 1 }, 'text must be at most 500000 characters');
    rejects(id, { sceneId: 's', text: 'x'.repeat(500_001) }, 'text must be at most 500000 characters');
    assert.deepEqual(parse(id, { sceneId: 's' }), { sceneId: 's' });
    assert.deepEqual(parse(id, { sceneId: 's', text: 'x' }), { sceneId: 's', text: 'x' });
  }
});

test('dialogue listing bounds the character, scene, limit and confidence', () => {
  const id = 'speaker.dialogue.list';
  const characterMessage = 'characterId must be a non-empty string of at most 256 characters';
  for (const characterId of [undefined, 1, '', '  ', 'x'.repeat(257)]) rejects(id, { characterId }, characterMessage);
  for (const sceneId of [1, '', '  ', 'x'.repeat(257)]) rejects(id, { characterId: 'c', sceneId }, sceneMessage);
  const limitMessage = 'limit must be an integer between 1 and 2000';
  for (const limit of [0, -1, 1.5, 2001, '5', null, Number.NaN]) rejects(id, { characterId: 'c', limit }, limitMessage);
  for (const minConfidence of ['medium', 1, null]) rejects(id, { characterId: 'c', minConfidence }, 'minConfidence must be high or low');
  assert.deepEqual(parse(id, { characterId: 'c' }), { characterId: 'c', limit: 20, minConfidence: 'low' });
  assert.deepEqual(parse(id, { characterId: 'c', sceneId: 's', limit: 2000, minConfidence: 'high' }), {
    characterId: 'c',
    sceneId: 's',
    limit: 2000,
    minConfidence: 'high',
  });
  parse(id, { characterId: 'c', limit: 1 });
});

test('speaker overrides require a positive sentence, bounded dialogue and a speaker or null', () => {
  const id = 'speaker.override';
  const ok = { sceneId: 's', sentenceIndex: 1, dialogueText: 'x', speakerEntityId: 'c' };
  parse(id, ok);
  parse(id, { ...ok, speakerEntityId: null });
  const index = 'sentenceIndex must be a positive integer';
  for (const sentenceIndex of [undefined, 0, -1, 1.5, '1']) rejects(id, { ...ok, sentenceIndex }, index);
  const text = 'dialogueText must be a string of at most 5000 characters';
  for (const dialogueText of [undefined, 1, 'x'.repeat(5001)]) rejects(id, { ...ok, dialogueText }, text);
  parse(id, { ...ok, dialogueText: 'x'.repeat(5000) });
  const speaker = 'speakerEntityId must be a character ID or null';
  for (const speakerEntityId of [undefined, 1, 'x'.repeat(257)]) rejects(id, { ...ok, speakerEntityId }, speaker);
  parse(id, { ...ok, speakerEntityId: 'x'.repeat(256) });
  rejects(id, { ...ok, correction: 1 }, 'correction must be an object');
  rejects(id, { ...ok, correction: { label: 'other' } }, 'correction.label must be direct or propagated');
  assert.deepEqual(parse(id, { ...ok, correction: { label: 'direct' } }), { ...ok, correction: { label: 'direct' } });
  assert.deepEqual(parse(id, { ...ok, correction: { label: 'propagated' } }), { ...ok, correction: { label: 'propagated' } });
});

test('speaker count updates accept only a positive bounded integer or null', () => {
  const id = 'speaker.count.update';
  const message = 'speakerCount must be a positive integer or null';
  for (const speakerCount of [undefined, 0, -1, 1.5, 1001, '2', Number.NaN]) rejects(id, { sceneId: 's', speakerCount }, message);
  assert.deepEqual(parse(id, { sceneId: 's', speakerCount: null }), { sceneId: 's', speakerCount: null });
  assert.deepEqual(parse(id, { sceneId: 's', speakerCount: 1 }), { sceneId: 's', speakerCount: 1 });
  assert.deepEqual(parse(id, { sceneId: 's', speakerCount: 1000 }), { sceneId: 's', speakerCount: 1000 });
});

test('evaluation and retraining inputs reject unsupported switches and unbounded holdouts', () => {
  rejects('speaker.evaluation.run', { writeGates: 'yes' }, 'writeGates must be boolean');
  assert.deepEqual(parse('speaker.evaluation.run', {}), { writeGates: false });
  assert.deepEqual(parse('speaker.evaluation.run', { writeGates: true }), { writeGates: true });
  const id = 'speaker.retraining.run';
  rejects(id, { forceWrite: true }, 'forceWrite is not supported; adoption requires the held-out improvement gate');
  rejects(id, { forceWrite: false }, 'forceWrite is not supported; adoption requires the held-out improvement gate');
  rejects(id, { dryRun: 'yes' }, 'dryRun must be boolean');
  const holdout = 'holdoutSceneIds must be a bounded string array';
  for (const holdoutSceneIds of ['x', [1], [''], ['  '], ['x'.repeat(257)], Array.from({ length: 501 }, (_, i) => `s${i}`)]) {
    rejects(id, { holdoutSceneIds }, holdout);
  }
  assert.deepEqual(parse(id, {}), { dryRun: false });
  assert.deepEqual(parse(id, { dryRun: true, holdoutSceneIds: ['a', 'a', 'b'] }), { holdoutSceneIds: ['a', 'b'], dryRun: true });
  parse(id, { holdoutSceneIds: Array.from({ length: 500 }, (_, i) => `s${i}`) });
});
