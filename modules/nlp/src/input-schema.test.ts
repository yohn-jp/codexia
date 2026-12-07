import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModule } from './index.js';

const definition = await createModule({} as never);
const actions = definition.actions;
function parse(id: string, value: unknown): unknown {
  const found = actions.find(item => item.id === id);
  assert.ok(found, `missing action ${id}`);
  return found.inputSchema.parse(value);
}
function rejects(id: string, value: unknown, message: string | RegExp): void {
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

test('every NLP action rejects a non-object input', () => {
  for (const item of actions) for (const bad of [null, 'x', 1, []]) rejects(item.id, bad, /must be an object/);
});

test('analyze and countTokens bound their text and model inputs', () => {
  assert.deepEqual(parse('nlp.analyze', { text: '' }), { text: '' });
  for (const text of [undefined, 5, 'x'.repeat(1_000_001)])
    rejects('nlp.analyze', { text }, 'text must be a string of at most 1000000 characters');
  assert.deepEqual(parse('nlp.countTokens', { texts: ['a'] }), { texts: ['a'] });
  assert.deepEqual(parse('nlp.countTokens', { texts: ['a'], modelId: ' org/model ' }), { texts: ['a'], modelId: 'org/model' });
  rejects('nlp.countTokens', { texts: [] }, /texts must contain between 1 and 128 strings/);
  rejects('nlp.countTokens', { texts: [5] }, 'texts must contain only strings');
  for (const modelId of [5, '../escape', 'x'.repeat(129), '']) {
    rejects('nlp.countTokens', { texts: ['a'], modelId }, 'modelId must be a safe Hugging Face model identifier of at most 128 characters');
  }
});

test('term variants, dictionary and ignore inputs are validated', () => {
  const variants = 'nlp.termVariants';
  assert.deepEqual(parse(variants, { candidates: [{ term: 'a', count: 1 }], knownTerms: ['b'] }), {
    candidates: [{ term: 'a', count: 1 }],
    knownTerms: ['b'],
  });
  for (const candidates of ['x', [null], [{ term: 5, count: 1 }], [{ term: 'a', count: '1' }]]) {
    rejects(variants, { candidates, knownTerms: [] }, /candidates/);
  }
  rejects(variants, { candidates: [], knownTerms: 'x' }, 'knownTerms must be a string array');
  rejects(variants, { candidates: [], knownTerms: [5] }, 'knownTerms must be a string array');

  assert.deepEqual(parse('nlp.dictionary', { term: 'a' }), { term: 'a' });
  rejects('nlp.dictionary', { term: 5 }, 'term must be a string');

  const ignore = 'nlp.ignoreCandidates';
  assert.deepEqual(parse(ignore, { terms: [' a ', 'a', 'b'] }), { terms: ['a', 'b'] });
  for (const terms of [[], 'x', [' '], [5], ['x'.repeat(257)]]) rejects(ignore, { terms }, 'terms must be a non-empty string array');
});

test('synonym groups require bounded words, a known context and a valid merge index', () => {
  const save = 'nlp.saveSynonymGroup';
  assert.deepEqual(parse(save, { words: [' a ', 'b', 'a'] }), { words: ['a', 'b'], context: undefined, mergeGroupIndex: undefined });
  assert.deepEqual(parse(save, { words: ['a'], context: 'negative', mergeGroupIndex: 0 }), {
    words: ['a'],
    context: 'negative',
    mergeGroupIndex: 0,
  });
  for (const words of [[], 'x', [' '], [5], ['x'.repeat(129)]])
    rejects(save, { words }, 'words must contain at least one non-empty string');
  rejects(save, { words: ['a'], context: 'neutral' }, 'context must be negative or positive');
  for (const mergeGroupIndex of [-1, 1.5, '0'])
    rejects(save, { words: ['a'], mergeGroupIndex }, 'mergeGroupIndex must be a non-negative integer');
});

test('external consent accepts only known external feature flags as booleans', () => {
  const update = 'nlp.updateExternalConsent';
  assert.deepEqual(parse(update, { externalEnabled: { 'setting-qa': true } }), { externalEnabled: { 'setting-qa': true } });
  assert.deepEqual(parse(update, { externalEnabled: {} }), { externalEnabled: {} });
  rejects(update, { externalEnabled: { 'unknown-feature': true } }, 'externalEnabled contains an unsupported feature flag');
  rejects(update, { externalEnabled: { 'setting-qa': 'yes' } }, 'externalEnabled contains an unsupported feature flag');
  rejects(update, { externalEnabled: 'x' }, 'externalEnabled must be an object');
  rejects(update, {}, 'externalEnabled must be an object');
});
