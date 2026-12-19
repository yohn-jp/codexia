import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModuleContext } from '@codexia/contracts';
import { createModule } from './index.js';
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
