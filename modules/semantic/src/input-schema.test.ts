import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSemanticActions } from './actions.js';

const actions = createSemanticActions({} as never);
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

const candidate = { term: 'harbor', reading: null, sourceEntityIds: ['e1'], occurrenceCount: 2 };

test('every semantic action rejects a non-object input', () => {
  for (const item of actions) for (const bad of [null, 'x', 1, []]) rejects(item.id, bad, /must be an object/);
});

test('semantic search input is validated field by field', () => {
  const id = 'semantic.search';
  assert.deepEqual(parse(id, { query: '' }), { query: '', mode: 'scene', limit: 20 });
  assert.deepEqual(parse(id, { query: 'q', mode: 'expression', limit: 1, scope: ' manuscript ', rerank: false, taskId: 't_1' }), {
    query: 'q',
    mode: 'expression',
    limit: 1,
    scope: 'manuscript',
    rerank: false,
    taskId: 't_1',
  });
  for (const query of [undefined, 5, 'x'.repeat(8193)]) rejects(id, { query }, /query must be at most 8192 characters/);
  rejects(id, { query: 'q', mode: 'word' }, 'mode must be scene, sentence, or expression');
  for (const limit of [0, 101, 1.5, '3']) rejects(id, { query: 'q', limit }, 'limit must be between 1 and 100');
  rejects(id, { query: 'q', scope: 5 }, 'scope must be a repository path');
  assert.throws(() => parse(id, { query: 'q', scope: '../x' }), { name: 'ContractError' });
  rejects(id, { query: 'q', rerank: 'yes' }, 'rerank must be a boolean');
  for (const taskId of ['', 'bad id', 5, 'x'.repeat(129)])
    rejects(id, { query: 'q', taskId }, 'taskId must be 1 to 128 letters, numbers, underscores, or hyphens');
});

test('task, rebuild, cluster, dismissal and settings inputs are bounded', () => {
  rejects('semantic.task.cancel', { taskId: 'bad id' }, /taskId must be 1 to 128 letters/);
  rejects('semantic.task.cancel', {}, /taskId must be 1 to 128 letters/);
  assert.deepEqual(parse('semantic.task.cancel', { taskId: 't' }), { taskId: 't' });
  assert.deepEqual(parse('semantic.index.rebuild', { taskId: 't' }), { taskId: 't' });
  assert.match((parse('semantic.index.rebuild', {}) as { taskId: string }).taskId, /^[0-9a-f-]{36}$/);
  rejects('semantic.index.rebuild', { taskId: '!' }, /taskId must be 1 to 128 letters/);

  const clusters = 'semantic.terms.clusters';
  assert.deepEqual(parse(clusters, {}), { useEmbedding: false });
  assert.deepEqual(parse(clusters, { useEmbedding: true, taskId: 't', candidates: [{ ...candidate, reading: 'r' }] }), {
    candidates: [{ ...candidate, reading: 'r' }],
    useEmbedding: true,
    taskId: 't',
  });
  rejects(clusters, { useEmbedding: 'yes' }, 'useEmbedding must be a boolean');
  rejects(clusters, { candidates: 'x' }, /candidates must contain at most \d+ entries/);
  rejects(clusters, { candidates: Array.from({ length: 100000 }, () => candidate) }, /candidates must contain at most \d+ entries/);
  rejects(clusters, { candidates: [null] }, 'candidates[0] must be an object');
  for (const bad of [
    { ...candidate, term: ' ' },
    { ...candidate, term: 'x'.repeat(257) },
    { ...candidate, reading: 5 },
    { ...candidate, sourceEntityIds: 'e' },
    { ...candidate, sourceEntityIds: [5] },
    { ...candidate, occurrenceCount: -1 },
    { ...candidate, occurrenceCount: 1.5 },
  ])
    rejects(clusters, { candidates: [candidate, bad] }, 'candidates[1] has an invalid source term record');
  rejects(clusters, { taskId: '!' }, /taskId must be 1 to 128 letters/);

  const dismiss = 'semantic.contradictions.dismiss';
  assert.deepEqual(parse(dismiss, { candidateId: ' c ' }), { candidateId: 'c' });
  for (const candidateId of [undefined, ' ', 'x'.repeat(1025)])
    rejects(dismiss, { candidateId }, 'candidateId must be a non-empty string of at most 1024 characters');

  assert.deepEqual(parse('semantic.settings.update', { rerankerEnabled: false }), { rerankerEnabled: false });
  rejects('semantic.settings.update', { rerankerEnabled: 'on' }, 'rerankerEnabled must be a boolean');
});
