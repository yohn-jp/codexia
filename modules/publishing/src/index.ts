import { CONTRACT_VERSION, type ModuleContext, type ModuleDefinition, type ModuleManifest } from '@codexia/contracts';
import { createPublishingActions } from './actions.js';
import { createPublishingHttpContributions } from './http.js';

export const publishingManifest: ModuleManifest = {
  id: 'publishing',
  version: '0.1.0',
  contractVersion: CONTRACT_VERSION,
  dependencies: [],
  provides: [],
  requires: [],
  serverEntry: './dist/index.js',
  browserEntry: './dist/browser.js',
  statePaths: ['meta/scriptorium/modules/publishing'],
  locality: 'local',
  http: [
    { id: 'publishing.http.public-share', path: 'share/:token', methods: ['GET'], access: 'public', effect: 'read' },
    { id: 'publishing.http.public-share-scene', path: 'share/:token/scenes/:sceneId', methods: ['GET'], access: 'public', effect: 'read' },
  ],
};

/** The optional module is imported only when Publishing is enabled and activated. */
export async function createModule(_context: ModuleContext): Promise<ModuleDefinition> {
  const actions = createPublishingActions();
  return {
    manifest: publishingManifest,
    actions,
    ui: [
      {
        id: 'publishing.export.plaintext',
        module: 'publishing',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: 'プレーンテキスト書き出し',
        action: 'publishing.export.plaintext',
      },
      {
        id: 'publishing.export.epub',
        module: 'publishing',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: 'EPUB 書き出し',
        action: 'publishing.export.epub',
      },
      {
        id: 'publishing.export.vertical-print',
        module: 'publishing',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '縦書き PDF',
        action: 'publishing.export.vertical-print',
      },
      {
        id: 'publishing.episode-map',
        module: 'publishing',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '公開回マッピング',
        action: 'publishing.episodes.read',
      },
      {
        id: 'publishing.share-links',
        module: 'publishing',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '読み取り専用共有リンク',
        action: 'publishing.shares.list',
      },
    ],
    http: createPublishingHttpContributions(),
    async dispose() {},
  };
}

export * from './episodes.js';
export * from './epub.js';
export * from './grants.js';
export * from './plaintext.js';
export * from './project.js';
export * from './verticalPrint.js';
