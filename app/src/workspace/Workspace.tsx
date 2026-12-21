import {
  type CSSProperties,
  type DragEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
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
import { Select } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import type { WorkspaceCommands, WorkspacePanel, WorkspacePanelRequest } from './contracts';
import { FrameActions } from './FrameActions';
import type { FloatingPanelLayout } from './floating';
import {
  activateWorkspacePanel,
  createWorkspacePreset,
  type DockSide,
  hideWorkspacePanel,
  moveWorkspacePanel,
  resizeWorkspaceSplit,
  showWorkspacePanel,
  visiblePanelIds,
  type WorkspaceLayout,
  type WorkspaceNode,
  type WorkspacePreset,
} from './layout';
import { beginPanelDrag, floatingPosition, homeBounds } from './panel-drag';
import { loadWorkspaceSnapshot, presetTitle, saveWorkspaceSnapshot, type WorkspaceLoad, type WorkspaceStorage } from './persistence';
import * as styles from './Workspace.css';

interface WorkspaceProps {
  scope: string;
  mode: UiMode;
  panels: readonly WorkspacePanel[];
  onActivePanelChange?: (panelId: string) => void;
  beforeLayoutChange?: () => Promise<boolean>;
  commands?: Ref<WorkspaceCommands>;
}

type Placement = 'tab' | DockSide;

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

/** Only active docked tabs and existing floating frames can receive focus without a layout change. */
function displayedFrame(root: HTMLElement | null, id: string): HTMLElement | undefined {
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

function PreservedPanelSlot({
  container,
  parkingRef,
}: {
  container: HTMLElement;
  parkingRef?: RefObject<HTMLDivElement | null>;
}): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    container.hidden = false;
    container.inert = false;
    container.removeAttribute('aria-hidden');
    moveContainer(host, container);
    return () => {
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
        このパネルは現在利用できません。パネル一覧から閉じるか、機能を再度有効にしてください。
      </p>
    );
  if (panel.preserveContainer) return <PreservedPanelSlot container={panel.preserveContainer} parkingRef={panel.preserveParkingRef} />;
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
  onDrop(sourceId: string, targetId: string, placement: Placement): void;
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
  onDrop,
  onFloat,
  onMaximize,
  maximized,
  maximizedElsewhere,
}: PanelFrameProps): ReactNode {
  const title = panel?.title ?? panelId;
  const dragStart = (event: DragEvent<HTMLDivElement>): void => {
    event.dataTransfer.setData('text/plain', panelId);
    event.dataTransfer.effectAllowed = 'move';
  };
  const drop =
    (placement: Placement) =>
    (event: DragEvent<HTMLDivElement>): void => {
      event.preventDefault();
      const sourceId = event.dataTransfer.getData('text/plain');
      if (sourceId) onDrop(sourceId, panelId, placement);
    };
  const acceptDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  };
  const placementTitles: ReadonlyArray<{ placement: Placement; mark: string }> = [
    { placement: 'tab', mark: 'Tab' },
    { placement: 'left', mark: '←' },
    { placement: 'right', mark: '→' },
    { placement: 'top', mark: '↑' },
    { placement: 'bottom', mark: '↓' },
  ];
  const dock = (event: DragEvent<HTMLDivElement>): void => {
    const zone = (event.target as HTMLElement).closest<HTMLElement>('[data-placement]');
    if (!zone) return;
    const value = zone.dataset.placement;
    if (value === 'tab' || value === 'left' || value === 'right' || value === 'top' || value === 'bottom') drop(value)(event);
  };

  return (
    <section
      className={`${styles.panel[panelVariant(panelId, maximized, maximizedElsewhere)]} st-workspace-panel${maximized ? ' is-maximized' : ''}`}
      tabIndex={-1}
      data-workspace-panel={panelId}
      aria-labelledby={domId('st-workspace-heading', panelId)}
    >
      <header className={`${styles.panelHeading[headingVariant(panelId, layoutEditing, tabbed && !maximized)]} st-workspace-panel-heading`}>
        {layoutEditing ? (
          <div
            className={`${styles.dragGrip} st-workspace-drag-grip`}
            draggable
            aria-hidden="true"
            onDragStart={dragStart}
            title={`${title}をドラッグして移動`}
          >
            ⠿
          </div>
        ) : null}
        <h2 className={styles.panelTitle} id={domId('st-workspace-heading', panelId)}>
          {title}
        </h2>
        {layoutEditing ? (
          <div className={`${styles.dropZones} st-workspace-drop-zones`} aria-hidden="true" onDragOver={acceptDrop} onDrop={dock}>
            {placementTitles.map(({ placement, mark }) => (
              <div key={placement} className={`${styles.dropZone} st-workspace-drop-zone`} data-placement={placement}>
                {mark}
              </div>
            ))}
          </div>
        ) : null}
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
  onDrop(sourceId: string, targetId: string, placement: Placement): void;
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
  onDrop,
  onResize,
  onFloat,
  onMaximize,
  maximizedPanelId,
  presetRevision,
}: TreeViewProps): ReactNode {
  const resizeGestureRef = useRef(false);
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
        onDrop={onDrop}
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
        <div className={`${styles.tabs} st-workspace-tabs`} role="tablist" aria-label="パネル" ref={stackTabsRef}>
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
                draggable
                data-panel-tab={child.panelId}
                onDragStart={event => {
                  event.dataTransfer.setData('text/plain', child.panelId);
                  event.dataTransfer.effectAllowed = 'move';
                }}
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
            onDrop={onDrop}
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
      onLayoutChange={layout => {
        if (resizeGestureRef.current) {
          onResize(
            node.id,
            node.children.map((_, index) => layout[`st-workspace-panel-${node.id}-${index}`] ?? node.sizes[index] ?? 0),
          );
        }
      }}
    >
      {node.children.flatMap((child, index) => [
        <Panel
          key={child.type === 'leaf' ? child.panelId : child.id}
          id={`st-workspace-panel-${node.id}-${index}`}
          defaultSize={`${node.sizes[index]}%`}
          minSize="260px"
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
            onDrop={onDrop}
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
                className={`${styles.resizeHandle[node.direction]} st-workspace-resize-handle st-workspace-resize-${node.direction}`}
                aria-label={
                  depth === 0 && index === 0
                    ? `Resize ${node.direction} workspace panels`
                    : `「${describeNode(node.children[index] as WorkspaceNode, catalog)}」と「${describeNode(node.children[index + 1] as WorkspaceNode, catalog)}」の間の幅を変更`
                }
                aria-orientation={node.direction === 'horizontal' ? 'vertical' : 'horizontal'}
                onPointerDownCapture={() => {
                  resizeGestureRef.current = true;
                }}
                onPointerUpCapture={() => {
                  resizeGestureRef.current = false;
                }}
                onPointerCancelCapture={() => {
                  resizeGestureRef.current = false;
                }}
                onKeyDownCapture={event => {
                  if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
                    resizeGestureRef.current = true;
                  }
                }}
                onKeyUpCapture={() => {
                  resizeGestureRef.current = false;
                }}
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
  onDock(panelId: string, button: HTMLButtonElement): void;
  onMaximize(panelId: string): void;
  maximized: boolean;
}
function FloatingFrame({ record, panel, onMove, onDock, onMaximize, maximized }: FloatingFrameProps): ReactNode {
  const frameRef = useRef<HTMLElement>(null);
  return (
    <section
      ref={frameRef}
      className={`${styles.floatFrame[maximized ? 'maximized' : 'plain']} st-workspace-float${maximized ? ' is-maximized' : ''}`}
      tabIndex={-1}
      data-floating-panel={record.panelId}
      aria-label={panel?.title ?? record.panelId}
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

export function Workspace({ scope, mode, panels, onActivePanelChange, beforeLayoutChange, commands }: WorkspaceProps): ReactNode {
  const panelIds = useMemo(() => [...new Set(panels.map(panel => panel.id))], [panels]);
  const [initial] = useState(() => loadFor(scope, mode, panelIds));
  const [layout, setLayout] = useState<WorkspaceLayout>(initial.layout);
  const [floating, setFloating] = useState<FloatingPanelLayout[]>(initial.floating);
  const [maximizedPanelId, setMaximizedPanelId] = useState<string | null>(null);
  const [persistenceState, setPersistenceState] = useState<WorkspaceLoad['state']>(initial.state);
  const [moveSource, setMoveSource] = useState<string>(() => firstActivePanel(initial.layout.root));
  const [moveTarget, setMoveTarget] = useState<string>(() => panelIds.find(id => id !== 'editor') ?? '');
  const [placement, setPlacement] = useState<Placement>('tab');
  const [layoutEditing, setLayoutEditing] = useState(false);
  const moveControlsId = useId();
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
  const panelMenuTriggerRef = useRef<HTMLElement | null>(null);
  const workspaceIdentityRef = useRef({ scope, mode });
  useLayoutEffect(() => {
    workspaceIdentityRef.current = { scope, mode };
  }, [scope, mode]);
  const docked = useMemo(() => dockView(layout, floating), [layout, floating]);
  const visibleIds = useMemo(() => visiblePanelIds(docked.root), [docked.root]);
  const dragHintRef = useRef<HTMLDivElement>(null);
  const dragSession = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => dragSession.current?.abort(), [scope, mode]);
  const retainedParkingRef = useRef<HTMLDivElement>(null);
  const [retainedContainers, setRetainedContainers] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map());
  // Keep the active component alive when its slot moves, without mounting inactive tabs unless the host asked for it.
  const displayed = (node: WorkspaceNode): string[] =>
    node.type === 'split' ? node.children.flatMap(displayed) : [firstActivePanel(node)];
  const mountedIds = new Set([...displayed(docked.root), ...floating.map(panel => panel.panelId)]);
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
  const matchingPanels = useMemo(() => {
    const query = panelQuery.trim().toLocaleLowerCase('ja-JP');
    return query ? panels.filter(panel => panel.title.toLocaleLowerCase('ja-JP').includes(query)) : panels;
  }, [panels, panelQuery]);

  useEffect(() => {
    const loaded = loadFor(scope, mode, panelIds);
    setLayout(loaded.layout);
    setFloating(loaded.floating);
    setMaximizedPanelId(null);
    setPersistenceState(loaded.state);
    setMoveSource(firstActivePanel(loaded.layout.root));
    setMoveTarget(panelIds.find(id => id !== 'editor') ?? '');
    setLayoutEditing(false);
    setPanelQuery('');
    setMessage('');
    onActivePanelChange?.(firstActivePanel(loaded.layout.root));
  }, [scope, mode, onActivePanelChange]);

  useEffect(() => {
    if (!visibleIds.includes(moveSource)) setMoveSource(visibleIds[0] ?? 'editor');
    if (!visibleIds.includes(moveTarget) || moveTarget === moveSource) {
      setMoveTarget(visibleIds.find(id => id !== moveSource) ?? '');
    }
  }, [visibleIds, moveSource, moveTarget]);

  const layoutChangeRef = useRef<Promise<unknown> | null>(null);
  const changeLayout = useCallback(
    async (
      change: (current: WorkspaceLayout) => WorkspaceLayout,
      success = '配置を変更しました。次回も使うには配置を保存してください。',
      runPreflight = true,
      isCurrent: () => boolean = () => true,
    ): Promise<boolean> => {
      if (changingRef.current) return false;
      changingRef.current = true;
      setChanging(true);
      setMessage('');
      let settle: () => void = () => undefined;
      layoutChangeRef.current = new Promise<void>(resolve => {
        settle = resolve;
      });
      try {
        const allowed = runPreflight && beforeLayoutChange ? await beforeLayoutChange() : true;
        if (!isCurrent()) return false;
        if (!allowed) {
          setMessage('回復用ジャーナルの状態を確認できないため、パネル配置は変更していません。');
          return false;
        }
        setLayout(current => (isCurrent() ? change(current) : current));
        setMessage(success);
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
  const revealPanel = useCallback(
    ({ id: panelId, getFocusTarget }: WorkspacePanelRequest, source: 'host' | 'menu' | 'destination' = 'host'): void => {
      const inPlace = source === 'destination';
      const fromMenu = source === 'menu';
      const token = ++revealTokenRef.current;
      const isCurrent = () =>
        workspaceIdentityRef.current.scope === scope && workspaceIdentityRef.current.mode === mode && revealTokenRef.current === token;
      if (!catalog.has(panelId)) {
        setMessage(`${panelId}パネルを利用できません。`);
        return;
      }
      const reveal = async (): Promise<void> => {
        while (layoutChangeRef.current) await layoutChangeRef.current.catch(() => undefined);
        if (!isCurrent()) return;
        const placed = inPlace ? displayedFrame(workspaceRef.current, panelId) : undefined;
        // Focusing an already mounted surface cannot unmount the editor or write the journal.
        // A hidden panel or an inactive tab still goes through the guarded layout transaction.
        if (!placed) {
          const change = (current: WorkspaceLayout) =>
            visiblePanelIds(current.root).includes(panelId)
              ? activateWorkspacePanel(current, panelId)
              : showWorkspacePanel(current, panelId);
          const success =
            fromMenu && visibleIds.includes(panelId)
              ? 'パネルを選びました。次回も使うには配置を保存してください。'
              : 'パネルを開きました。次回も使うには配置を保存してください。';
          const allowed = await changeLayout(change, inPlace ? '' : success, true, isCurrent);
          if (!allowed || !isCurrent()) return;
        }
        const floatingTarget = placed?.dataset.floatingPanel === panelId;
        setFloating(current => {
          if (!isCurrent()) return current;
          const target = current.find(item => item.panelId === panelId);
          if (!target || (floatingTarget && current.at(-1) === target)) return current;
          const others = current.filter(item => item !== target);
          return floatingTarget ? [...others, target] : others;
        });
        if (fromMenu || getFocusTarget) setMaximizedPanelId(current => (isCurrent() && current !== panelId ? null : current));
        if (fromMenu || inPlace) {
          if (panelMenuRef.current) panelMenuRef.current.open = false;
          setPanelQuery('');
        }
        onActivePanelChange?.(panelId);
        setPanelFocus({ panelId, getFocusTarget, preventScroll: fromMenu, isCurrent });
      };
      void reveal();
    },
    [catalog, changeLayout, mode, onActivePanelChange, scope, visibleIds],
  );
  const focusDestination = useCallback(
    (id: string) => {
      const destination = catalog.get(id)?.destination;
      if (destination) revealPanel({ id, getFocusTarget: destination.focusTarget }, 'destination');
    },
    [catalog, revealPanel],
  );
  useImperativeHandle(commands, () => ({ revealPanel, focusDestination }), [revealPanel, focusDestination]);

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
    void changeLayout(
      () => createWorkspacePreset(preset, panelIds),
      `${presetTitle(preset)}の作業面を開きました。次回も使うには配置を保存してください。`,
    ).then(allowed => {
      if (allowed) {
        setFloating([]);
        setMaximizedPanelId(null);
        setPresetRevision(revision => revision + 1);
        onActivePanelChange?.('editor');
      }
    });
  };

  const save = (): void => {
    const storage = browserStorage();
    const measuredFloating = floating.map(item => {
      const element = Array.from(workspaceRef.current?.querySelectorAll<HTMLElement>('[data-floating-panel]') ?? []).find(
        candidate => candidate.dataset.floatingPanel === item.panelId,
      );
      // Chromium writes inline dimensions on native resizing, not on a CSS viewport constraint or maximization.
      const width = Number.parseFloat(element?.style.width ?? '');
      const height = Number.parseFloat(element?.style.height ?? '');
      return { ...item, width: Math.round(width || item.width), height: Math.round(height || item.height) };
    });
    const saved = storage
      ? saveWorkspaceSnapshot(storage, scope, mode, {
          layout,
          floating: measuredFloating,
        })
      : false;
    if (saved) {
      setFloating(measuredFloating);
      setPersistenceState('valid');
      setMessage('この端末に配置を保存しました。');
    } else {
      setMessage('このブラウザーに配置を保存できませんでした。');
    }
  };

  const hidePanel = (panelId: string): void => {
    void changeLayout(current => hideWorkspacePanel(current, panelId)).then(allowed => {
      if (allowed) setMaximizedPanelId(current => (current === panelId ? null : current));
      if (allowed) window.setTimeout(() => workspaceRef.current?.querySelector<HTMLElement>('.st-workspace-panel')?.focus(), 0);
    });
  };

  const _showPanel = (panelId: string): void => {
    void changeLayout(current => showWorkspacePanel(current, panelId)).then(allowed => {
      if (allowed) setFloating(current => current.filter(item => item.panelId !== panelId));
    });
  };
  const workspaceIdentity = workspaceIdentityRef.current;
  const currentWorkspace = () => workspaceIdentityRef.current === workspaceIdentity;
  const floatPanel = async (panelId: string, point?: { left: number; top: number }): Promise<boolean> => {
    if (!visibleIds.includes(panelId) || visibleIds.length < 2) return false;
    const allowed = await changeLayout(
      current => current,
      'パネルを同じワークスペース内で浮かせました。次回も使うには配置を保存してください。',
      true,
      currentWorkspace,
    );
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
      'パネルをドックに戻しました。次回も使うには配置を保存してください。',
      true,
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
  const toggleMaximize = (panelId: string): void => {
    setMaximizedPanelId(current => (current === panelId ? null : panelId));
  };

  const movePanel = (sourceId: string, targetId: string, nextPlacement: Placement): void => {
    void changeLayout(current => moveWorkspacePanel(current, sourceId, targetId, nextPlacement));
  };

  const activateTab = (panelId: string): Promise<boolean> => {
    return changeLayout(
      current => activateWorkspacePanel(current, panelId),
      'パネルを選びました。次回も使うには配置を保存してください。',
      true,
      () => workspaceIdentityRef.current.scope === scope && workspaceIdentityRef.current.mode === mode,
    ).then(allowed => {
      if (allowed) onActivePanelChange?.(panelId);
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

  const handleDrop = (sourceId: string, targetId: string, nextPlacement: Placement): void => {
    if (sourceId !== targetId && visibleIds.includes(sourceId) && visibleIds.includes(targetId)) {
      movePanel(sourceId, targetId, nextPlacement);
    }
  };

  const titleOf = (panelId: string): string => catalog.get(panelId)?.title ?? panelId;
  const storageLabel =
    persistenceState === 'valid'
      ? '保存済みの配置を読み込みました。'
      : persistenceState === 'invalid'
        ? '保存済みの配置を読み取れません。執筆の初期配置を表示中です。配置を保存すると置き換わります。'
        : persistenceState === 'unavailable'
          ? 'ブラウザーの保存領域を利用できません。'
          : '配置の変更は「配置を保存」を選ぶまで記録されません。';
  const workspaceToolbar = (
    <div className={`${styles.toolbar} st-workspace-toolbar`} role="toolbar" aria-label="ワークスペース配置">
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
              destination && (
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
      <details
        className={`${styles.panelMenu} st-workspace-panel-menu`}
        ref={panelMenuRef}
        onToggle={event => {
          if (event.currentTarget.open) setLayoutEditing(false);
          if (!event.currentTarget.open) setPanelQuery('');
        }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || !event.currentTarget.open) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          panelMenuTriggerRef.current?.focus({ preventScroll: true });
        }}
      >
        <summary className={styles.panelMenuSummary} ref={panelMenuTriggerRef}>
          パネル一覧
        </summary>
        <div className={`${styles.panelMenuList} st-workspace-panel-menu-list`}>
          <label className={`${styles.panelMenuSearch} st-workspace-panel-menu-search`}>
            パネルを検索
            <input
              className={styles.panelMenuSearchInput}
              type="search"
              value={panelQuery}
              onChange={event => setPanelQuery(event.target.value)}
            />
          </label>
          {matchingPanels.length === 0 && <p role="status">一致するパネルはありません。</p>}
          {matchingPanels.map(panel => {
            const visible = visibleIds.includes(panel.id);
            const isFloating = floating.some(item => item.panelId === panel.id);
            return (
              <div className={`${styles.panelMenuItem} st-workspace-panel-menu-item`} data-panel-menu-id={panel.id} key={panel.id}>
                <div className={styles.panelMenuIdentity}>
                  <span className={styles.panelMenuItemTitle}>{panel.title}</span>
                  <span className={styles.panelMenuState}>{isFloating ? '浮動表示中' : visible ? '配置中' : '非表示'}</span>
                </div>
                <div className={styles.panelMenuActions}>
                  <Button
                    tone="outline"
                    size="inline"
                    type="button"
                    aria-label={isFloating ? `${panel.title}をドックに戻す` : visible ? `${panel.title}を開く` : `${panel.title}を表示`}
                    disabled={changing}
                    onClick={() => revealPanel({ id: panel.id }, 'menu')}
                  >
                    {isFloating ? 'ドックに戻す' : visible ? '開く' : '表示'}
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
        </div>
      </details>
      <div className={styles.layoutActions}>
        {Boolean(layoutEditing) && (
          <Button tone="quietMuted" size="control" type="button" aria-label="配置を保存" onClick={save} disabled={changing}>
            配置を保存
          </Button>
        )}
        <Button
          tone={layoutEditing ? 'outline' : 'quietMuted'}
          size="control"
          type="button"
          aria-controls={moveControlsId}
          aria-expanded={layoutEditing}
          onClick={() => {
            if (!layoutEditing && panelMenuRef.current?.open) panelMenuRef.current.open = false;
            setLayoutEditing(!layoutEditing);
          }}
        >
          レイアウト
        </Button>
      </div>
    </div>
  );
  const layoutMoveControls = (
    <fieldset
      id={moveControlsId}
      className={`${styles.moveControls} st-workspace-move-controls`}
      aria-label="パネルの配置"
      hidden={!layoutEditing}
    >
      <label className={styles.moveLabel}>
        <span>移動するパネル</span>
        <Select
          className={styles.moveSelect}
          value={moveSource}
          onChange={event => setMoveSource(event.target.value)}
          disabled={changing || visibleIds.length < 2}
        >
          {visibleIds.map(id => (
            <option value={id} key={id}>
              {titleOf(id)}
            </option>
          ))}
        </Select>
      </label>
      <label className={styles.moveLabel}>
        <span>移動先のパネル</span>
        <Select
          className={styles.moveSelect}
          value={moveTarget}
          onChange={event => setMoveTarget(event.target.value)}
          disabled={changing || visibleIds.length < 2}
        >
          {visibleIds
            .filter(id => id !== moveSource)
            .map(id => (
              <option value={id} key={id}>
                {titleOf(id)}
              </option>
            ))}
        </Select>
      </label>
      <label className={styles.moveLabel}>
        <span>配置</span>
        <Select
          className={styles.moveSelect}
          value={placement}
          onChange={event => setPlacement(event.target.value as Placement)}
          disabled={changing}
        >
          <option value="tab">同じタブ</option>
          <option value="left">左</option>
          <option value="right">右</option>
          <option value="top">上</option>
          <option value="bottom">下</option>
        </Select>
      </label>
      <Button
        tone="primary"
        size="control"
        type="button"
        aria-label="パネルを移動"
        disabled={changing || !moveSource || !moveTarget}
        onClick={() => movePanel(moveSource, moveTarget, placement)}
      >
        移動
      </Button>
    </fieldset>
  );
  const noteActivePanel = (target: EventTarget | null): void => {
    if (!(target instanceof HTMLElement)) return;
    const panelId = target.closest<HTMLElement>('[data-workspace-panel]')?.dataset.workspacePanel;
    if (panelId) onActivePanelChange?.(panelId);
  };

  const surface = (
    <section
      ref={workspaceRef}
      className={`${styles.workspace} st-workspace st-workspace-${mode}`}
      data-preset={docked.preset}
      data-layout-editing={layoutEditing ? 'true' : 'false'}
      data-maximized-panel={maximizedPanelId ?? undefined}
      aria-label="可変ワークスペース"
      onFocusCapture={event => noteActivePanel(event.target)}
      onPointerDownCapture={event => {
        noteActivePanel(event.target);
        const target = event.target;
        const hint = dragHintRef.current;
        if (
          !(target instanceof HTMLElement) ||
          !hint ||
          changingRef.current ||
          maximizedPanelId ||
          !event.isPrimary ||
          event.pointerType !== 'mouse' ||
          event.button !== 0 ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        const tab = target.closest<HTMLElement>('[data-panel-tab]');
        const handle = target.closest<HTMLElement>('.st-workspace-panel-heading,.st-workspace-float-handle');
        // Layout editing owns native tab/grip drags and its five explicit placement targets.
        if (
          tab
            ? layoutEditing
            : !handle || target.closest('button,input,select,textarea,a,[contenteditable=true],[draggable=true],[data-placement]')
        )
          return;
        const frame =
          tab?.closest('.st-workspace-stack')?.querySelector<HTMLElement>('[data-workspace-panel]') ??
          handle?.closest<HTMLElement>('[data-workspace-panel],[data-floating-panel]');
        const panelId = tab?.dataset.panelTab ?? frame?.dataset.floatingPanel ?? frame?.dataset.workspacePanel;
        const surface = event.currentTarget.querySelector<HTMLElement>('.st-workspace-layout');
        if (!frame || !panelId || !surface) return;
        const record = floating.find(item => item.panelId === panelId);
        if (!record && visibleIds.length < 2) return;
        const source = frame.closest<HTMLElement>('.st-workspace-stack') ?? frame;
        const root = record?.home
          ? dockView(layout, floating, panelId).root
          : record
            ? showWorkspacePanel(docked, panelId).root
            : docked.root;
        const area = surface.getBoundingClientRect();
        let home = record ? homeBounds(root, panelId, area) : source.getBoundingClientRect();
        // A full-workspace tab group still needs both a return target and somewhere to float.
        if (home && root.type !== 'split') home = { left: home.left, top: home.top, width: home.width, height: Math.min(52, home.height) };
        if (!home) return;
        const focused =
          frame.contains(document.activeElement) && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        const body = frame.querySelector<HTMLElement>('.st-workspace-panel-body,.st-workspace-float-content');
        const previousScroll = body ? ([body.scrollLeft, body.scrollTop] as const) : undefined;
        dragSession.current?.abort();
        if (!tab || tab.getAttribute('aria-selected') === 'true') event.preventDefault();
        dragSession.current = beginPanelDrag(event.nativeEvent, event.currentTarget, frame, hint, home, record, result => {
          if (!currentWorkspace()) return;
          if (result.kind === 'move') {
            moveFloatingPanel(panelId, result.left, result.top);
            return;
          }
          const focusAtDrop = document.activeElement;
          const ownedFocus = (focused && focusAtDrop === focused) || tab?.contains(focusAtDrop) || handle?.contains(focusAtDrop);
          const committed = result.kind === 'dock' ? dockFloatingPanel(panelId) : floatPanel(panelId, result);
          // The already guarded placement is the only operation; restore presentation after its DOM commit.
          void committed.then(allowed =>
            requestAnimationFrame(() => {
              if (!allowed || !currentWorkspace()) return;
              const next = displayedFrame(workspaceRef.current, panelId);
              if (!next || next === frame) return;
              const nextBody = next.querySelector<HTMLElement>('.st-workspace-panel-body,.st-workspace-float-content');
              if (previousScroll && nextBody) nextBody.scrollTo(...previousScroll);
              // A delayed draft guard must not take focus back from a newer keyboard or pointer destination.
              if (!ownedFocus || (document.activeElement !== document.body && document.activeElement !== focusAtDrop)) return;
              if (focused && next.contains(focused)) {
                if (panelId === 'editor' && focused.isContentEditable) {
                  catalog.get(panelId)?.destination?.focusTarget(next)?.focus({ preventScroll: true });
                } else focused.focus({ preventScroll: true });
              } else if (document.activeElement === document.body) next.focus({ preventScroll: true });
            }),
          );
        });
      }}
    >
      <div className={`${styles.controls} st-workspace-desktop-controls`}>
        {workspaceToolbar}
        {layoutMoveControls}
      </div>

      {persistenceState === 'invalid' ? (
        <p className={`${styles.warning} st-workspace-warning`} role="alert">
          {storageLabel}
        </p>
      ) : null}
      {!message && persistenceState === 'unavailable' ? (
        <p className={`${styles.storageState} st-workspace-storage-state`} role="status">
          {storageLabel}
        </p>
      ) : null}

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
          catalog={catalog}
          visibleCount={visibleIds.length}
          onActivate={activateTab}
          onHide={hidePanel}
          onDrop={handleDrop}
          onResize={resize}
          onFloat={(id, button) => placeFromButton(id, button, floatPanel)}
          onMaximize={toggleMaximize}
          maximizedPanelId={maximizedPanelId}
          presetRevision={presetRevision}
        />
      </div>
      {floating.map(item => (
        <FloatingFrame
          key={item.panelId}
          record={item}
          panel={catalog.get(item.panelId)}
          onMove={moveFloatingPanel}
          onDock={(id, button) => placeFromButton(id, button, dockFloatingPanel)}
          maximized={maximizedPanelId === item.panelId}
          onMaximize={toggleMaximize}
        />
      ))}
    </section>
  );
  return (
    <div className={styles.workspaceWithNotice}>
      {surface}
      {message ? (
        <StatusMessage className={`${styles.messageLine} st-workspace-message`} frame="notice" role="status" aria-live="polite">
          {message}
        </StatusMessage>
      ) : null}
    </div>
  );
}
