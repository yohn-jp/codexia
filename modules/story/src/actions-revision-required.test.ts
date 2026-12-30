import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { ModuleActionContext, ModuleContext, SnapshotReader } from '@codexia/contracts';
import YAML from 'yaml';
import { createStoryActions } from './actions.js';

test('entity update requires a source revision before proposing a patch', async () => {
  const path = 'bible/characters/person-one/profile.yaml';
  const content = YAML.stringify({ id: 'person-one', name: 'Person', type: 'character' });
  const reader: SnapshotReader = {
    snapshot: { projectId: 'project-one', projectVersion: 1 },
    async list(prefix) {
      return prefix === 'bible' ? [path] : [];
    },
    async read(filePath) {
      return filePath === path ? { content, revision: createHash('sha256').update(content).digest('hex') } : null;
    },
  };
  let proposed = false;
  const context = {
    reader,
    signal: new AbortController().signal,
    async proposeChangeSet() {
      proposed = true;
      throw new Error('an update without a source revision must be rejected before proposal');
    },
  } as unknown as ModuleActionContext;
  const update = createStoryActions({} as unknown as ModuleContext).find(action => action.id === 'story.entities.update');
  assert.ok(update);

  const result = await update.invoke({ id: 'person-one', patch: { name: 'Changed' } }, context);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'invalid_input');
  assert.equal(proposed, false);
});
