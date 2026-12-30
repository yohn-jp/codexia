import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import {
  AssistiveDndState,
  type DragTarget,
  dragAndDropFeature,
  hotkeysCoreFeature,
  type ItemInstance,
  keyboardDragAndDropFeature,
  renamingFeature,
  syncDataLoaderFeature,
} from '@headless-tree/core';
import { useTree } from '@headless-tree/react';
import { type ReactNode, useEffect, useMemo } from 'react';
import { visuallyHidden } from '../ui/visually-hidden.css';
import * as outline from './DocumentOutlineTree.css';
import { outlineDropPlacement } from './outline-projection';
import { ProposalMarker } from './proposals/SubjectProposals';

const ROOT_ID = 'codexia:outline-root';

export interface OutlineTreeDocument {
  id: string;
  title: string;
  kind: string;
  children: OutlineTreeDocument[];
  misplaced?: boolean;
  headingDocumentId?: string;
  headingOffset?: number;
  headingLevel?: number;
  headingLine?: number;
}

interface Props {
  items: OutlineTreeDocument[];
  documents: readonly PersistenceDocument[];
  selectedId: string;
  focusedId: string;
  onFocusedIdChange: (id: string) => void;
  collapsedIds: ReadonlySet<string>;
  onCollapsedIdsChange: (update: (previous: Set<string>) => Set<string>) => void;
  forceExpanded: boolean;
  busy: boolean;
  onSelect: (id: string) => void;
  onSelectHeading: (documentId: string, offset: number) => void;
  onZoom: (id: string) => void;
  onActions: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onMove: (id: string, parentId: string | null, position: number) => Promise<void>;
  kindLabel: (kind: string) => string;
}

/** A projection of PostgreSQL's document hierarchy. Headless Tree never owns the data. */
export function DocumentOutlineTree({
  items,
  documents,
  selectedId,
  focusedId,
  onFocusedIdChange,
  collapsedIds,
  onCollapsedIdsChange,
  forceExpanded,
  busy,
  onSelect,
  onSelectHeading,
  onZoom,
  onActions,
  onRename,
  onMove,
  kindLabel,
}: Props) {
  const index = useMemo(() => {
    const byId = new Map<string, OutlineTreeDocument>();
    const folders: string[] = [];
    const visit = (nodes: OutlineTreeDocument[]) => {
      for (const node of nodes) {
        byId.set(node.id, node);
        if (node.children.length) folders.push(node.id);
        visit(node.children);
      }
    };
    visit(items);
    return { byId, folders, roots: items.map(item => item.id) };
  }, [items]);
  const expandedItems = useMemo(
    () => index.folders.filter(id => forceExpanded || !collapsedIds.has(id)),
    [index, forceExpanded, collapsedIds],
  );

  const effectiveFocusedId =
    focusedId && index.byId.has(focusedId) ? focusedId : selectedId && index.byId.has(selectedId) ? selectedId : (index.roots[0] ?? null);

  const dropPlacement = (dragged: ItemInstance<OutlineTreeDocument>[], target: DragTarget<OutlineTreeDocument>) => {
    const source = dragged[0];
    if (busy || dragged.length !== 1 || !source || source.getItemData().headingOffset !== undefined) return null;
    if (target.item.getItemData().headingOffset !== undefined) return null;
    const parentId = target.item.getId() === ROOT_ID ? null : target.item.getId();
    return outlineDropPlacement(
      documents,
      source.getId(),
      parentId,
      'childIndex' in target ? target.item.getChildren().map(item => item.getItemData()) : [],
      'childIndex' in target ? target.childIndex : undefined,
    );
  };

  const tree = useTree<OutlineTreeDocument>({
    rootItemId: ROOT_ID,
    dataLoader: {
      getItem: id => index.byId.get(id) ?? { id, title: '', kind: 'root', children: [] },
      getChildren: id => (id === ROOT_ID ? index.roots : (index.byId.get(id)?.children.map(node => node.id) ?? [])),
    },
    getItemName: item => item.getItemData().title,
    isItemFolder: item => item.getId() === ROOT_ID || item.getItemData().children.length > 0,
    state: {
      expandedItems,
      focusedItem: effectiveFocusedId,
    },
    setFocusedItem: next => {
      const value = typeof next === 'function' ? next(focusedId || null) : next;
      onFocusedIdChange(value ?? '');
    },
    setExpandedItems: next => {
      if (forceExpanded) return;
      onCollapsedIdsChange(previous => {
        const current = index.folders.filter(id => !previous.has(id));
        const updated = typeof next === 'function' ? next(current) : next;
        const keepExpanded = new Set(updated);
        const result = new Set(previous);
        for (const id of index.folders) {
          if (keepExpanded.has(id)) result.delete(id);
          else result.add(id);
        }
        return result;
      });
    },
    onPrimaryAction: item => {
      if (item.getId() === ROOT_ID) return;
      const node = item.getItemData();
      if (node.headingOffset !== undefined && node.headingDocumentId) onSelectHeading(node.headingDocumentId, node.headingOffset);
      else onSelect(item.getId());
    },
    onRename: (item, title) => {
      const normalized = title.trim();
      if (normalized && normalized !== item.getItemData().title && !busy) onRename(item.getId(), normalized);
    },
    canRename: item => !busy && item.getId() !== ROOT_ID && item.getItemData().headingOffset === undefined,
    indent: 20,
    canReorder: true,
    seperateDragHandle: true,
    hotkeys: {
      // The library default Ctrl+Shift+D opens the Chromium bookmark-all-tabs command.
      startDrag: { hotkey: 'Shift+Space', isEnabled: current => !current.getState().dnd },
      cancelDrag: {
        hotkey: 'Escape',
        isEnabled: current => Boolean(current.getState().dnd),
        handler: (_event, current) => {
          const source = current.getState().dnd?.draggedItems?.[0];
          current.stopKeyboardDrag();
          source?.setFocused();
          source?.getElement()?.focus();
        },
      },
    },
    canDrag: dragged =>
      !busy && dragged.length === 1 && dragged[0]?.getId() !== ROOT_ID && dragged[0]?.getItemData().headingOffset === undefined,
    canDrop: (dragged, target) => dropPlacement(dragged, target) !== null,
    onDrop: (dragged, target) => {
      const placement = dropPlacement(dragged, target);
      const source = dragged[0];
      if (!source || !placement) return;
      const document = documents.find(item => item.id === source.getId());
      if (!document) return;
      const currentPosition =
        documents
          .filter(item => item.projectId === document.projectId && item.parentId === document.parentId)
          .findIndex(item => item.id === document.id) + 1;
      if (placement.parentId === document.parentId && placement.position === currentPosition) return;
      // Headless Tree restores focus when onDrop returns; finish that interaction before the asynchronous write.
      // The structure command owns focus retained across the write and must not reclaim a newer editor focus.
      void onMove(source.getId(), placement.parentId, placement.position);
    },
    features: [syncDataLoaderFeature, hotkeysCoreFeature, renamingFeature, dragAndDropFeature, keyboardDragAndDropFeature],
  });

  // Reconcile the immutable PostgreSQL projection after a committed refresh.
  useEffect(() => {
    if (tree.getState().dnd?.draggedItems) tree.stopKeyboardDrag();
    tree.rebuildTree();
  }, [items, tree]);
  tree.getItems(); // Populate stable item metadata before requesting ARIA properties.
  const dragTarget = tree.getDragTarget();
  const dragged = tree.getState().dnd?.draggedItems;
  const placement = dragTarget && dragged ? dropPlacement(dragged, dragTarget) : null;
  const keyboardDrag =
    tree.getState().assistiveDndState === AssistiveDndState.Started || tree.getState().assistiveDndState === AssistiveDndState.Dragging;

  const renderBranch = (nodeIds: string[]): ReactNode =>
    nodeIds.map(id => {
      const item = tree.getItemInstance(id);
      const node = index.byId.get(id);
      if (!node) return null;
      const isHeading = node.headingOffset !== undefined;
      const hasChildren = node.children.length > 0;
      const expanded = item.isExpanded();
      const dropTarget = !isHeading && item.isUnorderedDragTarget();
      const renaming = item.isRenaming();
      return (
        <li
          key={id}
          role="none"
          className={`pg-outline-item ${outline.item}`}
          data-kind={node.kind}
          data-document-id={!isHeading ? id : undefined}
          data-heading-offset={isHeading ? node.headingOffset : undefined}
          data-outline-node-kind={isHeading ? 'heading' : 'document'}
          data-drop-target={dropTarget ? 'true' : undefined}
        >
          <div className={`pg-outline-row${isHeading ? ' is-heading' : ''} ${outline.row({ heading: isHeading, dropTarget })}`}>
            {hasChildren ? (
              <button
                type="button"
                className={`pg-outline-toggle ${outline.toggle}`}
                tabIndex={-1}
                aria-label={expanded ? `${node.title}を折りたたむ` : `${node.title}を展開`}
                aria-expanded={expanded}
                onClick={event => {
                  event.stopPropagation();
                  if (expanded) item.collapse();
                  else item.expand();
                }}
              >
                {expanded ? '⌄' : '›'}
              </button>
            ) : (
              <span className={`pg-outline-spacer ${outline.spacer}`} aria-hidden="true" />
            )}
            {renaming ? (
              <input
                {...item.getRenameInputProps()}
                className={`pg-outline-rename ${outline.renameInput}`}
                aria-label={`${node.title}の名前を変更`}
              />
            ) : (
              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: `item.getProps()` supplies role="treeitem" at runtime, which supports aria-selected.
              <button
                {...item.getProps()}
                type="button"
                data-ux-control={!isHeading ? 'OUT-01.B' : undefined}
                className={`pg-outline-document${isHeading ? ' pg-outline-heading' : ''}${!isHeading && id === selectedId ? ' is-selected' : ''} ${outline.documentItem}`}
                aria-current={!isHeading && id === selectedId ? 'page' : undefined}
                aria-selected={!isHeading && id === selectedId}
                aria-label={
                  isHeading
                    ? `${node.title || '見出しなし'}、見出しレベル${node.headingLevel}、${node.headingLine}行目`
                    : `${node.title} ${node.misplaced ? `未配置 · ${kindLabel(node.kind)}` : kindLabel(node.kind)}`
                }
                onFocus={() => item.setFocused()}
                onContextMenu={event => {
                  if (isHeading || busy || event.ctrlKey) return;
                  event.preventDefault();
                  event.currentTarget.focus();
                  onActions(id);
                }}
                onKeyDownCapture={event => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (!isHeading && !busy && event.shiftKey && event.key === 'F10') {
                    event.preventDefault();
                    event.stopPropagation();
                    onActions(id);
                    return;
                  }
                  // WAI-ARIA tree: ArrowRight on a leaf is a no-op. Headless Tree's
                  // default shortcut advances to the next item; Codexia's existing
                  // editor-outline contract must not unexpectedly move focus.
                  if (!hasChildren && event.key === 'ArrowRight') {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
                onClick={() => {
                  item.setFocused();
                  item.primaryAction();
                }}
              >
                <span className={outline.documentTitle}>{isHeading && !node.title ? `見出し H${node.headingLevel}` : node.title}</span>
                <small className={outline.meta({ selected: !isHeading && id === selectedId, actions: !isHeading })}>
                  {isHeading
                    ? `見出し H${node.headingLevel} · ${node.headingLine}行目`
                    : node.misplaced
                      ? `未配置 · ${kindLabel(node.kind)}`
                      : kindLabel(node.kind)}
                </small>
              </button>
            )}
            {!isHeading && !renaming && hasChildren && (
              <button
                type="button"
                tabIndex={id === effectiveFocusedId ? 0 : -1}
                className={`pg-outline-zoom ${outline.zoom}`}
                aria-label={`${node.title}を拡大`}
                onClick={() => onZoom(id)}
              >
                拡大
              </button>
            )}
            {!isHeading && !renaming && (
              <button
                {...item.getDragHandleProps()}
                type="button"
                className={`pg-outline-drag ${outline.drag}`}
                tabIndex={id === effectiveFocusedId ? 0 : -1}
                aria-label={`${node.title}を移動`}
                title="ドラッグ、または Shift+Space で移動（↑↓・Enter・Esc）"
                disabled={busy}
                onFocus={() => item.setFocused()}
              >
                ⋮⋮
              </button>
            )}
            {!isHeading && !renaming && (
              <button
                type="button"
                className={outline.actions}
                tabIndex={id === effectiveFocusedId ? 0 : -1}
                aria-label={`${node.title}の名前・移動先を変更`}
                aria-haspopup="dialog"
                title="名前・移動先を変更（Shift+F10）"
                disabled={busy}
                onFocus={() => item.setFocused()}
                onClick={() => onActions(id)}
              >
                ⋯
              </button>
            )}
          </div>
          {!isHeading && !renaming && (
            <div className={outline.proposal}>
              <ProposalMarker subject={{ kind: 'document', id }} label={node.title} tabIndex={id === effectiveFocusedId ? 0 : -1} />
            </div>
          )}
          {Boolean(hasChildren && expanded) && (
            // biome-ignore lint/a11y/useSemanticElements: The WAI-ARIA tree pattern nests treeitems in a role="group" list; a fieldset would be a form grouping.
            <ul role="group" className={`pg-document-children ${outline.children}`}>
              {renderBranch(node.children.map(child => child.id))}
            </ul>
          )}
        </li>
      );
    });

  return (
    <>
      <ul
        {...tree.getContainerProps('作品の構成')}
        className={`pg-document-list pg-document-outline-tree ${outline.list}`}
        onKeyDownCapture={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) event.stopPropagation();
        }}
      >
        {renderBranch(index.roots)}
        {placement !== null && dragTarget !== null && 'childIndex' in dragTarget ? (
          <li
            role="none"
            aria-hidden="true"
            className={`pg-outline-insert-line ${outline.insertLine}`}
            // biome-ignore lint/style/noInlineStyles: Headless Tree calculates the transient drop geometry.
            style={tree.getDragLineStyle()}
          />
        ) : null}
      </ul>
      <span role="status" className={visuallyHidden}>
        {keyboardDrag && placement
          ? `移動先：${documents.find(item => item.id === placement.parentId)?.title ?? '作品の直下'} の ${placement.position} 番目。上下キーで選択、Enterで確定、Escで取消し。`
          : ''}
      </span>
    </>
  );
}
