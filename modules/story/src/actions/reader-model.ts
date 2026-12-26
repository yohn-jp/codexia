import type { ModuleActionContext } from '@codexia/contracts';
import { declaredInput } from '@codexia/module-runtime/module-actions';
import { z } from 'zod/v4';
import {
  analyzeThreadLifecycles,
  collectSceneTextInputs,
  computeThreadForgetRisks,
  diffReaderAndCharacterKnowledge,
  extractReaderDisclosures,
  getVolumeTree,
  listRuleStateEvents,
} from '../domain/index.js';
import { readStorySnapshot } from '../snapshot.js';
import { requiredText } from './support.js';

export const readerModelInput = declaredInput(z.looseObject({ chapterId: requiredText.describe('Chapter ID') }));

export async function buildReaderModel(input: ReturnType<typeof readerModelInput.parse>, context: ModuleActionContext): Promise<unknown> {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { chapterId } = input;
  const chapter = story.entities.get(chapterId);
  if (chapter?.type !== 'chapter') return null;
  const allScenes = collectSceneTextInputs(story).data;
  const orderBySceneId = new Map(allScenes.map(scene => [scene.sceneId, scene.order]));
  const tree = getVolumeTree(story).data;
  let upToOrder = 0;
  let reached = false;
  let selectedSceneIds: string[] = [];
  for (const volume of tree)
    for (const item of volume.chapters) {
      const chapterSceneIds = item.scenes.map(scene => scene.id);
      for (const sceneId of chapterSceneIds)
        if (item.chapter.id === chapterId || !reached) upToOrder = Math.max(upToOrder, orderBySceneId.get(sceneId) ?? 0);
      if (item.chapter.id === chapterId) {
        selectedSceneIds = chapterSceneIds;
        reached = true;
      }
    }
  const disclosures = extractReaderDisclosures({ ...story, scenes: allScenes }).data;
  const events = listRuleStateEvents(story).data;
  const knowledgeGaps = diffReaderAndCharacterKnowledge({
    ...story,
    disclosures,
    knowledgeEvents: events,
    scenes: allScenes,
    upToOrder,
  }).data;
  const threadLife = await analyzeThreadLifecycles({ ...story, scenes: allScenes });
  const forgetRisks = computeThreadForgetRisks({
    snapshot: context.reader.snapshot,
    snapshots: threadLife.data.snapshots,
    disclosures,
    orderBySceneId,
  }).data;
  const maxOrder = Math.max(0, ...selectedSceneIds.map(id => orderBySceneId.get(id) ?? 0));
  return {
    chapterId,
    disclosures: disclosures.filter(event => event.order <= maxOrder),
    knowledgeGaps,
    forgetRisks,
    firstReadReaction: null,
  };
}
