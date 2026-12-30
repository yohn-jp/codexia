import { CONTRACT_VERSION, type ModuleDefinition, type ModuleManifest } from '@codexia/contracts';
import { createAssistantActions } from './actions.js';

/** Local analysis and MCP-oriented prompt preparation; no in-process model provider. */
export const assistantManifest: ModuleManifest = {
  id: 'assistant',
  version: '0.1.0',
  contractVersion: CONTRACT_VERSION,
  dependencies: ['story', 'nlp', 'diagnostics', 'semantic', 'speaker'],
  provides: [],
  requires: [],
  optionalRequires: [],
  serverEntry: './dist/index.js',
  browserEntry: './dist/browser.js',
  statePaths: [],
  locality: 'local',
};

export async function createModule(): Promise<ModuleDefinition> {
  return {
    manifest: assistantManifest,
    actions: createAssistantActions(),
    ui: [
      {
        id: 'assistant.rewrite',
        module: 'assistant',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: 'ローカル言い換え',
        category: 'proofreading',
        summary: '選んだ文の言い換え案を端末内のモデルで作る',
        action: 'assistant.rewrite',
      },
      {
        id: 'assistant.aspect-review',
        module: 'assistant',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: '章のローカルレビュー',
        category: 'proofreading',
        summary: '章を端末内のモデルで観点別に読み返す',
        action: 'assistant.aspect.review',
      },
      {
        id: 'assistant.context',
        module: 'assistant',
        contractVersion: 1,
        kind: 'panel',
        contexts: ['workspace'],
        multipleInstances: false,
        title: 'AIに依頼',
        category: 'assistant',
        summary: '目的を選んで原稿についての依頼を組み立てる',
        action: 'assistant.context.preview',
      },
    ],
    async dispose() {},
  };
}

export { createAssistantActions } from './actions.js';
