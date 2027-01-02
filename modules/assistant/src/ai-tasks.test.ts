import assert from 'node:assert/strict';
import test from 'node:test';
import { externalContextCall, externalRequestText } from './ai-tasks.js';

const request = { taskLabel: '読者の反応', projectId: 'p', sceneId: 's', instruction: '反応を挙げる' };

test('an external request names the MCP read of its own perspective and carries no manuscript by default', () => {
  assert.deepEqual(externalContextCall({ ...request, purpose: 'first-read-reaction', scope: 'reader' }), {
    tool: 'get_context_package',
    arguments: { project_id: 'p', scene_id: 's', scope: 'reader', budget: 12288 },
  });
  assert.deepEqual(externalContextCall({ ...request, purpose: 'setting-qa', scope: 'character', characterId: 'char-a' }), {
    tool: 'get_context_package',
    arguments: { project_id: 'p', scene_id: 's', scope: 'character', character_id: 'char-a', budget: 12288 },
  });
  assert.deepEqual(externalContextCall({ ...request, purpose: 'revision', scope: 'author' }), {
    tool: 'get_writing_context',
    arguments: { project_id: 'p', scene_id: 's', purpose: 'revision', budget: 16384 },
  });
  assert.doesNotMatch(externalRequestText({ ...request, purpose: 'revision', scope: 'author' }), /選択範囲/u);
});
