import {
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Group, type GroupImperativeHandle, Panel, Separator } from 'react-resizable-panels';
import type { UiMode } from '../application/navigation';
import { Button } from '../ui/Button';
import { buttonStyle } from '../ui/button.css';
import { CommandMenu } from '../ui/CommandMenu';
import { CommandSearch, type CommandSource } from '../ui/CommandSearch';
import { type CommandCandidate, createCommandGate } from '../ui/command-contract';
import { StatusMessage } from '../ui/StatusMessage';
import type { WorkspaceCommands, WorkspacePanel, WorkspacePanelRequest } from './contracts';
import { FrameActions } from './FrameActions';
import type { FloatingPanelLayout } from './floating';
import { panelGroupLabels, workspaceLabels } from './labels';
import {
  activateWorkspacePanel,
  createWorkspacePreset,
  hideWorkspacePanel,
  moveWorkspacePanel,
  resizeWorkspaceSplit,
  showWorkspacePanel,
  visiblePanelIds,
  type WorkspaceLayout,
  type WorkspaceNode,
  type WorkspacePreset,
} from './layout';
import { beginPanelDrag, floatingPosition, homeBounds, type PlacementInput, placementZones } from './panel-drag';
import {
  loadRecentPanelIds,
  loadWorkspaceSnapshot,
  presetTitle,
  recordRecentPanel,
  saveWorkspaceSnapshot,
  type WorkspaceLoad,
  type WorkspaceSnapshot,
  type WorkspaceStorage,
} from './persistence';
import * as styles from './Workspace.css';

interface WorkspaceProps {
  scope: string;
  referenceScope?: string;
  mode: UiMode;
  panels: readonly WorkspacePanel[];
  onActivePanelChange?: (panelId: string) => void;
  beforeLayoutChange?: () => Promise<boolean>;
  commands?: Ref<WorkspaceCommands>;
  commandSource?: CommandSource;
  chrome?: ReactNode;
}

function browserStorage(): WorkspaceStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function loadFor(scope: string, mode: UiMode, panelIds: string[]): WorkspaceLoad {
  const storage = browserStorage();
  if (!storage) return { layout: createWorkspacePreset('writing', panelIds), floating: [], state: 'unavailable' };
  return loadWorkspaceSnapshot(storage, scope, mode, panelIds);
}

type WorkspacePersistenceState = WorkspaceLoad['state'] | 'write-failed';

function persistWorkspace(
  scope: string,
  mode: 'desktop',
  snapshot: WorkspaceSnapshot,
  panelIds: string[],
  state: WorkspacePersistenceState,
  pending: boolean,
): WorkspacePersistenceState {
  if (state === 'invalid') return state;
  const storage = browserStorage();
  if (!storage) return state === 'unavailable' ? state : 'write-failed';
  if (state === 'unavailable') {
    // Reading failed at load. Check the existing value before writing a layout based on the fallback.
    const restored = loadWorkspaceSnapshot(storage, scope, mode, panelIds).state;
    if (restored === 'invalid' || restored === 'unavailable' || !pending) return restored;
  }
  return saveWorkspaceSnapshot(storage, scope, mode, snapshot) ? 'valid' : 'write-failed';
}
function dockView(layout: WorkspaceLayout, floating: FloatingPanelLayout[], returning?: string): WorkspaceLayout {
  return floating.reduce(
    (view, panel) => (panel.home && panel.panelId !== returning ? hideWorkspacePanel(view, panel.panelId) : view),
    layout,
  );
}

function firstActivePanel(node: WorkspaceNode): string {
  if (node.type === 'leaf') return node.panelId;
  if (node.type === 'stack') return node.activePanelId;
  const [first] = node.children;
  if (!first) throw new Error('A workspace split must contain at least one child');
  return firstActivePanel(first);
}

/** Only displayed reference, docked and floating frames can receive focus without a layout change. */
function displayedFrame(root: HTMLElement | null, id: string): HTMLElement | undefined {
  const reference = root?.querySelector<HTMLElement>('[data-reference-panel]');
  if (reference?.dataset.referencePanel === id && !reference.hidden) return reference;
  return Array.from(root?.querySelectorAll<HTMLElement>('[data-workspace-panel], [data-floating-panel]') ?? []).find(
    frame => (frame.dataset.workspacePanel ?? frame.dataset.floatingPanel) === id,
  );
}

function panelIdentity(node: WorkspaceNode): string {
  return node.type === 'leaf' ? node.panelId : node.id;
}

function domId(prefix: string, panelId: string): string {
  return `${prefix}-${Array.from(panelId)
    .map(char => (/[A-Za-z0-9_-]/.test(char) ? char : `-${char.codePointAt(0)?.toString(16)}-`))
    .join('')}`;
}

function panelVariant(panelId: string, maximized: boolean, elsewhere: boolean): keyof typeof styles.panel {
  const editor = panelId === 'editor';
  if (maximized) return editor ? 'editor-maximized' : 'maximized';
  if (elsewhere) return editor ? 'editor-elsewhere' : 'plain-elsewhere';
  return editor ? 'editor' : 'plain';
}

function headingVariant(panelId: string, layoutEditing: boolean, tabbed: boolean): keyof typeof styles.panelHeading {
  if (layoutEditing) return 'editing';
  return tabbed || panelId === 'editor' ? 'hidden' : 'plain';
}

function bodyVariant(panelId: string): keyof typeof styles.panelBody {
  if (panelId === 'editor') return 'editor';
  return panelId === 'outline' ? 'outline' : 'plain';
}

function moveContainer(target: HTMLElement, container: HTMLElement): void {
  const moveBeforeTarget = target as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
  if (target.isConnected && container.isConnected && typeof moveBeforeTarget.moveBefore === 'function')
    moveBeforeTarget.moveBefore(container, null);
  else target.append(container);
}

// The frame owns the scroll offset, so preserved content loses it when it moves to another frame.
const preservedScroll = new WeakMap<HTMLElement, { key: string | undefined; left: number; top: number }>();

function PreservedPanelSlot({
  container,
  parkingRef,
  scrollKey,
}: {
  container: HTMLElement;
  parkingRef?: RefObject<HTMLDivElement | null>;
  scrollKey?: string;
}): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollKeyRef = useRef(scrollKey);
  useLayoutEffect(() => {
    scrollKeyRef.current = scrollKey;
  }, [scrollKey]);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const frameBody = host.closest<HTMLElement>('.st-workspace-panel-body,.st-workspace-float-content');
    container.hidden = false;
    container.inert = false;
    container.removeAttribute('aria-hidden');
    moveContainer(host, container);
    const saved = preservedScroll.get(container);
    if (saved && saved.key === scrollKeyRef.current) frameBody?.scrollTo(saved.left, saved.top);
    return () => {
      // Read before the content is hidden: an empty frame has no offset.
      if (frameBody) preservedScroll.set(container, { key: scrollKeyRef.current, left: frameBody.scrollLeft, top: frameBody.scrollTop });
      container.hidden = true;
      container.inert = true;
      container.setAttribute('aria-hidden', 'true');
      if (parkingRef?.current && container.parentElement === host) moveContainer(parkingRef.current, container);
    };
  }, [container, parkingRef]);
  return <div className="st-workspace-preserved-panel-slot" ref={hostRef} />;
}

function PanelContent({ panel }: { panel?: WorkspacePanel }): ReactNode {
  if (!panel)
    return (
      <p className={`${styles.unavailable} st-workspace-unavailable`}>
        このパネルは現在利用できません。「レイアウト」で配置編集を開始してパネルを閉じるか、機能を再度有効にしてください。
      </p>
    );
  if (panel.preserveContainer)
    return <PreservedPanelSlot container={panel.preserveContainer} parkingRef={panel.preserveParkingRef} scrollKey={panel.scrollKey} />;
  return null; // RetainedPanel mounts the content once and registers its stable container.
}

/** The layout moves the slot, not the placed panel's React tree. */
function RetainedPanel({ panel, container }: { panel: WorkspacePanel; container: HTMLElement }): ReactNode {
  useEffect(() => () => container.remove(), [container]);
  return createPortal(panel.render(), container);
}

interface PanelFrameProps {
  tabbed?: boolean;
  panelId: string;
  panel?: WorkspacePanel;
  layoutEditing: boolean;
  canHide: boolean;
  onHide(panelId: string): void;
  onFloat(panelId: string, button: HTMLButtonElement): void;
  onMaximize(panelId: string): void;
  maximized: boolean;
  maximizedElsewhere: boolean;
}

function PanelFrame({
  tabbed = false,
  panelId,
  panel,
  layoutEditing,
  canHide,
  onHide,
  onFloat,
  onMaximize,
  maximized,
  maximizedElsewhere,
}: PanelFrameProps): ReactNode {
  const title = panel?.title ?? panelId;

  return (
    <section
      className={`${styles.panel[panelVariant(panelId, maximized, maximizedElsewhere)]} st-workspace-panel${maximized ? ' is-maximized' : ''}${maximizedElsewhere ? ` ${styles.coveredByMaximized}` : ''}`}
      tabIndex={-1}
      data-workspace-panel={panelId}
      inert={maximizedElsewhere}
      aria-labelledby={domId('st-workspace-heading', panelId)}
    >
      <header
        tabIndex={layoutEditing ? 0 : undefined}
        className={`${styles.panelHeading[headingVariant(panelId, layoutEditing, tabbed && !maximized)]} st-workspace-panel-heading`}
      >
        <h2 className={styles.panelTitle} id={domId('st-workspace-heading', panelId)}>
          {title}
        </h2>

        <FrameActions
          title={title}
          editing={layoutEditing}
          maximized={maximized}
          canMove={canHide}
          onPlace={button => onFloat(panelId, button)}
          onMaximize={() => onMaximize(panelId)}
          onHide={layoutEditing ? () => onHide(panelId) : undefined}
        />
      </header>
      <div className={`${styles.panelBody[bodyVariant(panelId)]} st-workspace-panel-body`}>
        <PanelContent panel={panel} />
      </div>
    </section>
  );
}

interface TreeViewProps {
  node: WorkspaceNode;
  mode: UiMode;
  layoutEditing: boolean;
  depth: number;
  catalog: ReadonlyMap<string, WorkspacePanel>;
  visibleCount: number;
  onActivate(panelId: string): Promise<boolean>;
  onHide(panelId: string): void;
  onResize(splitId: string, sizes: number[]): void;
  onFloat(panelId: string, button: HTMLButtonElement): void;
  onMaximize(panelId: string): void;
  maximizedPanelId: string | null;
  presetRevision: number;
}

function describeNode(node: WorkspaceNode, catalog: ReadonlyMap<string, WorkspacePanel>): string {
  return visiblePanelIds(node)
    .map(panelId => catalog.get(panelId)?.title ?? panelId)
    .join('、');
}

function WorkspaceTree({
  node,
  mode,
  layoutEditing,
  depth,
  catalog,
  visibleCount,
  onActivate,
  onHide,
  onResize,
  onFloat,
  onMaximize,
  maximizedPanelId,
  presetRevision,
}: TreeViewProps): ReactNode {
  const groupRef = useRef<GroupImperativeHandle | null>(null);
  const stackTabsRef = useRef<HTMLDivElement | null>(null);
  const keyboardTabFocus = useRef<HTMLButtonElement | null>(null);
  const focusCommittedTab = useCallback(() => {
    const target = keyboardTabFocus.current;
    if (!target) return;
    if (target.isConnected && target.getAttribute('aria-selected') !== 'true') return;
    keyboardTabFocus.current = null;
    if (target.isConnected) target.focus();
  }, []);
  // The layout of the committed split, read when a preset is applied, not mirrored into a ref while rendering.
  const applyPresetLayout = useEffectEvent(() => {
    if (node.type !== 'split') return;
    groupRef.current?.setLayout(
      Object.fromEntries(node.children.map((_, index) => [`st-workspace-panel-${node.id}-${index}`, node.sizes[index] ?? 0])),
    );
  });
  useLayoutEffect(() => {
    if (presetRevision > 0) applyPresetLayout();
  }, [presetRevision]);
  useLayoutEffect(() => {
    if (node.type !== 'stack') return;
    focusCommittedTab();
    const tabs = stackTabsRef.current;
    const selected = tabs?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!tabs || !selected) return;
    const viewport = tabs.getBoundingClientRect();
    const tab = selected.getBoundingClientRect();
    if (tab.left < viewport.left) tabs.scrollLeft -= viewport.left - tab.left;
    else if (tab.right > viewport.right) tabs.scrollLeft += tab.right - viewport.right;
  }, [node.type === 'stack' ? node.activePanelId : null, focusCommittedTab]);

  if (node.type === 'leaf') {
    return (
      <PanelFrame
        panelId={node.panelId}
        panel={catalog.get(node.panelId)}
        layoutEditing={layoutEditing}
        canHide={visibleCount > 1}
        onHide={onHide}
        onFloat={onFloat}
        onMaximize={onMaximize}
        maximized={maximizedPanelId === node.panelId}
        maximizedElsewhere={maximizedPanelId !== null && maximizedPanelId !== node.panelId}
      />
    );
  }
  if (node.type === 'stack') {
    return (
      <div className={`${styles.stack} st-workspace-stack`}>
        <div className={`${styles.tabBar}${maximizedPanelId ? ` ${styles.coveredByMaximized}` : ''}`} inert={maximizedPanelId !== null}>
          <div className={`${styles.tabs} st-workspace-tabs`} role="tablist" aria-label={workspaceLabels.panelTabs} ref={stackTabsRef}>
            {node.children.map(child => {
              const panel = catalog.get(child.panelId);
              const title = panel?.title ?? child.panelId;
              const selected = node.activePanelId === child.panelId;
              const tabId = domId('st-workspace-tab', child.panelId);
              return (
                <button
                  className={`${styles.tab} st-workspace-tab`}
                  id={tabId}
                  key={child.panelId}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  data-panel-tab={child.panelId}
                  onClick={event => {
                    // Mouse-down on the selected tab defers focus until we know this was a click, not a drag.
                    if (selected) {
                      event.currentTarget.focus({ preventScroll: true });
                      return;
                    }
                    const tablist = event.currentTarget.closest<HTMLElement>('[role="tablist"]');
                    void onActivate(child.panelId).then(allowed => {
                      if (!allowed && tablist?.isConnected) {
                        tablist.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
                      }
                    });
                  }}
                  onKeyDown={event => {
                    const currentIndex = node.children.findIndex(item => item.panelId === child.panelId);
                    let nextIndex = currentIndex;
                    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % node.children.length;
                    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex + node.children.length - 1) % node.children.length;
                    else if (event.key === 'Home') nextIndex = 0;
                    else if (event.key === 'End') nextIndex = node.children.length - 1;
                    else return;
                    event.preventDefault();
                    const next = node.children[nextIndex];
                    if (!next) return;
                    const trigger = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=tab]')[nextIndex];
                    void onActivate(next.panelId).then(allowed => {
                      if (!allowed || !trigger?.isConnected) return;
                      // The guard and React's DOM commit can settle in either order.
                      keyboardTabFocus.current = trigger;
                      focusCommittedTab();
                    });
                  }}
                >
                  {title}
                </button>
              );
            })}
          </div>
          {node.children.length > 3 ? (
            <select
              className={styles.tabPicker}
              aria-label="開いているパネルを選ぶ"
              value=""
              onChange={event => void onActivate(event.target.value)}
            >
              <option value="" disabled>
                一覧
              </option>
              {node.children.map(child => (
                <option key={child.panelId} value={child.panelId}>
                  {catalog.get(child.panelId)?.title ?? child.panelId}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        <div
          className={`${styles.tabPanel} st-workspace-tab-panel`}
          id={domId('st-workspace-pane', node.activePanelId)}
          role="tabpanel"
          aria-labelledby={domId('st-workspace-tab', node.activePanelId)}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: A tabpanel must be focusable for keyboard users when tabbing from its tab.
          tabIndex={0}
        >
          <PanelFrame
            tabbed
            panelId={node.activePanelId}
            panel={catalog.get(node.activePanelId)}
            layoutEditing={layoutEditing}
            canHide={visibleCount > 1}
            onHide={onHide}
            onFloat={onFloat}
            onMaximize={onMaximize}
            maximized={maximizedPanelId === node.activePanelId}
            maximizedElsewhere={maximizedPanelId !== null && maximizedPanelId !== node.activePanelId}
          />
        </div>
      </div>
    );
  }

  return (
    <Group
      groupRef={groupRef}
      className={`${styles.split[node.direction]} st-workspace-split st-workspace-split-${node.direction}`}
      id={`st-workspace-${node.id}`}
      orientation={node.direction}
      onLayoutChanged={(layout, { isUserInteraction, requestedLayout }) => {
        if (!isUserInteraction) return;
        const sizes = requestedLayout ?? layout;
        onResize(
          node.id,
          node.children.map((_, index) => sizes[`st-workspace-panel-${node.id}-${index}`] ?? node.sizes[index] ?? 0),
        );
      }}
    >
      {node.children.flatMap((child, index) => [
        <Panel
          key={child.type === 'leaf' ? child.panelId : child.id}
          id={`st-workspace-panel-${node.id}-${index}`}
          defaultSize={`${node.sizes[index]}%`}
          minSize={visiblePanelIds(child).includes('editor') ? '260px' : '180px'}
          className={`${styles.resizablePanel} st-workspace-resizable-panel`}
        >
          <WorkspaceTree
            node={child}
            mode={mode}
            layoutEditing={layoutEditing}
            depth={depth + 1}
            catalog={catalog}
            visibleCount={visibleCount}
            onActivate={onActivate}
            onHide={onHide}
            onResize={onResize}
            onFloat={onFloat}
            onMaximize={onMaximize}
            maximizedPanelId={maximizedPanelId}
            presetRevision={presetRevision}
          />
        </Panel>,
        ...(index < node.children.length - 1
          ? [
              <Separator
                key={JSON.stringify([
                  node.id,
                  child.type,
                  panelIdentity(child),
                  node.children[index + 1]?.type ?? null,
                  node.children[index + 1] ? panelIdentity(node.children[index + 1]) : null,
                ])}
                className={`${styles.resizeHandle[node.direction]} st-workspace-resize-handle st-workspace-resize-${node.direction}${maximizedPanelId ? ` ${styles.coveredByMaximized}` : ''}`}
                aria-label={
                  depth === 0 && index === 0
                    ? node.direction === 'horizontal'
                      ? '左右のパネル幅を変更'
                      : '上下のパネル高さを変更'
                    : `「${describeNode(node.children[index] as WorkspaceNode, catalog)}」と「${describeNode(node.children[index + 1] as WorkspaceNode, catalog)}」の間の幅を変更`
                }
                aria-orientation={node.direction === 'horizontal' ? 'vertical' : 'horizontal'}
              />,
            ]
          : []),
      ])}
    </Group>
  );
}

interface FloatingFrameProps {
  record: FloatingPanelLayout;
  panel?: WorkspacePanel;
  onMove(panelId: string, left: number, top: number): void;
  onResize(panelId: string, width: number, height: number): void;
  onDock(panelId: string, button: HTMLButtonElement): void;
  onMaximize(panelId: string): void;
  maximized: boolean;
  maximizedElsewhere: boolean;
}
/** Chromium's native resizer writes inline pixels while the pointer is held. Commit only on release. */
function observeFloatingResize(frame: HTMLElement, pointerId: number, commit: (width: number, height: number) => void): AbortController {
  const session = new AbortController();
  const options = { capture: true, signal: session.signal };
  const { width, height } = frame.style;
  const abort = () => session.abort();
  session.signal.addEventListener('abort', () => {
    frame.style.width = width;
    frame.style.height = height;
  });
  window.addEventListener(
    'blur',
    event => {
      if (event.target === window) abort();
    },
    options,
  );
  window.addEventListener(
    'pointercancel',
    event => {
      if (event.pointerId === pointerId) abort();
    },
    options,
  );
  window.addEventListener(
    'pointerup',
    event => {
      if (event.pointerId !== pointerId) return;
      const measured = { width: frame.style.width, height: frame.style.height };
      abort();
      if (measured.width !== width || measured.height !== height) {
        commit(Math.round(Number.parseFloat(measured.width)), Math.round(Number.parseFloat(measured.height)));
      }
    },
    options,
  );
  return session;
}

function FloatingFrame({
  record,
  panel,
  onMove,
  onResize,
  onDock,
  onMaximize,
  maximized,
  maximizedElsewhere,
}: FloatingFrameProps): ReactNode {
  const frameRef = useRef<HTMLElement>(null);
  const resizeSession = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => resizeSession.current?.abort(), [maximized]);
  return (
    <section
      ref={frameRef}
      className={`${styles.floatFrame[maximized ? 'maximized' : 'plain']} st-workspace-float${maximized ? ' is-maximized' : ''}${maximizedElsewhere ? ` ${styles.coveredByMaximized}` : ''}`}
      tabIndex={-1}
      data-floating-panel={record.panelId}
      inert={maximizedElsewhere}
      aria-label={panel?.title ?? record.panelId}
      onPointerDown={event => {
        if (maximized || !event.isPrimary || event.button !== 0 || event.target !== event.currentTarget) return;
        resizeSession.current?.abort();
        resizeSession.current = observeFloatingResize(event.currentTarget, event.pointerId, (width, height) =>
          onResize(record.panelId, width, height),
        );
      }}
      // biome-ignore lint/style/noInlineStyles: Floating panel geometry is measured at runtime and passed as typed CSS variables.
      style={
        {
          [styles.floatVarNames.left]: `${record.left}px`,
          [styles.floatVarNames.top]: `${record.top}px`,
          [styles.floatVarNames.width]: `${record.width}px`,
          [styles.floatVarNames.height]: `${record.height}px`,
        } as CSSProperties
      }
    >
      <div
        className={`${styles.floatHandle} st-workspace-float-handle`}
        tabIndex={maximized ? -1 : 0}
        role="toolbar"
        aria-label="フローティングパネル操作"
        onKeyDown={event => {
          const directions: Record<string, [number, number]> = {
            ArrowLeft: [-20, 0],
            ArrowRight: [20, 0],
            ArrowUp: [0, -20],
            ArrowDown: [0, 20],
          };
          const move = directions[event.key];
          if (move && !maximized && frameRef.current) {
            event.preventDefault();
            const { left, top } = floatingPosition(frameRef.current, record, ...move);
            onMove(record.panelId, left, top);
          }
        }}
      >
        <span className={`${styles.floatMark} st-workspace-float-mark`} aria-hidden="true">
          ⠿
        </span>
        <span className={`${styles.floatTitle} st-workspace-float-title`}>{panel?.title ?? record.panelId}</span>
        <FrameActions
          title={panel?.title ?? record.panelId}
          floating
          maximized={maximized}
          onPlace={button => onDock(record.panelId, button)}
          onMaximize={() => onMaximize(record.panelId)}
        />
      </div>
      <div className={`${styles.floatContent} st-workspace-float-content`}>
        <PanelContent panel={panel} />
      </div>
    </section>
  );
}

const RECENT_GROUP = '最近使った';

/** Matching panels under their headings, in the heading order of the labels. A recent panel moves up, never repeats. */
function groupPanels(panels: readonly WorkspacePanel[], search: string, recent: readonly string[]): [string, WorkspacePanel[]][] {
  const query = search.trim().toLocaleLowerCase('ja-JP');
  const matching = query
    ? panels.filter(panel => `${panel.title}\n${panel.summary ?? ''}`.toLocaleLowerCase('ja-JP').includes(query))
    : panels;
  const basic: string = panelGroupLabels.basic;
  const groups = new Map<string, WorkspacePanel[]>([basic, RECENT_GROUP, ...Object.values(panelGroupLabels)].map(name => [name, []]));
  for (const panel of matching) {
    const group = panel.group ?? 'その他';
    const name = !query && group !== basic && recent.includes(panel.id) ? RECENT_GROUP : group;
    const list = groups.get(name);
    if (list) list.push(panel);
    else groups.set(name, [panel]);
  }
  groups.get(RECENT_GROUP)?.sort((left, right) => recent.indexOf(left.id) - recent.indexOf(right.id));
  return [...groups].filter(([, list]) => list.length > 0);
}

export function Workspace({
  scope,
  referenceScope,
  mode,
  panels,
  onActivePanelChange,
  beforeLayoutChange,
  commands,
  commandSource,
  chrome,
}: WorkspaceProps): ReactNode {
  const currentCommands = useRef<() => readonly CommandCandidate[]>(() => []);
  const commandGate = useMemo(() => createCommandGate(() => currentCommands.current()), []);
  const panelIds = useMemo(() => [...new Set(panels.map(panel => panel.id))], [panels]);
  const [initial] = useState(() => loadFor(scope, mode, panelIds));
  const [layout, setLayout] = useState<WorkspaceLayout>(initial.layout);
  const [floating, setFloating] = useState<FloatingPanelLayout[]>(initial.floating);
  const [maximizedPanelId, setMaximizedPanelId] = useState<string | null>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [referenceSuspended, setReferenceSuspended] = useState(false);
  const referenceOrigin = useRef<HTMLElement | null>(null);
  const [persistenceState, setPersistenceState] = useState<WorkspacePersistenceState>(initial.state);

  const [layoutEditing, setLayoutEditing] = useState(false);

  const [presetRevision, setPresetRevision] = useState(0);
  const [message, setMessage] = useState('');
  const [panelQuery, setPanelQuery] = useState('');
  const [changing, setChanging] = useState(false);
  const [panelFocus, setPanelFocus] = useState<{
    panelId: string;
    getFocusTarget: WorkspacePanelRequest['getFocusTarget'];
    preventScroll: boolean;
    isCurrent: () => boolean;
  }>();
  const changingRef = useRef(false);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const panelMenuRef = useRef<HTMLDetailsElement | null>(null);
  const toolsTriggerRef = useRef<HTMLButtonElement>(null);
  const panelMenuTriggerRef = useRef<HTMLElement | null>(null);
  const workspaceIdentityRef = useRef({ scope, mode });
  useLayoutEffect(() => {
    workspaceIdentityRef.current = { scope, mode };
  }, [scope, mode]);
  const docked = useMemo(() => dockView(layout, floating), [layout, floating]);
  const visibleIds = useMemo(() => visiblePanelIds(docked.root), [docked.root]);
  const dragHintRef = useRef<HTMLDivElement>(null);
  const dragSession = useRef<{ controller: AbortController; input: PlacementInput } | undefined>(undefined);
  useLayoutEffect(() => () => dragSession.current?.controller.abort(), [scope, mode]);
  const retainedParkingRef = useRef<HTMLDivElement>(null);
  const [retainedContainers, setRetainedContainers] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map());
  // Keep the active component alive when its slot moves, without mounting inactive tabs unless the host asked for it.
  const displayed = (node: WorkspaceNode): string[] =>
    node.type === 'split' ? node.children.flatMap(displayed) : [firstActivePanel(node)];
  const mountedIds = new Set([...displayed(docked.root), ...floating.map(panel => panel.panelId)]);
  if (referenceId) mountedIds.add(referenceId);
  const retainedPanels = new Map(
    panels
      .filter(
        panel => !panel.preserveContainer && (mountedIds.has(panel.id) || (panel.keepMountedWhilePlaced && visibleIds.includes(panel.id))),
      )
      .map(panel => [panel.id, panel] as const),
  );
  // Resolve slot identities before this commit: a form opened from the toolbar needs its real focus target
  // immediately, not an empty frame while a post-commit portal registration triggers another render.
  if (retainedContainers.size !== retainedPanels.size || [...retainedPanels.keys()].some(id => !retainedContainers.has(id))) {
    setRetainedContainers(
      new Map(Array.from(retainedPanels.keys(), id => [id, retainedContainers.get(id) ?? document.createElement('div')])),
    );
  }
  const catalog = useMemo(
    () =>
      new Map(
        panels.map(panel => {
          const container = retainedContainers.get(panel.id);
          return [panel.id, container ? { ...panel, preserveContainer: container, preserveParkingRef: retainedParkingRef } : panel];
        }),
      ),
    [panels, retainedContainers],
  );
  // The same portal moves to the reference slot; never mount a second instance.
  const referencePanel = referenceId ? catalog.get(referenceId) : undefined;
  const dockCatalog = useMemo(() => {
    if (!referencePanel) return catalog;
    return new Map(catalog).set(referencePanel.id, { ...referencePanel, preserveContainer: undefined });
  }, [catalog, referencePanel]);
  const [recentPanelIds, setRecentPanelIds] = useState(() => loadRecentPanelIds(browserStorage(), scope, mode));
  const recentPanelIdsRef = useRef(recentPanelIds);
  const panelGroups = useMemo(() => groupPanels(panels, panelQuery, recentPanelIds), [panels, panelQuery, recentPanelIds]);

  const previous = useRef({ scope, mode, layout, floating });
  const pendingPersistence = useRef(false);
  useEffect(() => {
    const loaded = loadFor(scope, mode, panelIds);
    previous.current = { scope, mode, ...loaded };
    pendingPersistence.current = false;
    setLayout(loaded.layout);
    setFloating(loaded.floating);
    setMaximizedPanelId(null);
    setReferenceId(null);
    setReferenceSuspended(false);
    setPersistenceState(loaded.state);

    setLayoutEditing(false);
    setPanelQuery('');
    setMessage('');
    recentPanelIdsRef.current = loadRecentPanelIds(browserStorage(), scope, mode);
    setRecentPanelIds(recentPanelIdsRef.current);
    onActivePanelChange?.(firstActivePanel(loaded.layout.root));
  }, [scope, mode, onActivePanelChange]);

  const layoutChangeRef = useRef<Promise<unknown> | null>(null);
  const changeLayout = useCallback(
    async (change: (current: WorkspaceLayout) => WorkspaceLayout, isCurrent: () => boolean = () => true): Promise<boolean> => {
      if (changingRef.current) return false;
      const identity = workspaceIdentityRef.current;
      changingRef.current = true;
      setChanging(true);
      setMessage('');
      let settle: () => void = () => undefined;
      layoutChangeRef.current = new Promise<void>(resolve => {
        settle = resolve;
      });
      try {
        const allowed = beforeLayoutChange ? await beforeLayoutChange() : true;
        if (!isCurrent() || identity !== workspaceIdentityRef.current) return false;
        if (!allowed) {
          setMessage('回復用ジャーナルの状態を確認できないため、パネル配置は変更していません。');
          return false;
        }
        setLayout(current => (isCurrent() ? change(current) : current));

        return true;
      } catch (error) {
        setMessage(error instanceof Error && error.message ? error.message : '入力状態を保護できず、パネル配置を変更できませんでした。');
        return false;
      } finally {
        changingRef.current = false;
        layoutChangeRef.current = null;
        settle();
        setChanging(false);
      }
    },
    [beforeLayoutChange],
  );

  // A request from the host is a call. A newer one replaces the older, and one that arrives while a layout change is
  // running waits for it, as the layout change itself is serialized.
  const revealTokenRef = useRef(0);
  useLayoutEffect(() => {
    revealTokenRef.current += 1;
    referenceOrigin.current = null;
    setReferenceId(null);
    setReferenceSuspended(false);
  }, [scope, mode, referenceScope]);
  useLayoutEffect(() => {
    if (referenceId && !referencePanel) {
      revealTokenRef.current += 1;
      referenceOrigin.current = null;
      setReferenceId(null);
      setReferenceSuspended(false);
    }
  }, [referenceId, referencePanel]);
  const revealPanel = useCallback(
    (
      { id: panelId, getFocusTarget, keepReference }: WorkspacePanelRequest,
      source: 'host' | 'menu' | 'destination' | 'reference' = 'host',
    ): Promise<boolean> | undefined => {
      const inPlace = source === 'destination';
      const fromMenu = source === 'menu';
      const temporary = !fromMenu && panelId !== 'editor' && panelId !== 'outline';
      const token = ++revealTokenRef.current;
      const isCurrent = () =>
        workspaceIdentityRef.current.scope === scope && workspaceIdentityRef.current.mode === mode && revealTokenRef.current === token;
      if (!catalog.has(panelId)) {
        setMessage(`${panelId}パネルを利用できません。`);
        return;
      }
      const reveal = async (): Promise<boolean> => {
        while (layoutChangeRef.current) await layoutChangeRef.current.catch(() => undefined);
        if (!isCurrent()) return false;
        const frame = displayedFrame(workspaceRef.current, panelId);
        const placed = !fromMenu && !frame?.dataset.referencePanel && !frame?.inert ? frame : undefined;
        if (temporary) {
          // A visible panel is already a suitable reference. Hidden, inactive and
          // maximization-covered panels use the nonpersistent side surface instead.
          const usable = frame && !frame.inert && !frame.dataset.referencePanel && panelId !== referenceId;
          if ((!usable || !inPlace) && !(await changeLayout(current => current, isCurrent))) return false;
          if (!isCurrent()) return false;
          if (!usable && !frame?.dataset.referencePanel && !referenceOrigin.current) {
            const focused = document.activeElement;
            referenceOrigin.current = focused instanceof HTMLElement ? focused : null;
          }
          if (usable) referenceOrigin.current = null;
          setReferenceId(usable ? null : panelId);
          setReferenceSuspended(false);
          if (panelMenuRef.current) panelMenuRef.current.open = false;
          setPanelQuery('');
          if (source === 'reference') {
            recentPanelIdsRef.current = recordRecentPanel(browserStorage(), scope, mode, recentPanelIdsRef.current, panelId);
            setRecentPanelIds(recentPanelIdsRef.current);
          }
          onActivePanelChange?.(panelId);
          setPanelFocus({ panelId, getFocusTarget, preventScroll: false, isCurrent });
          return true;
        }
        // Focusing an already mounted surface cannot unmount the editor or write the journal.
        // A hidden panel or an inactive tab still goes through the guarded layout transaction.
        if (!placed) {
          const change = (current: WorkspaceLayout) =>
            visiblePanelIds(current.root).includes(panelId)
              ? activateWorkspacePanel(current, panelId)
              : showWorkspacePanel(current, panelId);
          const allowed = await changeLayout(change, isCurrent);
          if (!allowed || !isCurrent()) return false;
        }
        if (panelId === 'editor' && referenceId && (keepReference || referenceSuspended)) {
          setReferenceSuspended(true);
        } else {
          referenceOrigin.current = null;
          setReferenceId(null);
          setReferenceSuspended(false);
        }
        if (fromMenu) setFloating(current => (isCurrent() ? current.filter(item => item.panelId !== panelId) : current));
        setMaximizedPanelId(current => (isCurrent() && current !== panelId ? null : current));
        if (fromMenu) {
          recentPanelIdsRef.current = recordRecentPanel(browserStorage(), scope, mode, recentPanelIdsRef.current, panelId);
          setRecentPanelIds(recentPanelIdsRef.current);
        }
        if (fromMenu || inPlace) {
          if (panelMenuRef.current) panelMenuRef.current.open = false;
          setPanelQuery('');
        }
        onActivePanelChange?.(panelId);
        setPanelFocus({ panelId, getFocusTarget, preventScroll: fromMenu, isCurrent });
        return true;
      };
      return reveal();
    },
    [catalog, changeLayout, mode, onActivePanelChange, referenceId, referenceSuspended, scope],
  );
  function panelCommand(panel: WorkspacePanel) {
    const identity = workspaceIdentityRef.current;
    const token = revealTokenRef.current;
    const isFloating = floating.some(item => item.panelId === panel.id);
    const visible = visibleIds.includes(panel.id);
    return commandGate.bind({
      id: 'DISPLAY-01.A',
      scope: { workspace: scope, project: referenceScope ?? null, mode },
      args: { panelId: panel.id, action: isFloating ? 'dock' : 'show' },
      group: 'パネル',
      label: isFloating ? `${panel.title}をドックに戻す` : visible ? `${panel.title}を開く` : `${panel.title}を表示`,
      isCurrent: () => workspaceIdentityRef.current === identity && revealTokenRef.current === token,
      blocked: () => (changingRef.current ? '配置を変更中です。' : null),
      request: ({ panelId }) => revealPanel({ id: panelId }, 'menu'),
    });
  }

  /** A temporary reference never changes the saved layout; the panel list and the menu request it here. */
  function referenceCommand(panel: WorkspacePanel) {
    const identity = workspaceIdentityRef.current;
    const token = revealTokenRef.current;
    return commandGate.bind({
      id: 'DISPLAY-01.A',
      scope: { workspace: scope, project: referenceScope ?? null, mode },
      args: { panelId: panel.id, action: 'reference' },
      group: '一時参照',
      label: `${panel.title}を一時参照`,
      isCurrent: () => workspaceIdentityRef.current === identity && revealTokenRef.current === token,
      blocked: () => (changingRef.current ? '配置を変更中です。' : null),
      request: ({ panelId }) => revealPanel({ id: panelId }, 'reference'),
    });
  }
  function viewCommand(action: 'focus-writing' | 'layout' | 'panel-list' | 'close-reference', label: string) {
    const identity = workspaceIdentityRef.current;
    return commandGate.bind({
      id: 'DISPLAY-01.A',
      scope: { workspace: scope, project: referenceScope ?? null, mode },
      args: { action },
      group: '配置',
      label,
      isCurrent: () => workspaceIdentityRef.current === identity,
      blocked: () => {
        // Toggling the arrangement chrome or opening the list changes no layout, so a running change does not block it.
        if (changingRef.current && (action === 'focus-writing' || action === 'close-reference')) return '配置を変更中です。';
        if (action === 'close-reference' && !referenceId) return '一時参照は開いていません。';
        if (action === 'focus-writing' && (layoutEditing || !mountedIds.has('editor') || !catalog.get('editor')?.destination))
          return '原稿を表示しているときに使えます。';
        return null;
      },
      request: () => {
        if (action === 'focus-writing') focusWriting();
        else if (action === 'close-reference') closeReference();
        else if (action === 'layout') toggleLayoutEditing();
        else if (panelMenuRef.current) {
          panelMenuRef.current.open = true;
          panelMenuTriggerRef.current?.focus({ preventScroll: true });
        }
      },
    });
  }
  function destinationCommand(panel: WorkspacePanel) {
    const identity = workspaceIdentityRef.current;
    return commandGate.bind({
      id: 'DISPLAY-01.A',
      scope: { workspace: scope, project: referenceScope ?? null, mode },
      args: { action: 'destination', panelId: panel.id },
      group: '執筆の移動',
      label: panel.destination?.label ?? panel.title,
      isCurrent: () => workspaceIdentityRef.current === identity,
      blocked: () => (changingRef.current ? '配置を変更中です。' : null),
      request: () => revealPanel({ id: panel.id, getFocusTarget: panel.destination?.focusTarget }, 'destination'),
    });
  }
  function getPanelCommands() {
    return [
      ...panels.map(panelCommand),
      ...(chrome
        ? panels.filter(panel => panel.destination && panel.id !== 'editor' && panel.id !== 'outline').map(destinationCommand)
        : []),
      ...panels.filter(panel => panel.id !== 'editor' && panel.id !== 'outline').map(referenceCommand),
      viewCommand('focus-writing', maximizedPanelId === 'editor' ? '元の配置に戻す' : workspaceLabels.focusWriting),
      viewCommand('layout', layoutEditing ? '配置の編集を終了' : '配置を編集'),
      viewCommand('panel-list', 'パネル一覧を開く'),
      viewCommand('close-reference', '一時参照を閉じる'),
    ];
  }
  function toggleLayoutEditing() {
    if (!layoutEditing && panelMenuRef.current?.open) panelMenuRef.current.open = false;
    if (!layoutEditing && referenceId) closeReference(false);
    setLayoutEditing(!layoutEditing);
    if (chrome && layoutEditing) toolsTriggerRef.current?.focus({ preventScroll: true });
  }
  /** Search lists the owner's ungrouped operations, then the panels, then its longer destination groups. */
  function searchCandidates() {
    const owned = commandSource?.candidates() ?? [];
    return [...owned.filter(item => !item.group), ...getPanelCommands(), ...owned.filter(item => item.group)];
  }
  useLayoutEffect(() => {
    currentCommands.current = getPanelCommands;
    return () => {
      currentCommands.current = () => [];
    };
  });

  const focusDestination = useCallback(
    (id: string) => {
      const destination = catalog.get(id)?.destination;
      if (destination) revealPanel({ id, getFocusTarget: destination.focusTarget }, 'destination');
    },
    [catalog, revealPanel],
  );
  useImperativeHandle(commands, () => ({ revealPanel, focusDestination }), [revealPanel, focusDestination]);

  const closeReference = (restoreFocus = true): void => {
    const identity = workspaceIdentityRef.current;
    const token = ++revealTokenRef.current;
    setReferenceId(null);
    setReferenceSuspended(false);
    const origin = referenceOrigin.current;
    referenceOrigin.current = null;
    const editor = displayedFrame(workspaceRef.current, 'editor');
    if (restoreFocus && editor && !editor.inert) {
      onActivePanelChange?.('editor');
      setPanelFocus({
        panelId: 'editor',
        getFocusTarget: catalog.get('editor')?.destination?.focusTarget,
        preventScroll: true,
        isCurrent: () => workspaceIdentityRef.current === identity && revealTokenRef.current === token,
      });
    } else if (restoreFocus) {
      const target =
        origin?.isConnected && origin.getClientRects().length ? origin : chrome ? toolsTriggerRef.current : panelMenuTriggerRef.current;
      target?.focus({ preventScroll: true });
    }
  };

  useLayoutEffect(() => {
    if (!panelFocus?.isCurrent()) return;
    // The panel's DOM and any preserved content are available after React commits its layout.
    const element = displayedFrame(workspaceRef.current, panelFocus.panelId);
    if (!element) return;
    const target = panelFocus.getFocusTarget?.(element) ?? element;
    target.focus({ preventScroll: panelFocus.preventScroll });
    const focused =
      target instanceof HTMLElement
        ? element.ownerDocument.activeElement === target
        : element.contains(element.ownerDocument.activeElement);
    if (panelFocus.getFocusTarget && !focused) {
      const frame = window.requestAnimationFrame(() => {
        if (panelFocus.isCurrent() && (target instanceof HTMLElement ? target : element).isConnected)
          target.focus({ preventScroll: panelFocus.preventScroll });
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [panelFocus]);

  // Only the operation that actually moved this button's panel owns the focus handoff.
  const placeFromButton = (id: string, source: HTMLButtonElement, move: (id: string) => Promise<boolean>): void => {
    const identity = workspaceIdentityRef.current;
    const reveal = revealTokenRef.current;
    const doc = source.ownerDocument;
    const fromList = panelMenuRef.current?.contains(source);
    const hadFocus = doc.activeElement === source;
    const isCurrent = () =>
      workspaceIdentityRef.current === identity &&
      revealTokenRef.current === reveal &&
      (doc.activeElement === source || doc.activeElement === doc.body);
    void move(id).then(moved => {
      if (!moved || !hadFocus || !isCurrent()) return;
      if (fromList && panelMenuRef.current) {
        panelMenuRef.current.open = false;
        setPanelQuery('');
      }
      setPanelFocus({
        panelId: id,
        preventScroll: true,
        isCurrent,
        getFocusTarget: frame => {
          const inverse = frame.querySelector<HTMLButtonElement>('.st-workspace-float-button');
          return inverse && !inverse.disabled && inverse.getClientRects().length ? inverse : frame;
        },
      });
    });
  };

  const changePreset = (preset: Exclude<WorkspacePreset, 'custom'>): void => {
    void changeLayout(() => createWorkspacePreset(preset, panelIds)).then(allowed => {
      if (allowed) {
        setFloating([]);
        setMaximizedPanelId(null);
        setReferenceId(null);
        setReferenceSuspended(false);
        setPresetRevision(revision => revision + 1);
        onActivePanelChange?.('editor');
      }
    });
  };

  const [zones, setZones] = useState<{ left: number; top: number; width: number; height: number }[]>([]);
  useLayoutEffect(() => {
    const root = workspaceRef.current;
    const surface = root?.querySelector<HTMLElement>('.st-workspace-layout');
    if (!root || !surface || !layoutEditing || maximizedPanelId) {
      setZones([]);
      return;
    }
    const measure = () => {
      const origin = root.getBoundingClientRect();
      setZones(
        placementZones(surface, titleOf).map(({ left, top, width, height }) => ({
          left: left - origin.left,
          top: top - origin.top,
          width,
          height,
        })),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    surface.addEventListener('scroll', measure, { capture: true, passive: true });
    return () => {
      observer.disconnect();
      surface.removeEventListener('scroll', measure, { capture: true });
    };
  }, [layoutEditing, maximizedPanelId, docked, floating]);

  const persistCurrentWorkspace = useCallback(() => {
    const current = previous.current;
    if (current.scope !== scope || current.mode !== mode) return;
    const next = persistWorkspace(scope, mode, { layout, floating }, panelIds, persistenceState, pendingPersistence.current);
    if (next === 'valid' || next === 'missing') pendingPersistence.current = false;
    setPersistenceState(next);
  }, [floating, layout, mode, panelIds, persistenceState, scope]);

  useLayoutEffect(() => {
    const old = previous.current;
    if (old.layout === layout && old.floating === floating) return;
    if (old.scope !== scope || old.mode !== mode) return;
    previous.current = { scope, mode, layout, floating };
    pendingPersistence.current = true;
    persistCurrentWorkspace();
  }, [layout, floating, scope, mode, persistCurrentWorkspace]);

  const hidePanel = (panelId: string): void => {
    void changeLayout(current => hideWorkspacePanel(current, panelId)).then(allowed => {
      if (allowed) {
        setReferenceId(current => (current === panelId ? null : current));
        setFloating(items => items.filter(f => f.panelId !== panelId));
        setMaximizedPanelId(current => (current === panelId ? null : current));
      }
      if (allowed) window.setTimeout(() => workspaceRef.current?.querySelector<HTMLElement>('.st-workspace-panel')?.focus(), 0);
    });
  };

  const workspaceIdentity = workspaceIdentityRef.current;
  const currentWorkspace = () => workspaceIdentityRef.current === workspaceIdentity;
  const floatPanel = async (panelId: string, point?: { left: number; top: number }): Promise<boolean> => {
    if (floating.length >= 12 || !visibleIds.includes(panelId) || visibleIds.length < 2) return false;
    const allowed = await changeLayout(current => current, currentWorkspace);
    if (!allowed || !currentWorkspace()) return false;
    setFloating(current =>
      current.concat({
        panelId,
        home: 'layout',
        left: point?.left ?? 180 + 18 * current.length,
        top: point?.top ?? 146 + 22 * current.length,
        width: panelId === 'editor' ? 710 : 350,
        height: panelId === 'editor' ? 560 : 410,
      }),
    );
    return true;
  };
  const dockFloatingPanel = async (panelId: string): Promise<boolean> => {
    if (!floating.some(record => record.panelId === panelId)) return false;
    const allowed = await changeLayout(
      current =>
        visiblePanelIds(current.root).includes(panelId) ? activateWorkspacePanel(current, panelId) : showWorkspacePanel(current, panelId),
      currentWorkspace,
    );
    if (!allowed || !currentWorkspace()) return false;
    setFloating(current => current.filter(item => item.panelId !== panelId));
    return true;
  };
  const moveFloatingPanel = (panelId: string, left: number, top: number): void => {
    setFloating(current =>
      current.map(item =>
        item.panelId === panelId ? { ...item, left: Math.max(0, Math.min(10000, left)), top: Math.max(0, Math.min(10000, top)) } : item,
      ),
    );
  };
  const resizeFloatingPanel = (panelId: string, width: number, height: number): void => {
    if (!currentWorkspace()) return;
    setFloating(current => {
      const item = current.find(panel => panel.panelId === panelId);
      if (!item) return current;
      const nextWidth = width || item.width;
      const nextHeight = height || item.height;
      if (item.width === nextWidth && item.height === nextHeight) return current;
      return current.map(panel => (panel === item ? { ...item, width: nextWidth, height: nextHeight } : panel));
    });
  };
  const toggleMaximize = (panelId: string): void => {
    setMaximizedPanelId(current => (current === panelId ? null : panelId));
  };

  const activateTab = (panelId: string): Promise<boolean> => {
    return changeLayout(
      current => activateWorkspacePanel(current, panelId),
      () => workspaceIdentityRef.current.scope === scope && workspaceIdentityRef.current.mode === mode,
    ).then(allowed => {
      if (allowed) {
        setReferenceId(null);
        setReferenceSuspended(false);
        referenceOrigin.current = null;
        onActivePanelChange?.(panelId);
      }
      return allowed;
    });
  };

  const resize = (splitId: string, sizes: number[]): void => {
    setLayout(current =>
      resizeWorkspaceSplit(
        current,
        splitId,
        sizes,
        floating.map(panel => panel.panelId),
      ),
    );
  };

  const titleOf = (id: string) => catalog.get(id)?.title ?? id;
  const storageRecovery = persistenceState === 'unavailable' || persistenceState === 'write-failed';
  const storageLabel =
    persistenceState === 'invalid'
      ? '保存済みの配置を読み取れません。自動保存を停止しています。'
      : persistenceState === 'unavailable'
        ? '保存済みの配置を確認できませんでした。確認できるまで上書きしません。'
        : 'ブラウザーに配置を保存できませんでした。最後に保存できた配置が残っています。';
  const menu = useRef<HTMLDivElement>(null);
  const [menuId, setMenuId] = useState('');
  const menuFloat = floating.some(f => f.panelId === menuId);
  function openMenu(target: HTMLElement, x: number, y: number) {
    const id =
      target.closest<HTMLElement>('[data-panel-tab]')?.dataset.panelTab ??
      target.closest<HTMLElement>('[data-workspace-panel]')?.dataset.workspacePanel ??
      target.closest<HTMLElement>('[data-floating-panel]')?.dataset.floatingPanel;
    const el = menu.current;
    if (!id || !el) return;
    dragSession.current?.controller.abort();
    setMenuId(id);
    el.showPopover();
    el.style.left = `${Math.max(0, Math.min(x, window.innerWidth - el.offsetWidth))}px`;
    el.style.top = `${Math.max(0, Math.min(y, window.innerHeight - el.offsetHeight))}px`;
    el.querySelector('button')?.focus();
  }

  const focusWriting = (): void => {
    const destination = catalog.get('editor')?.destination;
    if (!destination || !displayedFrame(workspaceRef.current, 'editor') || changingRef.current) return;
    // This is a view-only maximize, not a layout transaction. Restore the model caret after the geometry changes.
    const identity = workspaceIdentityRef.current;
    const token = ++revealTokenRef.current;
    if (!referenceSuspended) {
      referenceOrigin.current = null;
      setReferenceId(null);
    }
    toggleMaximize('editor');
    setPanelFocus({
      panelId: 'editor',
      getFocusTarget: destination.focusTarget,
      preventScroll: false,
      isCurrent: () => workspaceIdentityRef.current === identity && revealTokenRef.current === token,
    });
  };
  const workspaceToolbar = (
    <div
      className={`${styles.toolbar}${chrome ? ` ${styles.compactToolbar}` : ''} st-workspace-toolbar`}
      role="toolbar"
      aria-label={workspaceLabels.toolbar}
    >
      {layoutEditing ? (
        <div className={`${styles.presets} st-workspace-presets`}>
          <span className={`${styles.presetLabel} st-workspace-preset-label`}>初期配置</span>
          {(['writing', 'research', 'review'] as const).map(preset => (
            <Button
              key={preset}
              type="button"
              tone="ghost"
              size="control"
              className={styles.presetButton}
              aria-pressed={layout.preset === preset}
              onClick={() => changePreset(preset)}
              disabled={changing}
            >
              {presetTitle(preset)}
            </Button>
          ))}
        </div>
      ) : (
        <nav className={styles.destinations} aria-label="執筆の移動">
          {panels.map(
            ({ id, destination }) =>
              destination &&
              (!chrome || id === 'editor' || id === 'outline') && (
                <Button
                  key={id}
                  type="button"
                  tone="ghost"
                  size="control"
                  className={styles.presetButton}
                  disabled={changing}
                  onClick={() => focusDestination(id)}
                >
                  {destination.label}
                </Button>
              ),
          )}
        </nav>
      )}
      {referenceSuspended && referencePanel ? (
        <Button type="button" tone="toolbar" size="toolbar" onClick={() => revealPanel({ id: referencePanel.id })}>
          参照へ戻る
        </Button>
      ) : null}
      <details
        className={`${styles.panelMenu}${chrome ? ` ${styles.compactPanelMenu}` : ''} st-workspace-panel-menu`}
        ref={panelMenuRef}
        onToggle={event => {
          if (event.currentTarget.open) {
            setLayoutEditing(false);
            // A filtered or scrolled list is a new visit when reopened.
            event.currentTarget.querySelector<HTMLElement>('.st-workspace-panel-menu-list')?.scrollTo({ top: 0 });
          } else {
            setPanelQuery('');
            if (chrome && event.currentTarget.contains(document.activeElement)) toolsTriggerRef.current?.focus({ preventScroll: true });
          }
        }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || !event.currentTarget.open) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          (chrome ? toolsTriggerRef.current : panelMenuTriggerRef.current)?.focus({ preventScroll: true });
        }}
      >
        <summary className={`${buttonStyle({ tone: 'toolbar', size: 'toolbar' })} ${styles.panelMenuSummary}`} ref={panelMenuTriggerRef}>
          パネル一覧
        </summary>
        <div className={`${styles.panelMenuList} st-workspace-panel-menu-list`}>
          <label className={`${styles.panelMenuSearch} st-workspace-panel-menu-search`}>
            パネルを検索
            <input
              className={styles.panelMenuSearchInput}
              type="search"
              value={panelQuery}
              onChange={event => {
                setPanelQuery(event.target.value);
                event.currentTarget.closest<HTMLElement>('.st-workspace-panel-menu-list')?.scrollTo({ top: 0 });
              }}
            />
          </label>
          {panelGroups.length === 0 && <p role="status">一致するパネルはありません。</p>}
          {panelGroups.map(([group, grouped]) => (
            <section className={styles.panelMenuGroup} key={group} aria-label={group}>
              <h2 className={styles.panelMenuHeading}>{group}</h2>
              {grouped.map(panel => {
                const visible = visibleIds.includes(panel.id);
                const isFloating = floating.some(item => item.panelId === panel.id);
                return (
                  <div className={`${styles.panelMenuItem} st-workspace-panel-menu-item`} data-panel-menu-id={panel.id} key={panel.id}>
                    <div className={styles.panelMenuIdentity}>
                      <span className={styles.panelMenuItemTitle}>{panel.title}</span>
                      {panel.summary ? <span className={styles.panelMenuState}>{panel.summary}</span> : null}
                      <span className={styles.panelMenuState}>{isFloating ? '浮動表示中' : visible ? '配置中' : '非表示'}</span>
                    </div>
                    <div className={styles.panelMenuActions}>
                      {panel.id !== 'editor' && panel.id !== 'outline' ? (
                        <Button
                          tone="outline"
                          size="inline"
                          type="button"
                          disabled={changing}
                          aria-label={`${panel.title}を一時参照`}
                          onClick={() => void referenceCommand(panel).request()}
                        >
                          参照
                        </Button>
                      ) : null}
                      <Button
                        tone="outline"
                        size="inline"
                        type="button"
                        aria-label={panelCommand(panel).label}
                        disabled={panelCommand(panel).admission().kind !== 'available'}
                        onClick={() => void panelCommand(panel).request()}
                      >
                        {isFloating ? 'ドックに戻す' : visible ? '配置を開く' : '配置'}
                      </Button>
                      {visible && (
                        <Button
                          tone="quietMuted"
                          size="inline"
                          type="button"
                          aria-label={`${panel.title}を隠す`}
                          disabled={changing || visibleIds.length <= 1}
                          onClick={() => hidePanel(panel.id)}
                        >
                          隠す
                        </Button>
                      )}
                      {visible && visibleIds.length > 1 ? (
                        <Button
                          tone="quietMuted"
                          size="inline"
                          type="button"
                          aria-label={`${panel.title}を浮かせる`}
                          disabled={changing}
                          onClick={event => placeFromButton(panel.id, event.currentTarget, floatPanel)}
                        >
                          浮かせる
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      </details>
      {commandSource?.menu ? (
        <CommandMenu source={{ ...commandSource, candidates: searchCandidates }} slots={commandSource.menu} triggerRef={toolsTriggerRef} />
      ) : null}
      {commandSource ? <CommandSearch source={{ ...commandSource, candidates: searchCandidates }} /> : null}
      <div className={styles.layoutActions}>
        {!layoutEditing && (!chrome || maximizedPanelId === 'editor') && mountedIds.has('editor') && catalog.get('editor')?.destination ? (
          <Button
            type="button"
            tone="ghost"
            size="control"
            className={styles.presetButton}
            aria-pressed={maximizedPanelId === 'editor'}
            title={maximizedPanelId === 'editor' ? '元の配置に戻す' : '原稿だけを広く表示する'}
            disabled={changing}
            onClick={() => void viewCommand('focus-writing', workspaceLabels.focusWriting).request()}
          >
            {workspaceLabels.focusWriting}
          </Button>
        ) : null}
        {(!chrome || layoutEditing) && (
          <Button
            tone="toolbar"
            size="toolbar"
            type="button"
            title="ドラッグまたはSpaceと矢印キーで配置"
            aria-expanded={layoutEditing}
            onClick={() => void viewCommand('layout', workspaceLabels.layout).request()}
          >
            {workspaceLabels.layout}
          </Button>
        )}
      </div>
    </div>
  );

  const noteActivePanel = (target: EventTarget | null): void => {
    if (!(target instanceof HTMLElement)) return;
    const panelId = target.closest<HTMLElement>('[data-workspace-panel]')?.dataset.workspacePanel;
    if (panelId) onActivePanelChange?.(panelId);
  };
  function startPlacement(target: HTMLElement, workspace: HTMLElement, input: PlacementInput) {
    const down = typeof input === 'string' ? undefined : input;
    const hint = dragHintRef.current;
    if (!hint || maximizedPanelId || changingRef.current) return;
    const tab = target.closest<HTMLElement>('[data-panel-tab]');
    const handle = target.closest<HTMLElement>('.st-workspace-panel-heading,.st-workspace-float-handle');
    if (!tab && (!handle || target.closest('button,input,select,textarea,a,[contenteditable=true]'))) return;
    const frame =
      tab?.closest('.st-workspace-stack')?.querySelector<HTMLElement>('[data-workspace-panel]') ??
      handle?.closest<HTMLElement>('[data-workspace-panel],[data-floating-panel]');
    const panelId = tab?.dataset.panelTab ?? frame?.dataset.floatingPanel ?? frame?.dataset.workspacePanel;
    const surface = workspace.querySelector<HTMLElement>('.st-workspace-layout');
    if (!frame || !panelId || !surface) return;
    const record = floating.find(item => item.panelId === panelId);
    if (!record && visibleIds.length < 2) return;
    dragSession.current?.controller.abort();
    if (input === 'destination') (tab ?? frame).focus({ preventScroll: true });
    const focused =
      frame.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const area = surface.getBoundingClientRect();
    const root = record?.home ? dockView(layout, floating, panelId).root : record ? showWorkspacePanel(docked, panelId).root : docked.root;
    let home = record
      ? homeBounds(root, panelId, area)
      : (frame.closest<HTMLElement>('.st-workspace-stack') ?? frame).getBoundingClientRect();
    // A full-workspace tab group still needs both a return target and somewhere to float.
    if (home && root.type !== 'split') home = { left: home.left, top: home.top, width: home.width, height: Math.min(52, home.height) };
    if (down && (!tab || tab.getAttribute('aria-selected') === 'true')) down.preventDefault();
    const controller = beginPanelDrag(
      input,
      workspace,
      frame,
      hint,
      panelId,
      record,
      home,
      titleOf,
      result => {
        if (!currentWorkspace()) return;
        if (result.kind === 'float' && record) {
          moveFloatingPanel(panelId, result.left, result.top);
          return;
        }
        const focusAtDrop = document.activeElement;
        const ownedFocus = (focused && focusAtDrop === focused) || tab?.contains(focusAtDrop) || handle?.contains(focusAtDrop);
        if (
          result.kind !== 'float' &&
          result.kind !== 'dock' &&
          moveWorkspacePanel(layout, panelId, result.targetId, result.placement) === layout
        )
          return;
        const committed =
          result.kind === 'dock'
            ? dockFloatingPanel(panelId)
            : result.kind === 'float'
              ? floatPanel(panelId, result)
              : changeLayout(current => moveWorkspacePanel(current, panelId, result.targetId, result.placement), currentWorkspace).then(
                  ok => {
                    if (ok && record && currentWorkspace()) setFloating(items => items.filter(i => i.panelId !== panelId));
                    return ok;
                  },
                );
        // The already guarded placement is the only operation; restore presentation after its DOM commit.
        void committed.then(allowed =>
          requestAnimationFrame(() => {
            if (!allowed || !currentWorkspace()) return;
            const next = displayedFrame(workspaceRef.current, panelId);
            if (!next) return;
            // A delayed draft guard must not take focus back from a newer keyboard or pointer destination.
            if (!ownedFocus || (document.activeElement !== document.body && document.activeElement !== focusAtDrop)) return;
            if (!down) {
              (
                document.getElementById(domId('st-workspace-tab', panelId)) ??
                next.querySelector<HTMLElement>('.st-workspace-panel-heading') ??
                next
              ).focus({ preventScroll: true });
              return;
            }
            if (focused && next.contains(focused)) {
              if (panelId === 'editor' && focused.isContentEditable) {
                catalog.get(panelId)?.destination?.focusTarget(next)?.focus({ preventScroll: true });
              } else focused.focus({ preventScroll: true });
            } else if (document.activeElement === document.body) next.focus({ preventScroll: true });
          }),
        );
      },
      setMessage,
    );
    dragSession.current = { controller, input };
  }
  const surface = (
    <section
      ref={workspaceRef}
      className={`${styles.workspace} st-workspace st-workspace-${mode}`}
      data-preset={docked.preset}
      data-layout-editing={layoutEditing ? 'true' : 'false'}
      data-maximized-panel={maximizedPanelId ?? undefined}
      aria-label="可変ワークスペース"
      onFocusCapture={event => noteActivePanel(event.target)}
      onContextMenu={event => {
        const el = event.target;
        if (!(el instanceof HTMLElement) || !el.closest('[data-panel-tab],.st-workspace-panel-heading,.st-workspace-float-handle')) return;
        event.preventDefault();
        openMenu(el, event.clientX, event.clientY);
      }}
      onClickCapture={event => {
        const el = event.target;
        if (el instanceof HTMLElement && el.closest('.st-workspace-more')) {
          const rect = el.getBoundingClientRect();
          openMenu(el, rect.left, rect.bottom);
        }
      }}
      onKeyDown={event => {
        // Portaled panel content bubbles to the Workspace, not to its DOM slot.
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          event.target instanceof HTMLElement &&
          event.target.closest('[data-reference-panel]')
        ) {
          event.preventDefault();
          event.stopPropagation();
          closeReference();
        }
      }}
      onKeyDownCapture={event => {
        const el = event.target;
        if (
          !layoutEditing ||
          event.nativeEvent.isComposing ||
          event.repeat ||
          !(el instanceof HTMLElement) ||
          !el.matches('[data-panel-tab],.st-workspace-panel-heading,.st-workspace-float-handle') ||
          ![' ', 'Enter'].includes(event.key)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        startPlacement(el, event.currentTarget, 'keyboard');
      }}
      onPointerDownCapture={event => {
        if (dragSession.current?.input === 'destination' && !dragSession.current.controller.signal.aborted) return;
        noteActivePanel(event.target);
        if (
          event.target instanceof HTMLElement &&
          event.isPrimary &&
          event.button === 0 &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey
        )
          startPlacement(event.target, event.currentTarget, event.nativeEvent);
      }}
    >
      <div className={`${styles.controls}${chrome ? ` ${styles.compactControls} st-studio-topbar` : ''} st-workspace-desktop-controls`}>
        {chrome}
        {workspaceToolbar}
        <div popover="auto" ref={menu} className={styles.contextMenu}>
          <Button
            type="button"
            onClick={() => {
              menu.current?.hidePopover();
              if (menuFloat || displayedFrame(workspaceRef.current, menuId)) {
                toggleMaximize(menuId);
                return;
              }
              if (!visibleIds.includes(menuId)) return;
              void activateTab(menuId).then(ok => {
                if (ok) toggleMaximize(menuId);
              });
            }}
          >
            {maximizedPanelId === menuId ? '元のサイズに戻す' : '最大化'}
          </Button>
          <Button
            type="button"
            disabled={!menuFloat && visibleIds.length < 2}
            onClick={() => {
              menu.current?.hidePopover();
              const workspace = workspaceRef.current;
              const origin = displayedFrame(workspace, menuId);
              const grip =
                document.getElementById(domId('st-workspace-tab', menuId)) ??
                origin?.querySelector<HTMLElement>('.st-workspace-panel-heading,.st-workspace-float-handle');
              if (workspace && grip) startPlacement(grip, workspace, 'destination');
            }}
          >
            移動先を選ぶ
          </Button>
          <Button
            type="button"
            disabled={!menuFloat && visibleIds.length < 2}
            onClick={() => {
              menu.current?.hidePopover();
              void (menuFloat ? dockFloatingPanel(menuId) : floatPanel(menuId));
            }}
          >
            {menuFloat ? 'ドックに戻す' : '浮かせる'}
          </Button>
          <Button
            type="button"
            disabled={!menuFloat && visibleIds.length < 2}
            onClick={() => {
              menu.current?.hidePopover();
              hidePanel(menuId);
            }}
          >
            隠す
          </Button>
        </div>
      </div>

      {persistenceState === 'invalid' ? (
        <p className={`${styles.warning} st-workspace-warning`} role="alert">
          {storageLabel}
          <Button
            type="button"
            disabled={changing}
            onClick={() => {
              void changeLayout(() => createWorkspacePreset('writing', panelIds), currentWorkspace).then(ok => {
                if (ok) {
                  setFloating([]);
                  setMaximizedPanelId(null);
                  setPersistenceState('missing');
                }
              });
            }}
          >
            初期配置で上書きして保存
          </Button>
        </p>
      ) : null}

      {layoutEditing ? <div className={`${styles.layoutModeFrame} st-workspace-layout-frame`} aria-hidden="true" /> : null}
      {layoutEditing ? (
        <p className={`${styles.layoutModeBanner} st-workspace-layout-banner`} role="status">
          レイアウト編集中：枠の示す場所へ見出しやタブをドラッグするか、⋮の「移動先を選ぶ」で配置します。「レイアウト」で終了します。
        </p>
      ) : null}
      {zones.map(zone => (
        <div
          key={`${zone.left}:${zone.top}:${zone.width}:${zone.height}`}
          className={`${styles.dropZone} st-workspace-drop-zone`}
          aria-hidden="true"
          // biome-ignore lint/style/noInlineStyles: Zone geometry is measured from the rendered layout at runtime.
          style={{ left: zone.left, top: zone.top, width: zone.width, height: zone.height }}
        />
      ))}
      <div className={styles.dragHint} hidden ref={dragHintRef} aria-hidden="true" />
      <div hidden inert aria-hidden="true" ref={retainedParkingRef} />
      {Array.from(retainedPanels.values(), panel => {
        const container = retainedContainers.get(panel.id);
        return container && <RetainedPanel key={panel.id} panel={panel} container={container} />;
      })}
      <div className={`${styles.layout} st-workspace-layout`}>
        <WorkspaceTree
          node={docked.root}
          mode={mode}
          layoutEditing={layoutEditing}
          depth={0}
          catalog={dockCatalog}
          visibleCount={visibleIds.length}
          onActivate={activateTab}
          onHide={hidePanel}
          onResize={resize}
          onFloat={(id, button) => placeFromButton(id, button, floatPanel)}
          onMaximize={toggleMaximize}
          maximizedPanelId={maximizedPanelId}
          presetRevision={presetRevision}
        />
      </div>
      {referencePanel ? (
        <section
          className={`${styles.referenceFrame} ${referenceSuspended ? styles.referenceSuspended : ''}`}
          hidden={referenceSuspended}
          data-reference-panel={referencePanel.id}
          tabIndex={-1}
          aria-label={referencePanel.title}
        >
          <header className={styles.referenceHeader}>
            <h2 className={styles.panelTitle}>{referencePanel.title}</h2>
            <Button
              type="button"
              tone="outline"
              size="compact"
              disabled={changing}
              onClick={() => revealPanel({ id: referencePanel.id }, 'menu')}
            >
              配置に固定
            </Button>
            <Button type="button" tone="quiet" size="compact" onClick={() => closeReference()}>
              閉じる
            </Button>
          </header>
          <div className={`${styles.floatContent} st-workspace-float-content`}>
            <PanelContent panel={referencePanel} />
          </div>
        </section>
      ) : null}
      {floating.map(item => (
        <FloatingFrame
          key={item.panelId}
          record={item}
          panel={dockCatalog.get(item.panelId)}
          onMove={moveFloatingPanel}
          onResize={resizeFloatingPanel}
          onDock={(id, button) => placeFromButton(id, button, dockFloatingPanel)}
          maximized={maximizedPanelId === item.panelId}
          maximizedElsewhere={maximizedPanelId !== null && maximizedPanelId !== item.panelId}
          onMaximize={toggleMaximize}
        />
      ))}
    </section>
  );
  return (
    <div className={styles.workspaceWithNotice}>
      {surface}
      {message || storageRecovery ? (
        <StatusMessage className={`${styles.messageLine} st-workspace-message`} frame="notice" role="status" aria-live="polite">
          {message}
          {storageRecovery ? (
            <>
              {message ? ' ' : ''}
              {storageLabel}
              <Button type="button" disabled={changing} onClick={persistCurrentWorkspace}>
                {persistenceState === 'unavailable' ? '保存状態を再確認' : '現在の配置を再試行'}
              </Button>
            </>
          ) : null}
        </StatusMessage>
      ) : null}
    </div>
  );
}
