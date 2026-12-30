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
        category: 'story',
        summary: '巻・章・場面を並べ替える',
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
        category: 'story',
        summary: '人物や場所などの設定を作って直す',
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
        category: 'story',
        summary: '伏線の回収状況と場面の時系列を見る',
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
        category: 'story',
        summary: '場面の時点の人物や世界の状態を確かめる',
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
        category: 'story',
        summary: '本文から出た設定の提案を確認する',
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
        category: 'story',
        summary: '作品をまたぐ設定を共有する',
        action: 'story.series.list',
      },
    ],
    async dispose() {},
  };
}

export { createStoryActions } from './actions.js';
export * from './domain/index.js';
export { readStorySnapshot } from './snapshot.js';
