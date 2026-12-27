import assert from 'node:assert/strict';
import test from 'node:test';
import type { Document } from '@codexia/persistence-contracts';
import { documentPlaceNames, documentScopeOptions, outlineDropPlacement } from './outline-projection';

const document = (id: string, kind: string, title: string, parentId: string | null = null) =>
  ({ id, kind, title, parentId, projectId: 'project' }) as Document;

test('scope choices name each document by its place and number exact duplicates', () => {
  const options = documentScopeOptions([
    document('volume', 'volume', '第一巻'),
    document('one', 'scene', '港', 'volume'),
    document('two', 'scene', '港', 'volume'),
    document('note', 'note', '港'),
  ]);
  assert.deepEqual(options, [
    { id: 'volume', label: '第一巻（巻の本文のみ）' },
    { id: 'one', label: '港（シーン） — 第一巻 同名の1件目（目次順）' },
    { id: 'two', label: '港（シーン） — 第一巻 同名の2件目（目次順）' },
    { id: 'note', label: '港（ノート）' },
  ]);
});

test('outline insertion uses database sibling order rather than the filtered local child index', () => {
  const documents = [
    document('chapter', 'chapter', '章'),
    document('source', 'scene', '移動元'),
    document('a', 'scene', '先頭', 'chapter'),
    document('hidden', 'scene', '非表示', 'chapter'),
    document('b', 'scene', '末尾', 'chapter'),
  ];
  const children = [{ id: 'a' }, { id: 'b' }];
  assert.deepEqual(outlineDropPlacement(documents, 'source', 'chapter', children, 1), { parentId: 'chapter', position: 3 });
  assert.deepEqual(outlineDropPlacement(documents, 'source', 'chapter', [{ id: 'a' }], 1), { parentId: 'chapter', position: 2 });
  assert.deepEqual(outlineDropPlacement(documents, 'a', 'chapter', [{ id: 'a' }, { id: 'b' }], 1), { parentId: 'chapter', position: 2 });
  assert.deepEqual(outlineDropPlacement(documents, 'a', 'chapter', [], undefined), { parentId: 'chapter', position: 3 });
  assert.deepEqual(outlineDropPlacement(documents, 'b', 'chapter', children, 0), { parentId: 'chapter', position: 1 });
});

test('outline insertion excludes virtual headings and invalid document ancestry', () => {
  const documents = [
    document('chapter', 'chapter', '章'),
    document('scene', 'scene', '場面', 'chapter'),
    document('source', 'scene', '移動元'),
  ];
  const children = [{ id: 'scene' }, { id: 'heading', headingOffset: 0 }];
  assert.deepEqual(outlineDropPlacement(documents, 'source', 'chapter', children, 1), { parentId: 'chapter', position: 2 });
  assert.equal(outlineDropPlacement(documents, 'source', 'chapter', children, 2), null);
  assert.equal(outlineDropPlacement(documents, 'chapter', 'scene', [], undefined), null);
  assert.equal(outlineDropPlacement(documents, 'source', null, [{ id: 'scene' }], 0), null);
  assert.equal(outlineDropPlacement(documents, 'source', 'unknown', [], undefined), null);
});

test('a move names a destination by its whole place and tells equal places apart', () => {
  const long = '第十二章　海辺の町で長く待ち続けた人びとの記録';
  const names = documentPlaceNames([
    document('volume', 'volume', '第三巻'),
    document('first', 'chapter', `${long}　前編`, 'volume'),
    document('second', 'chapter', `${long}　後編`, 'volume'),
    document('deep', 'scene', '駅', 'second'),
    document('twin', 'chapter', `${long}　後編`, 'volume'),
  ]);
  assert.equal(names.get('volume'), '第三巻（巻）');
  assert.equal(names.get('deep'), `駅（シーン） — 第三巻 / ${long}　後編`);
  assert.equal(names.get('second'), `${long}　後編（章） — 第三巻 同名の1件目（目次順）`);
  assert.equal(names.get('twin'), `${long}　後編（章） — 第三巻 同名の2件目（目次順）`);
});
