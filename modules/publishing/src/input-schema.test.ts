import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublishingActions } from './actions.js';

const actions = createPublishingActions();
function parse(id: string, value: unknown): unknown {
  const found = actions.find(item => item.id === id);
  assert.ok(found, `missing action ${id}`);
  return found.inputSchema.parse(value);
}
function rejects(id: string, value: unknown, message: string): void {
  assert.throws(() => parse(id, value), { message });
}

test('every publishing action rejects a non-object input', () => {
  for (const item of actions)
    for (const bad of [null, 'x', 1, []]) assert.throws(() => item.inputSchema.parse(bad), { message: 'input must be an object' });
});

test('export scope and id are bound together', () => {
  const id = 'publishing.export.vertical-print';
  assert.deepEqual(parse(id, { scope: 'all' }), { scope: 'all' });
  assert.deepEqual(parse(id, { scope: 'volume', id: 'v1' }), { scope: 'volume', id: 'v1' });
  for (const scope of ['book', undefined, 5]) rejects(id, { scope }, 'scope must be all, volume, or chapter');
  for (const bad of [{ scope: 'volume' }, { scope: 'chapter', id: ' ' }]) rejects(id, bad, 'A volume or chapter ID is required');
  rejects(id, { scope: 'volume', id: 5 }, 'id must be a string');
});

test('plaintext export validates the dialect and markup options', () => {
  const id = 'publishing.export.plaintext';
  assert.deepEqual(parse(id, { scope: 'all' }), { scope: 'all', stripMarkup: false });
  assert.deepEqual(parse(id, { scope: 'all', dialect: 'narou' }), { scope: 'all', stripMarkup: false, dialect: 'narou' });
  assert.deepEqual(parse(id, { scope: 'all', stripMarkup: true }), { scope: 'all', stripMarkup: true });
  rejects(id, { scope: 'all', dialect: 'pixiv' }, 'dialect must be kakuyomu or narou');
  rejects(id, { scope: 'all', stripMarkup: 'yes' }, 'stripMarkup must be a boolean');
  rejects(id, { scope: 'all', stripMarkup: true, dialect: 'kakuyomu' }, 'stripMarkup and dialect are mutually exclusive');
});

test('epub export validates its optional strings and appendix flag', () => {
  const id = 'publishing.export.epub';
  assert.deepEqual(parse(id, { scope: 'all' }), { scope: 'all', includeBibleAppendix: false });
  assert.deepEqual(parse(id, { scope: 'all', coverPath: 'c.png', title: 't', subtitle: 's', includeBibleAppendix: true }), {
    scope: 'all',
    coverPath: 'c.png',
    title: 't',
    subtitle: 's',
    includeBibleAppendix: true,
  });
  rejects(id, { scope: 'all', coverPath: 5 }, 'coverPath must be a string');
  rejects(id, { scope: 'all', title: 5 }, 'title must be a string');
  rejects(id, { scope: 'all', subtitle: 5 }, 'subtitle must be a string');
  rejects(id, { scope: 'all', includeBibleAppendix: 1 }, 'includeBibleAppendix must be a boolean');
});

test('episode and share inputs are validated field by field', () => {
  rejects('publishing.episodes.propose', {}, 'episodes must be an array');
  assert.deepEqual(parse('publishing.episodes.propose', { episodes: [] }), { episodes: [] });

  const create = 'publishing.shares.create';
  assert.deepEqual(parse(create, { kind: 'scene', id: 's1' }), { scope: { kind: 'scene', id: 's1' } });
  assert.deepEqual(parse(create, { kind: 'volume', id: 'v', label: 'L', expiresInHours: '12' }), {
    scope: { kind: 'volume', id: 'v' },
    label: 'L',
    expiresInHours: 12,
  });
  rejects(create, { kind: 'book', id: 'x' }, 'kind must be volume, chapter, or scene');
  rejects(create, { kind: 'scene' }, 'id must be a string');
  rejects(create, { kind: 'scene', id: ' ' }, 'A share scope ID is required');
  rejects(create, { kind: 'scene', id: 's', label: 5 }, 'label must be a string');
  rejects(create, { kind: 'scene', id: 's', expiresInHours: 'soon' }, 'expiresInHours must be a number');
  rejects(create, { kind: 'scene', id: 's', expiresInHours: Number.POSITIVE_INFINITY }, 'expiresInHours must be a number');

  assert.deepEqual(parse('publishing.shares.revoke', { id: 'g' }), { id: 'g' });
  rejects('publishing.shares.revoke', { id: ' ' }, 'A share grant ID is required');
  rejects('publishing.shares.revoke', {}, 'id must be a string');
});
