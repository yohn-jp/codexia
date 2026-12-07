import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSearchActions } from './actions.js';
import { SnapshotIndexCache } from './index-cache.js';

const actions = createSearchActions({} as never, new SnapshotIndexCache());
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

test('every search action rejects a non-object input', () => {
  for (const item of actions) for (const bad of [null, 'x', 1, []]) rejects(item.id, bad, /must be an object/);
});

test('search query input is validated field by field and normalized', () => {
  const id = 'search.query';
  assert.deepEqual(parse(id, { query: ' 港 ' }), { query: '港', mode: 'fulltext', limit: 20, useNlp: false, includeSemantic: false });
  assert.deepEqual(parse(id, { query: 'a', mode: 'prefix', limit: 100, scope: ' manuscript ', useNlp: true, includeSemantic: true }), {
    query: 'a',
    mode: 'prefix',
    limit: 100,
    scope: 'manuscript',
    useNlp: true,
    includeSemantic: true,
  });
  for (const query of [undefined, 5, ' ', 'x'.repeat(513)]) rejects(id, { query }, 'query must contain 1 to 512 characters');
  assert.equal((parse(id, { query: 'x'.repeat(512) }) as { query: string }).query.length, 512);
  rejects(id, { query: 'a', mode: 'regex' }, 'mode must be fulltext, exact, or prefix');
  for (const limit of [0, 101, 1.5, '5']) rejects(id, { query: 'a', limit }, 'limit must be between 1 and 100');
  for (const scope of [5, 'x'.repeat(1025)])
    rejects(id, { query: 'a', scope }, /scope must be a repository path of at most 1024 characters/);
  assert.throws(() => parse(id, { query: 'a', scope: '../x' }), { name: 'ContractError' });
  rejects(id, { query: 'a', useNlp: 'yes' }, 'useNlp must be a boolean');
  rejects(id, { query: 'a', includeSemantic: 1 }, 'includeSemantic must be a boolean');
});

test('term resolve, propose, link and remove inputs are bounded', () => {
  rejects('search.terms.resolve', { text: 'x'.repeat(24001) }, 'text must be at most 24000 UTF-16 code units');
  rejects('search.terms.resolve', { text: 5 }, 'text must be at most 24000 UTF-16 code units');
  assert.deepEqual(parse('search.terms.resolve', { text: '' }), { text: '' });

  const id = 'search.terms.propose';
  const ok = { canonical: ' Blue Harbor ', targetPath: 'manuscript/a.md' };
  assert.deepEqual(parse(id, ok), { canonical: 'Blue Harbor', aliases: [], targetPath: 'manuscript/a.md' });
  assert.deepEqual(parse(id, { ...ok, id: 'term_1', aliases: ['h'] }), {
    id: 'term_1',
    canonical: 'Blue Harbor',
    aliases: ['h'],
    targetPath: 'manuscript/a.md',
  });
  for (const bad of ['bad id', 5, '', 'x'.repeat(97)]) rejects(id, { ...ok, id: bad }, 'id is invalid');
  for (const canonical of [undefined, ' ', 'x'.repeat(257)])
    rejects(id, { ...ok, canonical }, 'canonical must contain 1 to 256 characters');
  for (const aliases of ['x', Array.from({ length: 33 }, () => 'a'), [' '], [5], ['x'.repeat(257)]]) {
    rejects(id, { ...ok, aliases }, 'aliases must contain at most 32 non-empty strings of at most 256 characters');
  }
  rejects(id, { canonical: 'a' }, 'targetPath is required');
  assert.throws(() => parse(id, { ...ok, targetPath: '../x' }), { name: 'ContractError' });

  const link = 'search.terms.linkKnowledge';
  assert.deepEqual(parse(link, { knowledgeId: 'k', targetPath: 'manuscript/a.md' }), { knowledgeId: 'k', targetPath: 'manuscript/a.md' });
  rejects(link, { targetPath: 'manuscript/a.md' }, 'Knowledge ID and target path required');
  rejects(link, { knowledgeId: 'k' }, 'Knowledge ID and target path required');
  assert.throws(() => parse(link, { knowledgeId: 'k', targetPath: '../x' }), { name: 'ContractError' });

  const remove = 'search.terms.remove';
  assert.deepEqual(parse(remove, { id: 'term-1' }), { id: 'term-1' });
  for (const bad of [undefined, 'bad id', '', 'x'.repeat(97)]) rejects(remove, { id: bad }, 'id is invalid');
});
