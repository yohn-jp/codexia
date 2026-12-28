import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModuleContext } from '@codexia/contracts';
import { createModule, readCanonicalSnapshotEntities } from './index.js';
import { splitIntoSentenceOffsets, splitIntoSentences } from './sentenceSplit.js';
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

test('sentence splitting preserves UTF-16 ranges across nested dialogue, unmatched closing brackets and newlines', () => {
  const text = '最初。彼は「中。『入れ子。』続き。」終わり。」次。\n\n😀。';
  const expected = ['最初。', '彼は', '「中。『入れ子。』続き。」', '終わり。」', '次。', '', '😀。', ''];
  const sentences = splitIntoSentences(text);
  assert.deepEqual(sentences, expected);
  assert.deepEqual(
    splitIntoSentenceOffsets(text).map(({ start, end }) => [start, end]),
    [
      [0, 3],
      [3, 5],
      [5, 18],
      [18, 23],
      [23, 25],
      [26, 26],
      [27, 30],
      [30, 30],
    ],
  );
});
