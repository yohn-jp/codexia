import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activateWorkspacePanel,
  createWorkspacePreset,
  hideWorkspacePanel,
  moveWorkspacePanel,
  resizeWorkspaceSplit,
  showWorkspacePanel,
  validateWorkspaceLayout,
  visiblePanelIds,
  type WorkspaceLayout,
} from './layout';

const panels = ['editor', 'outline', 'inspector', 'history', 'review', 'module:terms'];

function clone(layout: WorkspaceLayout): WorkspaceLayout {
  return JSON.parse(JSON.stringify(layout)) as WorkspaceLayout;
}

test('presets are valid editable trees with the expected panel selections', () => {
  const writing = createWorkspacePreset('writing', panels);
  const research = createWorkspacePreset('research', panels);
  const review = createWorkspacePreset('review', panels);

  assert.equal(validateWorkspaceLayout(writing), true);
  assert.equal(writing.root.type, 'split');
  assert.deepEqual(visiblePanelIds(writing.root), ['outline', 'editor']);
  assert.deepEqual(writing.root.type === 'split' ? writing.root.sizes : [], [20, 80]);
  assert.deepEqual(writing.hiddenPanelIds, ['inspector', 'history', 'review', 'module:terms']);
  assert.equal(research.root.type, 'split');
  assert.deepEqual(visiblePanelIds(research.root), ['editor', 'outline', 'inspector']);
  assert.ok(research.hiddenPanelIds.includes('module:terms'));
  assert.deepEqual(research.root.type === 'split' ? research.root.sizes : [], [68, 32]);
  assert.equal(research.root.type === 'split' ? research.root.children[1]?.type : undefined, 'stack');
  assert.equal(
    research.root.type === 'split' && research.root.children[1]?.type === 'stack' ? research.root.children[1].activePanelId : undefined,
    'inspector',
  );
  assert.ok(visiblePanelIds(review.root).includes('review'));
  assert.ok(!visiblePanelIds(review.root).includes('history'));
  assert.ok(review.hiddenPanelIds.includes('history'));
});

test('validation rejects malformed, duplicate, oversized, deep, and executable-looking state', () => {
  const valid = createWorkspacePreset('writing', panels);
  const duplicate = clone(valid);
  duplicate.root = {
    type: 'split',
    id: 'split-duplicate',
    direction: 'horizontal',
    sizes: [50, 50],
    children: [
      { type: 'leaf', panelId: 'editor' },
      { type: 'leaf', panelId: 'editor' },
    ],
  };
  duplicate.hiddenPanelIds = [];
  assert.equal(validateWorkspaceLayout(duplicate), false);

  const extraProperty = { ...valid, manuscript: 'not workspace data' };
  assert.equal(validateWorkspaceLayout(extraProperty), false);
  assert.equal(validateWorkspaceLayout({ ...valid, version: 2 }), false);
  assert.equal(validateWorkspaceLayout({ ...valid, hiddenPanelIds: [...valid.hiddenPanelIds, 'bad id'] }), false);

  const oversizedIds = createWorkspacePreset(
    'writing',
    Array.from({ length: 65 }, (_, index) => `panel${index}`),
  );
  assert.equal(validateWorkspaceLayout(oversizedIds), false);

  let deep: WorkspaceLayout['root'] = { type: 'leaf', panelId: 'editor' };
  for (let index = 0; index < 14; index++) {
    deep = {
      type: 'split',
      id: `split-${index + 1}`,
      direction: 'horizontal',
      sizes: [50, 50],
      children: [deep, { type: 'leaf', panelId: `panel${index}` }],
    };
  }
  assert.equal(validateWorkspaceLayout({ version: 1, preset: 'custom', root: deep, hiddenPanelIds: [] }), false);
});

test('dock operations create tab stacks and horizontal or vertical splits', () => {
  const initial = createWorkspacePreset('research', panels);
  const tabbed = moveWorkspacePanel(initial, 'inspector', 'outline', 'tab');
  assert.equal(validateWorkspaceLayout(tabbed), true);
  assert.deepEqual(visiblePanelIds(tabbed.root), ['editor', 'outline', 'inspector']);
  assert.equal(
    tabbed.root.type === 'split' && tabbed.root.children[1]?.type === 'stack'
      ? tabbed.root.children[1].children.some(child => child.panelId === 'outline') &&
          tabbed.root.children[1].children.some(child => child.panelId === 'inspector')
      : false,
    true,
  );
  assert.equal(tabbed.preset, 'custom');

  const docked = moveWorkspacePanel(initial, 'inspector', 'editor', 'bottom');
  assert.equal(validateWorkspaceLayout(docked), true);
  const pairDirection = (node: WorkspaceLayout['root'], left: string, right: string): string | null => {
    if (node.type !== 'split') return null;
    for (const child of node.children) {
      const found = pairDirection(child, left, right);
      if (found) return found;
    }
    return node.children.some(child => visiblePanelIds(child).includes(left)) &&
      node.children.some(child => visiblePanelIds(child).includes(right))
      ? node.direction
      : null;
  };
  assert.equal(pairDirection(docked.root, 'editor', 'inspector'), 'vertical');
  const dockedRight = moveWorkspacePanel(initial, 'inspector', 'editor', 'right');
  assert.equal(pairDirection(dockedRight.root, 'editor', 'inspector'), 'horizontal');
});

test('a hidden research contribution opens in the auxiliary stack, even after layout becomes custom', () => {
  const research = createWorkspacePreset('research', [...panels, 'module:extra']);
  const withTerms = showWorkspacePanel(research, 'module:terms');
  const withExtra = showWorkspacePanel(withTerms, 'module:extra');
  assert.equal(withExtra.preset, 'custom');
  assert.equal(withExtra.root.type, 'split');
  if (withExtra.root.type !== 'split') return;
  assert.deepEqual(withExtra.root.children[0], { type: 'leaf', panelId: 'editor' });
  assert.equal(withExtra.root.children[1]?.type, 'stack');
  if (withExtra.root.children[1]?.type !== 'stack') return;
  assert.equal(withExtra.root.children[1].activePanelId, 'module:extra');
  assert.deepEqual(visiblePanelIds(withExtra.root.children[1]), ['outline', 'inspector', 'module:terms', 'module:extra']);
});

test('opening writing tools preserves the outline and manuscript alongside the support region', () => {
  const writing = createWorkspacePreset('writing', panels);
  const withTerms = showWorkspacePanel(writing, 'module:terms');
  const withHistory = showWorkspacePanel(withTerms, 'history');
  assert.equal(validateWorkspaceLayout(withHistory), true);
  assert.equal(withHistory.root.type, 'split');
  if (withHistory.root.type !== 'split') return;
  assert.deepEqual(withHistory.root.children.slice(0, 2), [
    { type: 'leaf', panelId: 'outline' },
    { type: 'leaf', panelId: 'editor' },
  ]);
  assert.deepEqual(withHistory.root.sizes, [20, 54, 26]);
  assert.equal(withHistory.root.children[2]?.type, 'stack');
  if (withHistory.root.children[2]?.type !== 'stack') return;
  assert.equal(withHistory.root.children[2].activePanelId, 'history');
  assert.deepEqual(visiblePanelIds(withHistory.root.children[2]), ['module:terms', 'history']);

  const editorOnly = createWorkspacePreset('writing', ['editor', 'module:terms']);
  const withSupport = showWorkspacePanel(editorOnly, 'module:terms');
  assert.equal(validateWorkspaceLayout(withSupport), true);
  assert.equal(withSupport.root.type, 'split');
  assert.deepEqual(visiblePanelIds(withSupport.root), ['editor', 'module:terms']);
});

test('writing support survives resize and restore without reinterpreting older custom splits', () => {
  for (const ids of [panels, panels.filter(id => id !== 'outline')]) {
    const opened = showWorkspacePanel(createWorkspacePreset('writing', ids), 'history');
    assert.equal(opened.root.type, 'split');
    const sizes = ids.includes('outline') ? [15, 60, 25] : [75, 25];
    const restored = clone(resizeWorkspaceSplit(opened, opened.root.id, sizes));
    assert.equal(restored.root.type, 'split');
    const withoutSupport = hideWorkspacePanel(restored, 'history');
    const reopened = showWorkspacePanel(withoutSupport, 'inspector');
    assert.equal(reopened.root.type, 'split');
    assert.deepEqual(reopened.root.children, [
      ...(ids.includes('outline') ? [{ type: 'leaf', panelId: 'outline' }] : []),
      { type: 'leaf', panelId: 'editor' },
      { type: 'leaf', panelId: 'inspector' },
    ]);
    assert.equal(validateWorkspaceLayout(reopened), true);

    const next = showWorkspacePanel(restored, 'inspector');
    assert.equal(next.root.type, 'split');
    assert.deepEqual(next.root.sizes, sizes);
    assert.deepEqual(visiblePanelIds(next.root), [...ids.filter(id => id === 'outline'), 'editor', 'history', 'inspector']);
    const legacy = clone(restored);
    assert.equal(legacy.root.type, 'split');
    legacy.root.id = 'split-preset-main';
    const before = clone(legacy);
    const updated = showWorkspacePanel(legacy, 'inspector');
    assert.deepEqual(legacy, before);
    assert.equal(updated.root.type, 'split');
    assert.deepEqual(updated.root.children.slice(1), legacy.root.children.slice(1));
    assert.equal(updated.root.children[0]?.type, 'stack');
  }
});

test('panels can be hidden and restored, while the final visible panel is retained', () => {
  const initial = createWorkspacePreset('writing', panels);
  const hidden = hideWorkspacePanel(initial, 'outline');
  assert.equal(validateWorkspaceLayout(hidden), true);
  assert.ok(!visiblePanelIds(hidden.root).includes('outline'));
  assert.ok(hidden.hiddenPanelIds.includes('outline'));

  const restored = showWorkspacePanel(hidden, 'outline');
  assert.equal(validateWorkspaceLayout(restored), true);
  assert.ok(visiblePanelIds(restored.root).includes('outline'));

  const onlyEditor = createWorkspacePreset('writing', ['editor']);
  assert.equal(hideWorkspacePanel(onlyEditor, 'editor'), onlyEditor);
});

test('newly available panels can be added without replacing an unsaved layout', () => {
  const initial = createWorkspacePreset('writing', ['editor', 'outline']);
  const custom = moveWorkspacePanel(initial, 'outline', 'editor', 'right');
  const withTerms = showWorkspacePanel(custom, 'module:terms');
  assert.equal(validateWorkspaceLayout(withTerms), true);
  assert.deepEqual(visiblePanelIds(custom.root), ['editor', 'outline']);
  assert.ok(visiblePanelIds(withTerms.root).includes('module:terms'));
});

test('selecting a leaf or the active stack tab does not turn a preset into a custom layout', () => {
  const review = createWorkspacePreset('review', panels);
  assert.equal(activateWorkspacePanel(review, 'editor'), review);
  assert.equal(activateWorkspacePanel(review, 'review'), review);
  assert.equal(activateWorkspacePanel(review, 'inspector').preset, 'custom');
});

test('resizing updates only the addressed split and keeps percentages normalized', () => {
  const initial = createWorkspacePreset('writing', panels);
  assert.equal(initial.root.type, 'split');
  if (initial.root.type !== 'split') return;
  assert.equal(resizeWorkspaceSplit(initial, initial.root.id, initial.root.sizes), initial);
  assert.equal(resizeWorkspaceSplit(initial, 'split-missing', [60, 40]), initial);
  const resized = resizeWorkspaceSplit(initial, initial.root.id, [60, 40]);
  assert.deepEqual(resized.root.type === 'split' ? resized.root.sizes : [], [60, 40]);
  assert.equal(resized.preset, 'custom');
  // The expanded dock percentages must not overwrite a floating sibling's authored space.
  const three = showWorkspacePanel(initial, 'inspector');
  if (three.root.type !== 'split') throw new Error('Expected a three-pane writing layout');
  const changed = resizeWorkspaceSplit(three, three.root.id, [25, 75], ['outline']);
  if (changed.root.type !== 'split') throw new Error('Expected to retain the split');
  const reserved = three.root.sizes[0] ?? 0;
  assert.deepEqual(changed.root.sizes, [reserved, (100 - reserved) / 4, ((100 - reserved) * 3) / 4]);
  assert.equal(validateWorkspaceLayout(resized), true);
});

test('insert, reorder, detach and dock a hidden panel at the workspace edge', () => {
  const start = createWorkspacePreset('writing', panels);
  const tabbed = moveWorkspacePanel(start, 'inspector', 'outline', { kind: 'tab', position: 'before' });
  assert.deepEqual(visiblePanelIds(tabbed.root), ['inspector', 'outline', 'editor']);
  const reordered = moveWorkspacePanel(tabbed, 'inspector', 'outline', 'tab');
  assert.deepEqual(visiblePanelIds(reordered.root), ['outline', 'inspector', 'editor']);
  const detached = moveWorkspacePanel(reordered, 'inspector', 'outline', 'right');
  assert.ok(detached.root.type === 'split' && detached.root.children[0]?.type === 'split');
  const edge = moveWorkspacePanel(start, 'inspector', '', { kind: 'edge', side: 'bottom' });
  assert.ok(edge.root.type === 'split' && edge.root.direction === 'vertical');
  assert.deepEqual(edge.root.sizes, [76, 24]);
  assert.equal(edge.hiddenPanelIds.includes('inspector'), false);
  assert.ok(validateWorkspaceLayout(edge));
});
