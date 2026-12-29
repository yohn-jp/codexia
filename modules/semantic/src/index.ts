import type { ModuleContext, ModuleDefinition, ModuleManifest } from '@codexia/contracts';
import { createSemanticActions } from './actions.js';
import { SEMANTIC_EMBEDDING_CAPABILITY, SEMANTIC_MODULE_VERSION } from './contracts.js';
import { semanticEmbeddingCapability } from './embedding.js';

/** Must stay byte-for-byte aligned with the installed package profile metadata. */
export const semanticManifest: ModuleManifest = {
  id: 'semantic',
  version: SEMANTIC_MODULE_VERSION,
  contractVersion: 1,
  dependencies: ['story', 'nlp'],
  provides: [SEMANTIC_EMBEDDING_CAPABILITY],
  requires: ['nlp.tokenizer'],
  serverEntry: './dist/index.js',
  browserEntry: './dist/browser.js',
  workerEntry: './dist/worker.js',
  statePaths: ['meta/scriptorium/modules/semantic'],
  locality: 'local',
};

export function createModule(context: ModuleContext): ModuleDefinition {
  return {
    manifest: semanticManifest,
    capabilities: [semanticEmbeddingCapability],
    actions: createSemanticActions(context),
    ui: [
      {
        id: 'semantic.search',
        module: 'semantic',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '意味検索',
        action: 'semantic.search',
      },
      {
        id: 'semantic.expressions',
        module: 'semantic',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '表現の在庫',
        action: 'semantic.expressions.search',
      },
      {
        id: 'semantic.contradictions',
        module: 'semantic',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '矛盾候補',
        action: 'semantic.contradictions.rebuild',
      },
      {
        id: 'semantic.index',
        module: 'semantic',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '意味インデックスとプライバシー',
        action: 'semantic.index.status',
      },
    ],
    async dispose() {},
  };
}

export { createSemanticActions } from './actions.js';
export * from './contracts.js';
export { collectMentionGroups, detectSourceRuleContradictions, mergeContradictionCandidates } from './contradictions.js';
export { invalidateSemanticIndexes } from './index-storage.js';
export { combineHybridScores, searchSnapshotLexically } from './search.js';
export { clusterSimilarTerms } from './termClustering.js';
