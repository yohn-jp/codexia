import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import type { OutlineTreeDocument } from './DocumentOutlineTree';
import type { MarkdownHeading } from './markdownOutline';

/** The pure shape of the open project's outline. The document list itself is read and owned by `useOutline`. */
export interface OutlineDocument extends PersistenceDocument {
  children: OutlineDocument[];
  misplaced?: boolean;
}

export function documentKindLabel(kind: string): string {
  switch (kind) {
    case 'volume':
      return '巻';
    case 'chapter':
      return '章';
    case 'scene':
      return 'シーン';
    case 'note':
      return 'ノート';
    default:
      return '文書';
  }
}

export function documentMoveTargets(
  documents: readonly PersistenceDocument[],
  selected: PersistenceDocument,
): Array<{ id: string; label: string }> {
  const byId = new Map<string, PersistenceDocument>(
    documents.filter(document => document.projectId === selected.projectId).map(document => [document.id, document]),
  );
  const targets: Array<{ id: string; label: string }> = [];
  const labelCounts = new Map<string, number>();
  for (const target of byId.values()) {
    const visited = new Set<string>();
    const names: string[] = [];
    let ancestor: PersistenceDocument | undefined = target;
    while (ancestor && ancestor.id !== selected.id && !visited.has(ancestor.id)) {
      visited.add(ancestor.id);
      if (names.length < 3) names.push(ancestor.title);
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }
    if (ancestor) continue;
    const prefix = visited.size > names.length ? '… / ' : '';
    const label = `${prefix + names.reverse().join(' / ')} · ${documentKindLabel(target.kind)}`;
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    targets.push({ id: target.id, label });
  }
  return targets.map(target => (labelCounts.get(target.label) === 1 ? target : { ...target, label: `${target.label} · ${target.id}` }));
}

/**
 * The tree may omit siblings (search/zoom) or append virtual Markdown headings. Resolve a displayed gap
 * by its adjacent document IDs in PostgreSQL order, never by the displayed child index itself.
 * A drop on a document (no child index) appends. The API counts positions after removing the source.
 */
export function outlineDropPlacement(
  documents: readonly PersistenceDocument[],
  sourceId: string,
  parentId: string | null,
  children: readonly Pick<OutlineTreeDocument, 'id' | 'headingOffset'>[],
  childIndex: number | undefined,
): { parentId: string | null; position: number } | null {
  const source = documents.find(item => item.id === sourceId);
  if (!source) return null;
  const projectDocuments = documents.filter(item => item.projectId === source.projectId);
  const visited = new Set([sourceId]);
  let ancestor = parentId;
  while (ancestor !== null) {
    const document = projectDocuments.find(item => item.id === ancestor);
    if (!document || visited.has(ancestor)) return null;
    visited.add(ancestor);
    ancestor = document.parentId;
  }
  const siblings = projectDocuments.filter(item => item.parentId === parentId);
  let gap = siblings.length;
  if (childIndex !== undefined) {
    if (childIndex < 0 || childIndex > children.length) return null;
    const previous = children[childIndex - 1];
    const next = children[childIndex];
    // Headings are not movable documents. The gap before the first heading may be the end of the documents.
    if (previous?.headingOffset !== undefined) return null;
    const previousIndex = previous ? siblings.findIndex(item => item.id === previous.id) : -1;
    if (previous && previousIndex < 0) return null;
    if (next && next.headingOffset === undefined) {
      gap = siblings.findIndex(item => item.id === next.id);
      if (gap < 0 || gap <= previousIndex) return null;
    } else if (previous) gap = previousIndex + 1;
  }
  const sourceIndex = siblings.findIndex(item => item.id === sourceId);
  return { parentId, position: gap + 1 - Number(sourceIndex >= 0 && sourceIndex < gap) };
}

/** One choice per document for a single-document scope, named by its place in the outline. */
export function documentScopeOptions(documents: readonly PersistenceDocument[]): Array<{ id: string; label: string }> {
  // A volume or chapter scope covers its own text only, never the documents below it.
  return documentPlaces(documents, kind => documentKindLabel(kind) + (kind === 'volume' || kind === 'chapter' ? 'の本文のみ' : ''));
}

/** The full place of every document by ID. Equal places are told apart by their outline order. */
export function documentPlaceNames(documents: readonly PersistenceDocument[]): Map<string, string> {
  return new Map(documentPlaces(documents, documentKindLabel).map(place => [place.id, place.label]));
}

function documentPlaces(
  documents: readonly PersistenceDocument[],
  kindName: (kind: string) => string,
): Array<{ id: string; label: string }> {
  const options: Array<{ id: string; label: string }> = [];
  const collect = (nodes: readonly OutlineDocument[], ancestors: readonly string[]) => {
    for (const node of nodes) {
      // The title leads so that it stays readable when the closed control cuts the label off.
      const place = ancestors.length ? ` — ${ancestors.join(' / ')}` : '';
      options.push({ id: node.id, label: `${node.title}（${kindName(node.kind)}）${place}` });
      collect(node.children, [...ancestors, node.title]);
    }
  };
  collect(buildDocumentOutline(documents), []);
  const totals = new Map<string, number>();
  for (const { label } of options) totals.set(label, (totals.get(label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return options.map(option => {
    if (totals.get(option.label) === 1) return option;
    const position = (seen.get(option.label) ?? 0) + 1;
    seen.set(option.label, position);
    return { id: option.id, label: `${option.label} 同名の${position}件目（目次順）` };
  });
}

export function buildDocumentOutline(documents: readonly PersistenceDocument[]): OutlineDocument[] {
  const nodes: OutlineDocument[] = documents.map(document => ({ ...document, children: [] }));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const roots: OutlineDocument[] = [];
  for (const node of nodes) {
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (!parent || parent.id === node.id) {
      if (node.parentId) node.misplaced = true;
      roots.push(node);
      continue;
    }
    let cursor: OutlineDocument | undefined = parent;
    let cycle = false;
    const visited = new Set<string>([node.id]);
    while (cursor) {
      if (visited.has(cursor.id)) {
        cycle = true;
        break;
      }
      visited.add(cursor.id);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    if (cycle) {
      node.misplaced = true;
      roots.push(node);
    } else parent.children.push(node);
  }
  // The document list already comes from PostgreSQL in order_key, id order.
  // Grouping preserves that sibling order, including ties and non-ASCII keys.
  return roots;
}

export function filterDocumentOutline(items: readonly OutlineDocument[], query: string): OutlineDocument[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...items];
  return items.flatMap(item => {
    const children = filterDocumentOutline(item.children, normalized);
    return item.title.toLocaleLowerCase().includes(normalized) || children.length > 0 ? [{ ...item, children }] : [];
  });
}

export function findOutlineNode(items: readonly OutlineDocument[], id: string): OutlineDocument | null {
  for (const item of items) {
    if (item.id === id) return item;
    const found = findOutlineNode(item.children, id);
    if (found) return found;
  }
  return null;
}

export function firstOutlineNodeId(items: readonly OutlineDocument[]): string | null {
  return items[0]?.id ?? null;
}

export function buildOutlineTreeItems(
  items: readonly OutlineDocument[],
  active: { document: { id: string } } | null,
  headings: readonly MarkdownHeading[],
): OutlineTreeDocument[] {
  const occupiedIds = new Set<string>();
  const collectDocumentIds = (nodes: readonly OutlineDocument[]) => {
    for (const node of nodes) {
      occupiedIds.add(node.id);
      collectDocumentIds(node.children);
    }
  };
  collectDocumentIds(items);

  const headingRoots: OutlineTreeDocument[] = [];
  // OutlineDocument contains metadata only. Derive headings from the active
  // editor's already-loaded markdown instead of reading every inactive revision
  // during outline refresh; switching documents rebuilds this projection.
  if (active) {
    const stack: Array<{ level: number; node: OutlineTreeDocument }> = [];
    for (const heading of headings) {
      let id = `${active.document.id}:heading:${heading.offset}`;
      while (occupiedIds.has(id)) id = `heading:${id}`;
      occupiedIds.add(id);
      const node: OutlineTreeDocument = {
        id,
        title: heading.title,
        kind: 'heading',
        children: [],
        headingDocumentId: active.document.id,
        headingOffset: heading.offset,
        headingLevel: heading.level,
        headingLine: heading.line,
      };
      while (stack.length && stack[stack.length - 1]?.level >= heading.level) stack.pop();
      const parent = stack[stack.length - 1]?.node;
      if (parent) parent.children.push(node);
      else headingRoots.push(node);
      stack.push({ level: heading.level, node });
    }
  }

  const convert = (nodes: readonly OutlineDocument[]): OutlineTreeDocument[] =>
    nodes.map(document => ({
      id: document.id,
      title: document.title,
      kind: document.kind,
      ...(document.misplaced ? { misplaced: true } : {}),
      children: [...convert(document.children), ...(document.id === active?.document.id ? headingRoots : [])],
    }));
  return convert(items);
}

export function findOutlineTreeItem(items: readonly OutlineTreeDocument[], id: string): OutlineTreeDocument | null {
  for (const item of items) {
    if (item.id === id) return item;
    const found = findOutlineTreeItem(item.children, id);
    if (found) return found;
  }
  return null;
}

export function outlineAncestors(
  items: readonly OutlineDocument[],
  id: string,
  ancestors: OutlineDocument[] = [],
): OutlineDocument[] | null {
  for (const item of items) {
    if (item.id === id) return ancestors;
    const found = outlineAncestors(item.children, id, [...ancestors, item]);
    if (found) return found;
  }
  return null;
}
