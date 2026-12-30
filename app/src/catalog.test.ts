import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModuleStatus, UiContribution } from '@codexia/contracts';
import { workspaceContributions } from './contributions/catalog';

const base = {
  contractVersion: 1,
  kind: 'panel',
  contexts: ['workspace'],
  multipleInstances: false,
  category: 'story',
  summary: '',
} satisfies Partial<UiContribution>;
const navigator: UiContribution = {
  ...base,
  id: 'story.navigator',
  module: 'story',
  title: 'Story navigator',
  action: 'story.volumes.tree',
};
const rewrite: UiContribution = { ...base, id: 'assistant.rewrite', module: 'assistant', title: 'Rewrite', action: 'assistant.rewrite' };

function moduleStatus(id: ModuleStatus['id'], availability: ModuleStatus['availability']): ModuleStatus {
  return { id, availability, activeJobs: 0 };
}

test('workspace catalog gates contribution kind, context, identity and availability', () => {
  const modules = [moduleStatus('story', 'enabled-idle'), moduleStatus('assistant', 'disabled')];
  const panel = navigator;
  assert.deepEqual(
    workspaceContributions(
      [
        panel,
        { ...panel, id: 'story.other', contexts: ['editor', 'workspace'] },
        { ...panel, id: 'story.decoration', kind: 'editor-adornment' },
        { ...panel, id: 'story.inline', contexts: ['editor'] },
        panel,
        rewrite,
      ],
      modules,
    ).map(item => item.id),
    ['story.navigator', 'story.other'],
  );
});
