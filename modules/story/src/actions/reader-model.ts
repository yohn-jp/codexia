import type { ModuleActionContext } from '@codexia/contracts';
import { declaredInput } from '@codexia/module-runtime/module-actions';
import { z } from 'zod/v4';
import {
  analyzeThreadLifecycles,
  buildSceneContext,
  buildSceneLocationInfos,
  collectSceneTextInputs,
  computeThreadForgetRisks,
  diffReaderAndCharacterKnowledge,
  extractReaderDisclosures,
  getVolumeTree,
  listRuleStateEvents,
  type SceneTextForDisclosure,
} from '../domain/index.js';
import type { LoadedStorySnapshot } from '../snapshot.js';
import { readStorySnapshot } from '../snapshot.js';
import { requiredText } from './support.js';

export const readerModelInput = declaredInput(z.looseObject({ chapterId: requiredText.describe('Chapter ID') }));

function sceneTextInputs(story: LoadedStorySnapshot): SceneTextForDisclosure[] {
  const infos = buildSceneLocationInfos(story).data;
  return infos.map(info => {
    const ctx = buildSceneContext({ ...story, sceneId: info.sceneId }).data;
    return { sceneId: info.sceneId, order: info.order, text: ctx?.manuscriptBody ?? '', characterIds: info.characterIds };
  });
}

export async function buildReaderModel(input: ReturnType<typeof readerModelInput.parse>, context: ModuleActionContext): Promise<unknown> {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { chapterId } = input;
  const chapter = story.entities.get(chapterId);
  if (chapter?.type !== 'chapter') return null;
  const allScenes = sceneTextInputs(story);
  const sceneIdsInOrder = buildSceneLocationInfos(story).data;
  const orderBySceneId = new Map(sceneIdsInOrder.map(info => [info.sceneId, info.order]));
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
  const threadLife = await analyzeThreadLifecycles({ ...story, scenes: collectSceneTextInputs(story).data });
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
