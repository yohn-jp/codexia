import { buildSceneContext, orderedStoryScenes } from './graph.js';
import type { SceneTextForDisclosure } from './readerKnowledge.js';
import { analyzeThreadLifecycles, type ThreadLifecycleSnapshot, type ThreadSceneTextInput } from './threadLifecycle.js';
import { type StoryGraphInput, type StorySnapshotResult, snapshotResult } from './types.js';

export type ThreadStatusLabel = 'planted' | 'advanced' | 'resolved' | 'unset';

export interface ThreadStatusEntry {
  threadId: string;
  status: ThreadStatusLabel;
  plantedSceneId?: string;
  advancedSceneIds: string[];
  resolvedSceneId?: string;
  mentions: ThreadLifecycleSnapshot['mentions'];
}

export function collectSceneTextInputs(input: StoryGraphInput): StorySnapshotResult<Array<ThreadSceneTextInput & SceneTextForDisclosure>> {
  const scenes = orderedStoryScenes(input).map(({ scene, volumeId }, index) => {
    const context = buildSceneContext({ ...input, sceneId: scene.id }).data;
    return {
      sceneId: scene.id,
      order: index + 1,
      text: context?.manuscript?.body ?? '',
      characterIds: context?.appears.filter(entity => entity.type === 'character').map(entity => entity.id) ?? [],
      ...(volumeId ? { volumeId } : {}),
    };
  });
  return snapshotResult(input.snapshot, scenes);
}

function mapState(state: ThreadLifecycleSnapshot['state']): ThreadStatusLabel {
  if (state === 'recalled') return 'advanced';
  return state;
}

function statusAtScene(snapshot: ThreadLifecycleSnapshot, sceneId: string, orderIndex: ReadonlyMap<string, number>): ThreadStatusLabel {
  const at = orderIndex.get(sceneId);
  if (at == null) return 'unset';
  const plantedAt = snapshot.plantedSceneId == null ? undefined : orderIndex.get(snapshot.plantedSceneId);
  const resolvedAt = snapshot.resolvedSceneId == null ? undefined : orderIndex.get(snapshot.resolvedSceneId);
  const advancedAts = snapshot.recalledSceneIds.map(id => orderIndex.get(id)).filter((order): order is number => order != null);
  if (resolvedAt != null && resolvedAt <= at) return 'resolved';
  if (advancedAts.some(order => order <= at) && plantedAt != null && plantedAt <= at) {
    return 'advanced';
  }
  if (plantedAt != null && plantedAt <= at) return 'planted';
  return 'unset';
}

/** Source-compatible thread status projection at an optional scene boundary. */
export async function getThreadStatus(
  input: StoryGraphInput & {
    at?: string;
    threadId?: string;
  },
): Promise<StorySnapshotResult<{ threads: ThreadStatusEntry[] }>> {
  const scenes = collectSceneTextInputs(input).data;
  const orderIndex = new Map(scenes.map(scene => [scene.sceneId, scene.order]));
  if (input.at && !orderIndex.has(input.at)) throw new Error(`Scene not found: ${input.at}`);
  if (input.threadId && input.entities.get(input.threadId)?.type !== 'thread') {
    throw new Error(`Thread not found: ${input.threadId}`);
  }

  const lifecycle = await analyzeThreadLifecycles({ ...input, scenes });
  const filtered = input.threadId
    ? lifecycle.data.snapshots.filter(thread => thread.threadId === input.threadId)
    : lifecycle.data.snapshots;
  const threads = filtered.map(
    (snapshot): ThreadStatusEntry => ({
      threadId: snapshot.threadId,
      status: input.at ? statusAtScene(snapshot, input.at, orderIndex) : mapState(snapshot.state),
      plantedSceneId: snapshot.plantedSceneId,
      advancedSceneIds: snapshot.recalledSceneIds,
      resolvedSceneId: snapshot.resolvedSceneId,
      mentions: snapshot.mentions,
    }),
  );
  const visible = input.at ? threads.filter(thread => thread.status !== 'unset') : threads;
  return snapshotResult(input.snapshot, { threads: visible });
}
