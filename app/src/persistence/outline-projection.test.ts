import assert from 'node:assert/strict';
import test from 'node:test';
import type { Document } from '@codexia/persistence-contracts';
import { documentScopeOptions } from './outline-projection';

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
