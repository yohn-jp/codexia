import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModuleContext } from '@codexia/contracts';
import { createModule, readCanonicalSnapshotEntities } from './index.js';
import { MAX_TOKEN_COUNT_TEXTS } from './tokenCount.js';

test('saveSynonymGroup rejects more words than the existing NLP list bound', async () => {
  const module = await createModule({} as unknown as ModuleContext);
  const saveSynonymGroup = module.actions.find(action => action.id === 'nlp.saveSynonymGroup');
  assert.ok(saveSynonymGroup);

  assert.throws(
    () =>
      saveSynonymGroup.inputSchema.parse({
        words: Array.from({ length: MAX_TOKEN_COUNT_TEXTS + 1 }, (_, index) => `word-${index}`),
      }),
    TypeError,
  );
});

test('a native scene body is named by its scene title', async () => {
  const path = 'documents/11111111-1111-4111-8111-111111111111.md';
  const entities = await readCanonicalSnapshotEntities(
    {
      snapshot: { projectId: 'project-a', projectVersion: 9 },
      nativeStoryDocuments: [
        {
          id: 'scene-a',
          kind: 'scene',
          title: '出港の朝',
          orderKey: 'a',
          documentOrder: 0,
          metadataPath: 'plot/scenes/scene-a.yaml',
          metadataRevision: 'r',
          metadataContent: '',
          metadata: { title: '出港の朝', manuscript: path },
        },
      ],
      async list() {
        return [];
      },
      async read(requested) {
        return requested === path ? { content: 'かもめが鳴いた。', revision: 'r' } : null;
      },
    },
    new AbortController().signal,
  );

  assert.equal(entities.find(entity => entity.filePath === path)?.name, '出港の朝');
});
