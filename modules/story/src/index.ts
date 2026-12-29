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
      {
        id: 'story.navigator',
        module: 'story',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '物語の構成',
        action: 'story.volumes.tree',
      },
      {
        id: 'story.inspector',
        module: 'story',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '作品の設定',
        action: 'story.entities.get',
      },
      {
        id: 'story.continuity',
        module: 'story',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '伏線と時系列',
        action: 'story.threads.lifecycle',
      },
      {
        id: 'story.world-state',
        module: 'story',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '作中世界の状態',
        action: 'story.world-state.workbench',
      },
      {
        id: 'story.zukan-review',
        module: 'story',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '図鑑への提案',
        action: 'story.zukan-suggestions.list',
      },
      {
        id: 'story.series',
        module: 'story',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: 'シリーズ設定',
        action: 'story.series.list',
      },
    ],
    async dispose() {},
  };
}

export { createStoryActions } from './actions.js';
export * from './domain/index.js';
export { readStorySnapshot } from './snapshot.js';
