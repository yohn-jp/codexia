import type { ModuleContext, ModuleDefinition, ModuleManifest } from '@codexia/contracts';
import { createStoryActions } from './actions.js';

export const storyManifest: ModuleManifest = {
  id: 'story',
  version: '0.1.0',
  contractVersion: 1,
  dependencies: [],
  provides: [],
  requires: [],
  optionalRequires: ['nlp.tokenizer'],
  serverEntry: './dist/index.js',
  browserEntry: './dist/browser.js',
  statePaths: ['bible', 'plot', 'manuscript', 'meta/scriptorium/modules/story'],
  locality: 'local',
};

export function createModule(context: ModuleContext): ModuleDefinition {
  return {
    manifest: storyManifest,
    actions: createStoryActions(context),
    ui: [
      { id: 'story.navigator', module: 'story', slot: 'dock', title: '場面の目次', action: 'story.volumes.tree' },
      { id: 'story.inspector', module: 'story', slot: 'inspection', title: '設定の確認と編集', action: 'story.entities.get' },
      { id: 'story.continuity', module: 'story', slot: 'review', title: '伏線と時系列', action: 'story.threads.lifecycle' },
      { id: 'story.world-state', module: 'story', slot: 'review', title: '物語世界の状態', action: 'story.world-state.workbench' },
      { id: 'story.zukan-review', module: 'story', slot: 'review', title: '図鑑の提案', action: 'story.zukan-suggestions.list' },
      { id: 'story.series', module: 'story', slot: 'settings', title: 'シリーズ連携', action: 'story.series.list' },
    ],
    async dispose() {},
  };
}

export { createStoryActions } from './actions.js';
export * from './domain/index.js';
export { readStorySnapshot } from './snapshot.js';
