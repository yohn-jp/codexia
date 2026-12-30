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
        category: 'publishing',
        summary: '投稿用のプレーンテキストを作る',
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
        category: 'publishing',
        summary: '電子書籍のEPUBを作る',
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
        category: 'publishing',
        summary: '縦書きのPDFを印刷する',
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
        category: 'publishing',
        summary: '投稿の話数と章の対応を記録する',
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
        category: 'publishing',
        summary: '読者向けの閲覧リンクを発行・失効する',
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
