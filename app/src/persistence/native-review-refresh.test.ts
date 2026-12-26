import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChangeSetOperation, ProjectId } from '@codexia/persistence-contracts';
import { refreshAfterReview } from './native-review-refresh.js';

function apply(
  types: ChangeSetOperation['type'][],
  { projectId = 'work', target = 'scene', openProject = 'work', selected = 'scene', fail = false } = {},
) {
  const calls: string[] = [];
  const changeSet = {
    projectId: projectId as ProjectId,
    operations: types.map(type => ({ type, command: { documentId: target } }) as ChangeSetOperation),
  };
  refreshAfterReview(changeSet, {
    projectId: 'work',
    documentId: selected,
    readDocument: () => (openProject ? { projectId: openProject, id: 'scene' } : undefined),
    refreshOutline: () => calls.push('outline'),
    refreshKnowledge: () => calls.push('knowledge'),
    refreshModules: () => calls.push('modules'),
    syncActiveDocument: () => calls.push('head'),
    reloadEvidence: () => calls.push('evidence'),
    reloadProject: async id => {
      calls.push(id);
      if (fail) throw new Error('offline');
    },
    notify: message => calls.push(message),
  });
  return calls;
}

test('a mixed application refreshes structure once and syncs the selected head instead of reloading stale evidence', () => {
  for (const type of ['document.create', 'document.update', 'document.delete'] as const) {
    assert.deepEqual(apply([type, 'document.save']), ['outline', 'knowledge', 'modules', 'head', 'work']);
  }
  assert.deepEqual(apply(['document.update']), ['outline', 'knowledge', 'modules', 'head', 'evidence', 'work']);
  assert.deepEqual(apply(['document.update'], { target: 'other' }), ['outline', 'knowledge', 'modules', 'evidence', 'work']);
  assert.deepEqual(apply(['document.restore']), ['knowledge', 'modules', 'head', 'work']);
});

test('only a matching open and selected document can trigger a head sync', () => {
  const expected = ['knowledge', 'modules', 'evidence', 'work'];
  assert.deepEqual(apply(['knowledge.merge']), expected);
  assert.deepEqual(apply(['document.save'], { target: 'other' }), expected);
  assert.deepEqual(apply(['document.restore'], { selected: 'other' }), expected);
  for (const openProject of ['', 'other']) {
    assert.deepEqual(apply(['document.save'], { openProject }), ['knowledge', 'modules', 'work']);
  }
  assert.deepEqual(apply(['document.create'], { projectId: 'other' }), []);
});

test('project refresh failure reports the error after application without retrying the change', async () => {
  const calls = apply(['module.record.save'], { fail: true });
  await Promise.resolve();
  assert.deepEqual(calls, ['knowledge', 'modules', 'evidence', 'work', '適用後の作品状態を再読み込みできませんでした。offline']);
});
