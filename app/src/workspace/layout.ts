export type WorkspacePreset = 'writing' | 'research' | 'review' | 'custom';
export type SplitDirection = 'horizontal' | 'vertical';
export type DockSide = 'left' | 'right' | 'top' | 'bottom';

export interface WorkspaceLeaf {
  type: 'leaf';
  panelId: string;
}

export interface WorkspaceStack {
  type: 'stack';
  id: string;
  activePanelId: string;
  children: WorkspaceLeaf[];
}

export interface WorkspaceSplit {
  type: 'split';
  id: string;
  direction: SplitDirection;
  /** Percentage for each child, in the same order as `children`. */
  sizes: number[];
  children: WorkspaceNode[];
}

export type WorkspaceNode = WorkspaceLeaf | WorkspaceStack | WorkspaceSplit;

export interface WorkspaceLayout {
  version: 1;
  preset: WorkspacePreset;
  root: WorkspaceNode;
  hiddenPanelIds: string[];
}

export type LayoutIssue = 'shape' | 'version' | 'depth' | 'size' | 'duplicate' | 'identifier' | 'empty';

const PANEL_ID = /^[A-Za-z][A-Za-z0-9._:-]{0,159}$/;
const NODE_ID = /^(split|stack)-[A-Za-z0-9-]{1,80}$/;
const MAX_DEPTH = 12;
const MAX_NODES = 64;
const WRITING_SUPPORT_SPLIT_ID = 'split-writing-support';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function validPanelId(value: unknown): value is string {
  return typeof value === 'string' && PANEL_ID.test(value);
}

function validNodeId(value: unknown): value is string {
  return typeof value === 'string' && NODE_ID.test(value);
}

/** Validate persisted declarative layout data before it reaches the renderer. */
export function validateWorkspaceLayout(value: unknown): value is WorkspaceLayout {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['version', 'preset', 'root', 'hiddenPanelIds']) ||
    value.version !== 1 ||
    (value.preset !== 'writing' && value.preset !== 'research' && value.preset !== 'review' && value.preset !== 'custom') ||
    !Array.isArray(value.hiddenPanelIds) ||
    value.hiddenPanelIds.length > MAX_NODES
  )
    return false;

  const panelIds = new Set<string>();
  const nodeIds = new Set<string>();
  let nodeCount = 0;

  const visit = (node: unknown, depth: number): boolean => {
    if (!isRecord(node) || depth > MAX_DEPTH || ++nodeCount > MAX_NODES) return false;
    if (node.type === 'leaf') {
      if (!hasOnlyKeys(node, ['type', 'panelId']) || !validPanelId(node.panelId) || panelIds.has(node.panelId)) return false;
      panelIds.add(node.panelId);
      return true;
    }
    if ((node.type !== 'stack' && node.type !== 'split') || !validNodeId(node.id) || nodeIds.has(node.id)) return false;
    nodeIds.add(node.id);

    if (node.type === 'stack') {
      if (
        !hasOnlyKeys(node, ['type', 'id', 'activePanelId', 'children']) ||
        !Array.isArray(node.children) ||
        node.children.length < 2 ||
        !validPanelId(node.activePanelId)
      )
        return false;
      let activeFound = false;
      for (const child of node.children) {
        if (!isRecord(child) || child.type !== 'leaf' || !visit(child, depth + 1)) return false;
        if (child.panelId === node.activePanelId) activeFound = true;
      }
      return activeFound;
    }

    if (
      !hasOnlyKeys(node, ['type', 'id', 'direction', 'sizes', 'children']) ||
      (node.direction !== 'horizontal' && node.direction !== 'vertical') ||
      !Array.isArray(node.children) ||
      node.children.length < 2 ||
      !Array.isArray(node.sizes) ||
      node.sizes.length !== node.children.length
    )
      return false;
    const sizes = node.sizes;
    if (
      sizes.some(size => typeof size !== 'number' || !Number.isFinite(size) || size < 1 || size > 99) ||
      Math.abs(sizes.reduce((sum, size) => sum + (size as number), 0) - 100) > 1
    )
      return false;
    return node.children.every(child => visit(child, depth + 1));
  };

  if (!visit(value.root, 0)) return false;
  for (const hidden of value.hiddenPanelIds) {
    if (!validPanelId(hidden) || panelIds.has(hidden)) return false;
    panelIds.add(hidden);
  }
  return panelIds.size > 0 && panelIds.size <= MAX_NODES;
}

function nextNodeId(root: WorkspaceNode, kind: 'split' | 'stack'): string {
  const used = new Set<string>();
  const visit = (node: WorkspaceNode): void => {
    if (node.type !== 'leaf') {
      used.add(node.id);
      node.children.forEach(visit);
    }
  };
  visit(root);
  let sequence = 1;
  while (used.has(`${kind}-${sequence}`)) sequence++;
  return `${kind}-${sequence}`;
}

function leaf(panelId: string): WorkspaceLeaf {
  return { type: 'leaf', panelId };
}

function stack(root: WorkspaceNode, children: WorkspaceLeaf[], activePanelId: string): WorkspaceStack {
  return { type: 'stack', id: nextNodeId(root, 'stack'), activePanelId, children };
}

function split(root: WorkspaceNode, direction: SplitDirection, children: WorkspaceNode[], sizes: number[]): WorkspaceSplit {
  return { type: 'split', id: nextNodeId(root, 'split'), direction, sizes, children };
}

function normalizeSizes(sizes: number[]): number[] {
  const total = sizes.reduce((sum, size) => sum + Math.max(1, size), 0);
  const normalized = sizes.map(size => (Math.max(1, size) * 100) / total);
  const remainder = 100 - normalized.reduce((sum, size) => sum + size, 0);
  normalized[normalized.length - 1] += remainder;
  return normalized;
}

export function visiblePanelIds(node: WorkspaceNode): string[] {
  if (node.type === 'leaf') return [node.panelId];
  if (node.type === 'stack') return node.children.map(child => child.panelId);
  return node.children.flatMap(visiblePanelIds);
}

function preferredPanels(preset: Exclude<WorkspacePreset, 'custom'>, ids: string[]): string[] {
  const ordered =
    preset === 'writing'
      ? ['outline', 'editor']
      : preset === 'research'
        ? ['outline', 'editor', 'inspector']
        : ['editor', 'review', 'inspector'];
  const selected = ordered.filter((id, index) => ids.includes(id) && ordered.indexOf(id) === index);
  return selected.length ? selected : ids.slice(0, 1);
}

function presetPanelNode(panelIds: string[], activePanelId = panelIds[0]): WorkspaceNode | null {
  const [first] = panelIds;
  if (!first || !activePanelId) return null;
  if (panelIds.length === 1) return leaf(first);
  return {
    type: 'stack',
    id: 'stack-preset-secondary',
    activePanelId,
    children: panelIds.map(leaf),
  };
}

function presetSplit(children: WorkspaceNode[], sizes: number[]): WorkspaceNode {
  const [first] = children;
  if (first && children.length === 1) return first;
  return {
    type: 'split',
    id: 'split-preset-main',
    direction: 'horizontal',
    children,
    sizes: normalizeSizes(sizes),
  };
}

export function createWorkspacePreset(preset: Exclude<WorkspacePreset, 'custom'>, panelIds: string[]): WorkspaceLayout {
  const ids = [...new Set(panelIds.filter(validPanelId))];
  const selected = preferredPanels(preset, ids);
  let root: WorkspaceNode;

  if (selected.length === 0) {
    root = leaf('editor');
  } else if (preset === 'writing') {
    const regions = selected.map(id => leaf(id));
    const sizes =
      selected.length === 3
        ? [18, 60, 22]
        : selected.length === 2 && selected.includes('outline') && selected.includes('editor')
          ? [20, 80]
          : selected.length === 2 && selected.includes('editor') && selected.includes('inspector')
            ? [78, 22]
            : [50, 50];
    root = presetSplit(regions, sizes);
  } else if (preset === 'research') {
    const editor = selected.includes('editor') ? leaf('editor') : null;
    const supportIds = selected.filter(id => id !== 'editor');
    const support = presetPanelNode(supportIds, supportIds.includes('inspector') ? 'inspector' : supportIds[0]);
    root = presetSplit(
      [editor, support].filter((node): node is WorkspaceNode => node !== null),
      [68, 32],
    );
  } else {
    const editor = selected.includes('editor') ? leaf('editor') : null;
    const supportIds = selected.filter(id => id !== 'editor');
    const support = presetPanelNode(supportIds, supportIds.includes('review') ? 'review' : supportIds[0]);
    const regions = [editor, support].filter((node): node is WorkspaceNode => node !== null);
    root = presetSplit(regions, [68, 32]);
  }

  const layout: WorkspaceLayout = {
    version: 1,
    preset,
    root,
    hiddenPanelIds: ids.filter(id => !selected.includes(id)),
  };
  return layout;
}

function removePanel(node: WorkspaceNode, panelId: string): WorkspaceNode | null {
  if (node.type === 'leaf') return node.panelId === panelId ? null : node;
  if (node.type === 'stack') {
    const children = node.children.filter(child => child.panelId !== panelId);
    const [first] = children;
    if (!first) return null;
    if (children.length === 1) return first;
    return {
      ...node,
      children,
      activePanelId: node.activePanelId === panelId ? first.panelId : node.activePanelId,
    };
  }
  const children: WorkspaceNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, index) => {
    const remaining = removePanel(child, panelId);
    if (remaining) {
      children.push(remaining);
      sizes.push(node.sizes[index] ?? 0);
    }
  });
  const [only] = children;
  if (!only) return null;
  if (children.length === 1) return only;
  return { ...node, children, sizes: normalizeSizes(sizes) };
}

export type WorkspacePlacement = 'tab' | DockSide | { kind: 'tab'; position: 'before' | 'after' } | { kind: 'edge'; side: DockSide };
function insertAsTab(node: WorkspaceNode, targetId: string, sourceId: string, root: WorkspaceNode, before = false): WorkspaceNode {
  if (node.type === 'leaf') {
    if (node.panelId !== targetId) return node;
    return stack(root, before ? [leaf(sourceId), node] : [node, leaf(sourceId)], sourceId);
  }
  if (node.type === 'stack') {
    const targetIndex = node.children.findIndex(child => child.panelId === targetId);
    if (targetIndex >= 0) {
      const children = [...node.children];
      children.splice(targetIndex + (before ? 0 : 1), 0, leaf(sourceId));
      return { ...node, children, activePanelId: sourceId };
    }
    return node;
  }
  return { ...node, children: node.children.map(child => insertAsTab(child, targetId, sourceId, root, before)) };
}

function insertBeside(node: WorkspaceNode, targetId: string, sourceId: string, side: DockSide, root: WorkspaceNode): WorkspaceNode {
  const direction: SplitDirection = side === 'left' || side === 'right' ? 'horizontal' : 'vertical';
  const sourceBefore = side === 'left' || side === 'top';
  const combine = (target: WorkspaceNode): WorkspaceSplit =>
    split(root, direction, sourceBefore ? [leaf(sourceId), target] : [target, leaf(sourceId)], [50, 50]);
  if (node.type === 'leaf') return node.panelId === targetId ? combine(node) : node;
  if (node.type === 'stack') {
    if (node.children.some(child => child.panelId === targetId)) return combine(node);
    return node;
  }
  return { ...node, children: node.children.map(child => insertBeside(child, targetId, sourceId, side, root)) };
}

export function moveWorkspacePanel(
  layout: WorkspaceLayout,
  sourceId: string,
  targetId: string,
  placement: WorkspacePlacement,
): WorkspaceLayout {
  const hidden = layout.hiddenPanelIds.includes(sourceId);
  const ids = visiblePanelIds(layout.root);
  if (!hidden && !ids.includes(sourceId)) return layout;
  const remaining = hidden ? layout.root : removePanel(layout.root, sourceId);
  if (!remaining) return layout;
  let root: WorkspaceNode;
  if (typeof placement === 'object' && placement.kind === 'edge') {
    const { side } = placement;
    const first = side === 'left' || side === 'top';
    root = split(
      remaining,
      side === 'left' || side === 'right' ? 'horizontal' : 'vertical',
      first ? [leaf(sourceId), remaining] : [remaining, leaf(sourceId)],
      first ? [24, 76] : [76, 24],
    );
  } else {
    if (sourceId === targetId || !ids.includes(targetId)) return layout;
    root =
      typeof placement === 'object' || placement === 'tab'
        ? insertAsTab(remaining, targetId, sourceId, remaining, typeof placement === 'object' && placement.position === 'before')
        : insertBeside(remaining, targetId, sourceId, placement, remaining);
  }
  const updated = { ...layout, preset: 'custom' as const, root, hiddenPanelIds: layout.hiddenPanelIds.filter(id => id !== sourceId) };
  return validateWorkspaceLayout(updated) ? updated : layout;
}

export function hideWorkspacePanel(layout: WorkspaceLayout, panelId: string): WorkspaceLayout {
  if (!visiblePanelIds(layout.root).includes(panelId) || visiblePanelIds(layout.root).length <= 1) return layout;
  const root = removePanel(layout.root, panelId);
  if (!root) return layout;
  const editorOnlyWriting =
    layout.root.type === 'split' && layout.root.id === WRITING_SUPPORT_SPLIT_ID && root.type === 'leaf' && root.panelId === 'editor';
  return { ...layout, preset: editorOnlyWriting ? 'writing' : 'custom', root, hiddenPanelIds: [...layout.hiddenPanelIds, panelId] };
}

function addToFirstPanel(node: WorkspaceNode, panelId: string, root: WorkspaceNode): WorkspaceNode {
  if (node.type === 'leaf') return stack(root, [node, leaf(panelId)], panelId);
  if (node.type === 'stack') return { ...node, children: [...node.children, leaf(panelId)], activePanelId: panelId };
  return { ...node, children: node.children.map((child, index) => (index === 0 ? addToFirstPanel(child, panelId, root) : child)) };
}

export function showWorkspacePanel(layout: WorkspaceLayout, panelId: string): WorkspaceLayout {
  if (visiblePanelIds(layout.root).includes(panelId) || !validPanelId(panelId)) return layout;
  const base = layout.root;
  // Only splits created for writing tools opt into the new destination.
  // Existing custom trees can have the same shape but different author intent.
  let root: WorkspaceNode;
  if (layout.preset === 'writing' && base.type === 'leaf' && base.panelId === 'editor') {
    root = { type: 'split', id: WRITING_SUPPORT_SPLIT_ID, direction: 'horizontal', children: [base, leaf(panelId)], sizes: [68, 32] };
  } else if (base.type === 'split') {
    const [left, middle, right] = base.children;
    const writingSupport = base.id === WRITING_SUPPORT_SPLIT_ID && base.direction === 'horizontal';
    const editorFirst = left?.type === 'leaf' && left.panelId === 'editor' && base.children.length === 2;
    const writingRegions =
      base.direction === 'horizontal' &&
      left?.type === 'leaf' &&
      left.panelId === 'outline' &&
      middle?.type === 'leaf' &&
      middle.panelId === 'editor';
    if ((layout.preset === 'writing' || writingSupport) && writingRegions && base.children.length === 2) {
      root = {
        ...base,
        id: WRITING_SUPPORT_SPLIT_ID,
        children: [...base.children, leaf(panelId)],
        sizes: writingSupport ? [...base.sizes.map(size => size * 0.74), 26] : [20, 54, 26],
      };
    } else {
      const supportIndex =
        writingSupport && writingRegions && base.children.length === 3 && right?.type !== 'split'
          ? 2
          : editorFirst && (middle?.type === 'stack' || (writingSupport && middle?.type === 'leaf'))
            ? 1
            : 0;
      root = {
        ...base,
        children: base.children.map((child, index) => (index === supportIndex ? addToFirstPanel(child, panelId, base) : child)),
      };
    }
  } else {
    root = addToFirstPanel(base, panelId, base);
  }
  const updated = {
    ...layout,
    preset: 'custom' as const,
    root,
    hiddenPanelIds: layout.hiddenPanelIds.filter(id => id !== panelId),
  };
  return validateWorkspaceLayout(updated) ? updated : layout;
}

export function resizeWorkspaceSplit(
  layout: WorkspaceLayout,
  splitId: string,
  sizes: number[],
  floatingIds: readonly string[] = [],
): WorkspaceLayout {
  if (sizes.some(size => !Number.isFinite(size) || size < 1 || size > 99)) return layout;
  const update = (node: WorkspaceNode): WorkspaceNode => {
    if (node.type !== 'split') return node;
    if (node.id === splitId) {
      const docked = node.children.map(child => visiblePanelIds(child).some(id => !floatingIds.includes(id)));
      if (docked.filter(Boolean).length !== sizes.length) return node;
      const available = node.sizes.reduce((sum, size, index) => sum + (docked[index] ? size : 0), 0);
      let used = 0;
      const normalized = normalizeSizes(node.sizes.map((size, index) => (docked[index] ? ((sizes[used++] ?? 0) * available) / 100 : size)));
      if (node.sizes.every((size, index) => Math.abs(size - (normalized[index] ?? Number.NaN)) < 0.01)) return node;
      return { ...node, sizes: normalized };
    }
    const children = node.children.map(update);
    return children.every((child, index) => child === node.children[index]) ? node : { ...node, children };
  };
  const root = update(layout.root);
  if (root === layout.root) return layout;
  const updated = { ...layout, preset: 'custom' as const, root };
  return validateWorkspaceLayout(updated) ? updated : layout;
}

export function activateWorkspacePanel(layout: WorkspaceLayout, panelId: string): WorkspaceLayout {
  const update = (node: WorkspaceNode): WorkspaceNode => {
    if (node.type === 'leaf') return node;
    if (node.type === 'stack')
      return node.activePanelId !== panelId && node.children.some(child => child.panelId === panelId)
        ? { ...node, activePanelId: panelId }
        : node;
    const children = node.children.map(update);
    return children.every((child, index) => child === node.children[index]) ? node : { ...node, children };
  };
  const root = update(layout.root);
  if (root === layout.root) return layout;
  const updated = { ...layout, preset: 'custom' as const, root };
  return validateWorkspaceLayout(updated) ? updated : layout;
}
