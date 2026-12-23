import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectThreadLifecycleWarnings, findFinalVolumeId } from './threadLifecycle.js';
import type { StoryEntity, StoryGraphInput } from './types.js';

const entity = (id: string, type: StoryEntity['type'], raw: Record<string, unknown>): StoryEntity => ({
  id,
  type,
  raw,
  filePath: `${type}/${id}.yaml`,
});

function input(orders: readonly [string, string], documentOrder?: ReadonlyMap<string, number>): StoryGraphInput {
  const entities = [
    entity('long', 'volume', { order: orders[0] }),
    entity('short', 'volume', { order: orders[1] }),
    entity('thread', 'thread', {}),
  ];
  return {
    snapshot: { projectId: 'repo', projectVersion: 1 },
    entities: new Map(entities.map(item => [item.id, item])),
    links: [],
    ...(documentOrder ? { documentOrderByEntityId: documentOrder } : {}),
  };
}

const warnedInFinalVolume = (story: StoryGraphInput, volumeId: string) =>
  detectThreadLifecycleWarnings({
    ...story,
    snapshots: [{ threadId: 'thread', state: 'planted', mentions: [], recalledSceneIds: [], scenesSinceLastMention: 0 }],
    scenes: [{ sceneId: 'scene', order: 1, text: '', volumeId }],
  }).data.some(warning => warning.code === 'THREAD_RESOLUTION_UNSET_AT_FINAL_VOLUME');

test('the final volume and its warning follow the volume tree order', () => {
  for (const [story, last, earlier] of [
    [input(['0000000002', '00000001']), 'short', 'long'],
    [input(['same', 'same']), 'short', 'long'],
    [
      input(
        ['0000000002', '00000001'],
        new Map([
          ['short', 0],
          ['long', 1],
        ]),
      ),
      'long',
      'short',
    ],
  ] as const) {
    assert.equal(findFinalVolumeId(story).data, last);
    assert.equal(warnedInFinalVolume(story, last), true);
    assert.equal(warnedInFinalVolume(story, earlier), false);
  }
  // A last volume without scenes is still the final one, so a scene in an earlier volume does not warn.
  const story = input(['0000000002', '0000000001']);
  assert.equal(findFinalVolumeId(story).data, 'long');
  assert.equal(warnedInFinalVolume(story, 'short'), false);
});
