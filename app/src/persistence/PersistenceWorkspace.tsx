import type { BrowserEditorDocument, ModuleStatus, SnapshotId, UiContribution } from '@codexia/contracts';
import { nextOrderKey, snapshotKey } from '@codexia/contracts';
import type {
  ChangeSet,
  DocumentId,
  DocumentRevision,
  EvidenceId,
  KnowledgeNode,
  KnowledgeNodeId,
  Document as PersistenceDocument,
  Project as PersistenceProject,
  ProjectId,
  RevisionId,
} from '@codexia/persistence-contracts';
import { useSelector } from '@xstate/react';
import {
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { api, type EditorSnapshotRead, type PersistenceAnchorView } from '../api';
import { ApiError } from '../api-error';
import { availableModulePanels } from '../application/AvailableModulePanels';
import type { AuthoringEvent } from '../application/authoring-coordinator';
import type { WorkspacePanel, WorkspacePanelRequest } from '../application/contracts';
import { parseApplicationLocation } from '../application/navigation';
import {
  type PersistenceSaveProjection,
  persistenceSaveProjectionEqual,
  selectPersistenceSaveProjection,
} from '../application/persistence-save-machine';
import type { ActiveDocument as PersistenceActiveDocument } from '../application/persistence-save-state';
import { shouldProtectBeforeUnload } from '../application/unload-protection';
import { JobInbox } from '../components/JobInbox';
import { ThemeControl } from '../components/ThemeControl';
import { workspaceContributions } from '../contributions/catalog';
import { ProposalReview } from '../contributions/ProposalReview';
import { type DocumentEvidenceState, initializeDocumentEvidence, markEvidenceNeedsReview } from '../editor/evidence';
import { type EvidenceRangeRequest, ManuscriptInput, type ManuscriptInputHandle, type ManuscriptPosition } from '../editor/ManuscriptInput';
import { MobileReadingPager, readingPageClassNames } from '../editor/MobileReadingPager';
import { TermAwareRubyText } from '../editor/TermAwareRubyText';
import type { EditorTermSpan } from '../editor/terms';
import {
  loadTypographySettings,
  storeTypographySettings,
  TYPOGRAPHY_PRESETS,
  type TypographyPresetId,
  typographyPresetValues,
} from '../editor/typography';
import { WRITING_SYMBOLS } from '../editor/writingSymbols';
import { formatHandoffHint, loadReadingPage, loadWritingResume, mergeContinueCandidates } from '../resume/continueCandidates';
import { useRecentActivityResume } from '../resume/useRecentActivityResume';
import { DesktopShell } from '../shells/desktop/DesktopShell';
import type { JournalProposal } from '../storage/journal';
import { BrowserJournal } from '../storage/journal';
import { applyThemeMode, loadThemeMode, persistThemeMode } from '../theme';
import { Button } from '../ui/Button';
import { Select, TextInput } from '../ui/Field';
import { fieldStyle } from '../ui/field.css';
import { visuallyHidden } from '../ui/visually-hidden.css';
import { editorAdapter, type WorkspaceAuthoringCoordinator } from './authoring-composition';
import { DocumentOutlineTree, type OutlineTreeDocument } from './DocumentOutlineTree';
import { emptyKnowledgeDraft, KnowledgeContextInspector, type KnowledgeDraft } from './KnowledgeContextInspector';
import { extractMarkdownHeadings } from './markdownOutline';
import { NativeChangeSetReview } from './NativeChangeSetReview';
import * as conflict from './PersistenceConflict.css';
import * as editorStyle from './PersistenceEditor.css';
import * as editorColumn from './PersistenceEditorColumn.css';
import * as knowledgeStyle from './PersistenceKnowledge.css';
import { PersistenceLegacyDraftImport } from './PersistenceLegacyDraftImport';
import * as libraryStyle from './PersistenceLibrary.css';
import * as linkActions from './PersistenceLinkActions.css';
import * as noticeStyle from './PersistenceNotice.css';
import * as readingStyle from './PersistenceReading.css';
import * as revisionPanel from './PersistenceRevisions.css';
import * as saveState from './PersistenceSaveState.css';
import { PersistenceScratch, type ScratchGuard } from './PersistenceScratch';
import { root as workspaceRoot } from './PersistenceWorkspace.css';
import { RevisionDifference } from './RevisionDifference';
import { navigationBlockMessage, saveErrorMessage } from './saveMessages';
import { workspaceSelectionPath, writeWorkspaceSelection } from './selection';

type ActiveDocument = PersistenceActiveDocument<DocumentEvidenceState>;

interface EvidenceJump extends EvidenceRangeRequest {
  projectId: string;
  documentId: string;
  positionConfirmed: boolean;
}

type ContinuePosition = ({ kind: 'writing' } & ManuscriptPosition) | { kind: 'reading'; pageIndex: number };

interface ContinueRequest {
  projectId: string;
  documentId: string;
  intent: number;
  position: ContinuePosition;
}

interface KnowledgeCreateIntent {
  projectId: string;
  id: KnowledgeNodeId;
  type: string;
  name: string;
  needsReconciliation: boolean;
}

interface EvidenceLoadIssue {
  projectId: string;
  documentId: string;
  revisionId: string;
  message: string;
  retrying: boolean;
}

interface EvidenceLoadPending {
  projectId: string;
  documentId: string;
  revisionId: string;
}

interface OutlineDocument extends PersistenceDocument {
  children: OutlineDocument[];
  misplaced?: boolean;
}

function documentKindLabel(kind: string): string {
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

function documentMoveTargets(documents: PersistenceDocument[], selected: PersistenceDocument): Array<{ id: string; label: string }> {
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

function knowledgeTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    person: '人物',
    character: '人物',
    place: '場所',
    event: '出来事',
    setting: '設定',
    term: '用語',
    object: '物・道具',
  };
  return labels[type] ?? '知識';
}

function buildDocumentOutline(documents: readonly PersistenceDocument[]): OutlineDocument[] {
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

function filterDocumentOutline(items: readonly OutlineDocument[], query: string): OutlineDocument[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...items];
  return items.flatMap(item => {
    const children = filterDocumentOutline(item.children, normalized);
    return item.title.toLocaleLowerCase().includes(normalized) || children.length > 0 ? [{ ...item, children }] : [];
  });
}

function findOutlineNode(items: readonly OutlineDocument[], id: string): OutlineDocument | null {
  for (const item of items) {
    if (item.id === id) return item;
    const found = findOutlineNode(item.children, id);
    if (found) return found;
  }
  return null;
}

function firstOutlineNodeId(items: readonly OutlineDocument[]): string | null {
  return items[0]?.id ?? null;
}

function buildOutlineTreeItems(items: readonly OutlineDocument[], active: ActiveDocument | null): OutlineTreeDocument[] {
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
    for (const heading of extractMarkdownHeadings(active.markdown)) {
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

function findOutlineTreeItem(items: readonly OutlineTreeDocument[], id: string): OutlineTreeDocument | null {
  for (const item of items) {
    if (item.id === id) return item;
    const found = findOutlineTreeItem(item.children, id);
    if (found) return found;
  }
  return null;
}

function outlineAncestors(items: readonly OutlineDocument[], id: string, ancestors: OutlineDocument[] = []): OutlineDocument[] | null {
  for (const item of items) {
    if (item.id === id) return ancestors;
    const found = outlineAncestors(item.children, id, [...ancestors, item]);
    if (found) return found;
  }
  return null;
}

type RevisionChange = { kind: 'discard' } | { kind: 'restore'; source: DocumentRevision };
type RevisionConfirmation = RevisionChange & { current: ActiveDocument };

/** Presentation only: the machine's projection, the revision, the journal and the pending save remain authoritative. */
function saveProtectionLabel(projection: PersistenceSaveProjection, pendingSave: boolean): string {
  if (projection.protection === 'failed') return 'この入力はまだ保護されていません';
  if (projection.protection === 'other-tab') return '別タブの下書きを確認してください';
  if (projection.conflictRevisionId !== undefined) return '別の版と競合しています';
  if (projection.save === 'failed') return pendingSave ? '保存結果を確認できません' : '作品への保存を確認できません';
  const stored = projection.protection === 'protected';
  if (projection.save === 'saving') {
    if (!projection.dirty) return '作品への保存を確認中';
    return stored ? '保存中・追加入力はブラウザーに記録済み' : '保存中・追加入力を保護中';
  }
  if (projection.dirty) return stored ? 'このブラウザーに下書きあり' : 'この入力を保護中';
  return projection.save === 'saved' && stored ? '作品に保存済み' : '保存状態を確認中';
}

type DesktopDurability = 'draft' | 'saving' | 'uncertain' | 'saved';

function desktopDurabilityFor(projection: PersistenceSaveProjection | null): DesktopDurability | undefined {
  if (!projection) return undefined;
  if (
    projection.conflictRevisionId !== undefined ||
    projection.error !== null ||
    projection.save === 'failed' ||
    projection.protection === 'failed' ||
    projection.protection === 'other-tab'
  )
    return 'uncertain';
  if (projection.save === 'saving') return 'saving';
  if (projection.dirty) return 'draft';
  return projection.save === 'saved' && projection.protection === 'protected' ? 'saved' : 'uncertain';
}

function persistSelectionSafely(authorScope: string, selection: { projectId: string; documentId: string }): void {
  try {
    writeWorkspaceSelection(window.localStorage, authorScope, selection);
  } catch {
    /* Route and journal state do not depend on preferences. */
  }
}

export function PersistenceWorkspace({
  coordinator,
  onSignOut,
  sessionBlocked = false,
}: {
  /** The Authoring Coordinator of this author scope. Created and disposed by the Composition Root. */
  coordinator: WorkspaceAuthoringCoordinator;
  onSignOut: () => void;
  sessionBlocked?: boolean;
}) {
  const mode = 'desktop';
  const authorScope = coordinator.authorScope;
  const textSelectionRef = useRef<{ from: number; to: number; text: string } | null>(null);
  const legacyImportTargetRef = useRef<{
    authorScope: string;
    projectId: string;
    documentId: string;
    revisionId: string;
    generation: number;
    markdown: string;
  } | null>(null);
  const pageWasHiddenRef = useRef(false);
  const loadedDocumentsProjectRef = useRef<string | null>(null);
  const [reading, setReading] = useState(false);
  const [printSnapshot, setPrintSnapshot] = useState<{ documentId: string; generation: number; markdown: string } | null>(null);
  const [readingDirection, setReadingDirection] = useState<'horizontal' | 'vertical'>('horizontal');
  const [readingPage, setReadingPage] = useState(0);
  const [typography, setTypography] = useState(loadTypographySettings);
  const editorPositionRef = useRef<{ cursorSentenceIndex: number | null; scrollTop: number }>({ cursorSentenceIndex: null, scrollTop: 0 });
  const [theme, setTheme] = useState(loadThemeMode);
  const [themeError, setThemeError] = useState('');
  const [journal, setJournal] = useState<BrowserJournal | null>(null);
  const [journalError, setJournalError] = useState('');
  const [modules, setModules] = useState<ModuleStatus[]>([]);
  const [contributions, setContributions] = useState<UiContribution[]>([]);
  const moduleReadRef = useRef<EditorSnapshotRead | null>(null);
  const moduleSequenceRef = useRef(0);
  const [moduleSnapshot, setModuleSnapshot] = useState<SnapshotId | null>(null);
  const [proposals, setProposals] = useState<JournalProposal[]>([]);
  const [moduleError, setModuleError] = useState('');
  const [projects, setProjects] = useState<PersistenceProject[]>([]);
  const [explicitRouteDocumentId, setExplicitRouteDocumentId] = useState(() => {
    const route = parseApplicationLocation(window.location.href);
    return route?.mode === mode ? (route.resource?.sceneId ?? '') : '';
  });
  const [projectId, setProjectId] = useState(() => coordinator.selection()?.projectId ?? '');
  const [projectPageReady, setProjectPageReady] = useState(false);
  const [projectPageLoading, setProjectPageLoading] = useState(false);
  const [projectNextCursor, setProjectNextCursor] = useState<string | null>(null);
  const projectPageSequenceRef = useRef(0);
  const [nativeReviewEpoch, setNativeReviewEpoch] = useState(0);
  const [nativeOutlineEpoch, setNativeOutlineEpoch] = useState(0);
  const [nativeReviewRequest, setNativeReviewRequest] = useState<{ projectId: string; changeSetId: string }>();
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const [documents, setDocuments] = useState<PersistenceDocument[]>([]);
  const structureMutationRef = useRef(false);
  const [collapsedDocumentIds, setCollapsedDocumentIds] = useState<Set<string>>(() => new Set());
  const [outlineQuery, setOutlineQuery] = useState('');
  const [outlineZoomRoot, setOutlineZoomRoot] = useState<string | null>(null);
  const [outlineFocusedId, setOutlineFocusedId] = useState('');
  const [documentId, setDocumentId] = useState('');
  const lastOutlineSelectionRef = useRef('');
  const [nodes, setNodes] = useState<KnowledgeNode[]>([]);
  const [knowledgeListError, setKnowledgeListError] = useState('');
  const [knowledgeListLoading, setKnowledgeListLoading] = useState(false);
  const [knowledgeListRetryEpoch, setKnowledgeListRetryEpoch] = useState(0);
  const [knowledgeQuery, setKnowledgeQuery] = useState('');
  const [knowledgeTypeFilter, setKnowledgeTypeFilter] = useState('');
  const [knowledgeStatusFilter, setKnowledgeStatusFilter] = useState('');
  const [knowledgeNextCursor, setKnowledgeNextCursor] = useState<string | null>(null);
  const [knowledgeComplete, setKnowledgeComplete] = useState(false);
  const [knowledgePageLoading, setKnowledgePageLoading] = useState(false);
  const knowledgeBrowseSequenceRef = useRef(0);
  const refreshKnowledgeBrowse = useCallback(() => setKnowledgeListRetryEpoch(current => current + 1), []);
  const [nodeId, setNodeId] = useState('');
  const [selectedKnowledgeNode, setSelectedKnowledgeNode] = useState<KnowledgeNode | null>(null);
  const [knowledgeDrafts, setKnowledgeDrafts] = useState<Record<string, KnowledgeDraft>>({});
  const [knowledgeSelectionError, setKnowledgeSelectionError] = useState<{ projectId: string; nodeId: string; message: string } | null>(
    null,
  );
  const [nodeEvidence, setNodeEvidence] = useState<{ projectId: string; nodeId: string; evidence: PersistenceAnchorView[] } | null>(null);
  const [nodeEvidenceError, setNodeEvidenceError] = useState('');
  const [evidenceJump, setEvidenceJump] = useState<EvidenceJump>();
  // The open document as the coordinator projects it. The coordinator's session is the only writer; text typed
  // since the last projection is read with `coordinator.readSession()`.
  const active = useSyncExternalStore(coordinator.subscribe, coordinator.getSessionProjection);
  const loadingDocument = useSyncExternalStore(coordinator.subscribe, coordinator.getLoadingDocument);
  const [revisionConfirmation, setRevisionConfirmation] = useState<RevisionConfirmation | null>(null);
  const revisionDialogRef = useRef<HTMLDialogElement>(null);
  const revisionDialogTitle = useId();
  useEffect(() => {
    if (sessionBlocked) revisionDialogRef.current?.close('cancel');
  }, [sessionBlocked]);
  const scratchGuardRef = useRef<ScratchGuard | null>(null);
  const registerScratchGuard = useCallback((guard: ScratchGuard | null) => {
    scratchGuardRef.current = guard;
  }, []);
  const editorRef = useRef<ManuscriptInputHandle>(null);
  const [editorPortalContainer] = useState<HTMLElement | null>(() => {
    if (typeof document === 'undefined') return null;
    const container = document.createElement('div');
    container.className = 'pg-preserved-editor-container';
    container.hidden = true;
    container.inert = true;
    container.setAttribute('aria-hidden', 'true');
    return container;
  });
  const editorPortalParkingRef = useRef<HTMLDivElement>(null);
  const attachEditorPortalParking = useCallback(
    (parking: HTMLDivElement | null) => {
      editorPortalParkingRef.current = parking;
      if (parking && editorPortalContainer) parking.append(editorPortalContainer);
    },
    [editorPortalContainer],
  );
  const continueRequestRef = useRef<ContinueRequest | undefined>(undefined);
  const [pendingContinue, setPendingContinue] = useState<number>();
  const panelRequestSequenceRef = useRef(0);
  const creationInFlightRef = useRef(false);
  const projectCreationIntentRef = useRef<{ id: ProjectId; title: string } | null>(null);
  const documentCreationIntentRef = useRef<{
    projectId: string;
    documentId: DocumentId;
    parentId: DocumentId | null;
    kind: string;
    title: string;
    orderKey: string;
    appendToEnd: true;
    markdown: string;
    idempotencyKey: string;
  } | null>(null);
  const [resumeEpoch, setResumeEpoch] = useState(0);
  const [loadingWorkspace, setLoading] = useState(false);
  const loading = loadingWorkspace || loadingDocument;
  const [workTransferBusy, setWorkTransferBusy] = useState(false);
  const [workTransferStatus, setWorkTransferStatus] = useState('');
  const openWorkExportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => openWorkExportAbort.current?.abort(), [projectId]);
  const attachWorkTransfer = useCallback((element: HTMLDetailsElement | null) => {
    if (element === null) openWorkExportAbort.current?.abort();
  }, []);
  const [pageError, setPageError] = useState('');
  const [outlineError, setOutlineError] = useState('');
  const [outlineReadyProject, setOutlineReadyProject] = useState('');
  const [notice, setNotice] = useState('');
  const [projectTitle, setProjectTitle] = useState('');
  const [documentKind, setDocumentKind] = useState('scene');
  const [renameTitle, setRenameTitle] = useState('');
  const [orderRank, setOrderRank] = useState(0);
  const [moveParent, setMoveParent] = useState('');
  const [documentTitle, setDocumentTitle] = useState('');
  const [newDocumentParent, setNewDocumentParent] = useState('');
  const [knowledgeName, setKnowledgeName] = useState('');
  const [knowledgeType, setKnowledgeType] = useState('person');
  const [knowledgeCreateError, setKnowledgeCreateError] = useState<{ projectId: string; message: string } | null>(null);
  const knowledgeCreateIntentRef = useRef<KnowledgeCreateIntent | null>(null);
  const [knowledgeCreatePending, setKnowledgeCreatePending] = useState(false);
  const [knowledgeCreateUncertain, setKnowledgeCreateUncertain] = useState<{ projectId: string; nodeId: KnowledgeNodeId } | null>(null);
  const [revisions, setRevisions] = useState<DocumentRevision[]>([]);
  const [showRevisions, setShowRevisions] = useState(false);
  const [revisionCursor, setRevisionCursor] = useState<string | null>(null);
  const [revisionPageLoading, setRevisionPageLoading] = useState(false);
  const [revisionPageError, setRevisionPageError] = useState('');
  const revisionPageSequenceRef = useRef(0);
  const [selectedEvidenceId, setSelectedEvidenceId] = useState('');
  const [evidenceLoadIssue, setEvidenceLoadIssue] = useState<EvidenceLoadIssue | null>(null);
  const [evidenceLoadPending, setEvidenceLoadPending] = useState<EvidenceLoadPending | null>(null);
  const evidenceReadSequenceRef = useRef(0);
  const evidenceReadControllerRef = useRef<AbortController | null>(null);
  const [requestedPanel, setRequestedPanel] = useState<WorkspacePanelRequest>();

  const resume = useRecentActivityResume({
    binding: projectId
      ? { projectId, authorScope, projectScopeKey: projectId, documentId, viewTarget: reading ? 'reading' : 'writing' }
      : null,
    enabled: Boolean(projectId),
  });
  const project = projects.find(candidate => candidate.id === projectId) ?? null;
  const selectedDocument = documents.find(candidate => candidate.id === documentId) ?? null;
  const explicitRouteDocumentUnavailable = Boolean(
    explicitRouteDocumentId &&
      outlineReadyProject === projectId &&
      coordinator.selection()?.projectId === projectId &&
      coordinator.selection()?.documentId === explicitRouteDocumentId &&
      !documents.some(candidate => candidate.id === explicitRouteDocumentId),
  );
  const missingExplicitRouteDocument = Boolean(project && explicitRouteDocumentUnavailable);
  const openDocumentMissingFromOutline = active?.document.projectId === projectId && outlineReadyProject === projectId && !selectedDocument;
  const canCreateDocument = outlineReadyProject === projectId && !!projectId && documents.length < 999;
  const documentOutline = useMemo(() => buildDocumentOutline(documents), [documents]);
  const filteredDocumentOutline = useMemo(() => filterDocumentOutline(documentOutline, outlineQuery), [documentOutline, outlineQuery]);
  const zoomNode = useMemo(
    () => (outlineZoomRoot ? findOutlineNode(documentOutline, outlineZoomRoot) : null),
    [documentOutline, outlineZoomRoot],
  );
  const zoomResults = useMemo(() => (zoomNode ? filterDocumentOutline([zoomNode], outlineQuery) : []), [zoomNode, outlineQuery]);
  const visibleDocumentOutline = zoomNode ? zoomResults : filteredDocumentOutline;
  const outlineTreeItems = useMemo(
    () => buildOutlineTreeItems(visibleDocumentOutline, active?.document.projectId === projectId ? active : null),
    [visibleDocumentOutline, active?.document.id, active?.document.projectId, active?.markdown, projectId],
  );
  const outlineFocusId =
    findOutlineTreeItem(outlineTreeItems, outlineFocusedId)?.id ??
    findOutlineTreeItem(outlineTreeItems, documentId)?.id ??
    firstOutlineNodeId(visibleDocumentOutline);
  const zoomAncestors = outlineZoomRoot ? (outlineAncestors(documentOutline, outlineZoomRoot) ?? []) : [];
  const activeDocument = active?.document;
  const writingContext = useMemo(() => {
    const ancestors =
      activeDocument && outlineReadyProject === activeDocument.projectId ? outlineAncestors(documentOutline, activeDocument.id) : null;
    return [...(ancestors ?? [])]
      .reverse()
      .map(ancestor => ancestor.title)
      .concat(project ? [project.title] : [])
      .join(' / ');
  }, [activeDocument, documentOutline, outlineReadyProject, project]);
  const moveTargets = useMemo(() => (activeDocument ? documentMoveTargets(documents, activeDocument) : []), [documents, activeDocument]);
  const moveTargetAvailable = !moveParent || moveTargets.some(target => target.id === moveParent);
  const openCreation = useCallback((kind: 'project' | 'document') => {
    setRequestedPanel({
      id: 'outline',
      sequence: ++panelRequestSequenceRef.current,
      getFocusTarget: panel => {
        const selector = kind === 'project' ? '.pg-library-create' : '.pg-library-create-document';
        const details = panel.querySelector<HTMLDetailsElement>(selector);
        if (!details) return undefined;
        details.open = true;
        return details.querySelector<HTMLInputElement>('input') ?? undefined;
      },
    });
  }, []);
  useEffect(() => {
    if (!documentId || !projectId) {
      lastOutlineSelectionRef.current = '';
      return;
    }
    const byId = new Map<string, PersistenceDocument>(
      documents.filter(document => document.projectId === projectId).map(document => [document.id, document]),
    );
    const selected = byId.get(documentId);
    if (!selected) return; // A route can select a document before the list arrives.
    const ancestors: string[] = [];
    const visited = new Set<string>([documentId]);
    let parent = selected.parentId ? byId.get(selected.parentId) : undefined;
    while (parent && !visited.has(parent.id)) {
      ancestors.push(parent.id);
      visited.add(parent.id);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    const selection = JSON.stringify([projectId, documentId, ancestors]);
    if (lastOutlineSelectionRef.current === selection) return;
    lastOutlineSelectionRef.current = selection;
    setCollapsedDocumentIds(current => {
      if (!ancestors.some(id => current.has(id))) return current;
      const next = new Set(current);
      for (const id of ancestors) next.delete(id);
      return next;
    });
  }, [documents, documentId, projectId]);
  const selectedNode =
    nodes.find(candidate => candidate.id === nodeId && candidate.projectId === projectId) ??
    (selectedKnowledgeNode?.id === nodeId && selectedKnowledgeNode.projectId === projectId ? selectedKnowledgeNode : null);
  const knowledgeDraftKey = selectedNode ? JSON.stringify([authorScope, selectedNode.projectId, selectedNode.id]) : null;
  const selectedNodeError =
    knowledgeSelectionError?.projectId === projectId && knowledgeSelectionError.nodeId === nodeId ? knowledgeSelectionError.message : '';
  const selectedNodeEvidence =
    nodeEvidence?.projectId === projectId && nodeEvidence.nodeId === selectedNode?.id ? nodeEvidence.evidence : null;

  const updateRouteSelection = useCallback((selection: { projectId: string; documentId: string } | null, replace: boolean) => {
    const nextPath = workspaceSelectionPath(mode, selection, window.location.search);
    const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextPath === currentPath) return;
    window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', nextPath);
  }, []);

  /** A selection the coordinator confirmed becomes the stored selection and the route. */
  const commitSelection = useCallback(
    (next: { projectId: string; documentId: string }, replaceRoute: boolean) => {
      coordinator.confirmSelection(next);
      persistSelectionSafely(authorScope, next);
      updateRouteSelection(next, replaceRoute);
    },
    [authorScope, coordinator, updateRouteSelection],
  );

  // Display-only wording of the last failed save. Whether a save failed is the machine's fact.
  const [saveFailureDetail, setSaveFailureDetail] = useState<{
    identity: { projectId: string; documentId: string };
    message: string;
  } | null>(null);
  // The coordinator is the only owner of the editor session and of the save machine, which alone decides save,
  // recovery, conflict and transition protection. This component sends commands and reads projections.
  const saveProjection = useSelector(coordinator.actor, selectPersistenceSaveProjection, persistenceSaveProjectionEqual);
  const readSaveProjection = coordinator.readProjection;
  const _unsettledText = coordinator.hasUnsettledText;
  const closeActiveDocument = useCallback(() => {
    textSelectionRef.current = null;
    coordinator.closeDocument();
  }, [coordinator]);
  const restoring = saveProjection.exclusive === 'restore';
  const legacyImportBusy = saveProjection.exclusive === 'legacy-import';
  // Authentication loss and a same-author resume reach the coordinator, which stops or resumes writing.
  useEffect(() => {
    coordinator.setSessionBlocked(sessionBlocked);
  }, [coordinator, sessionBlocked]);

  // What the coordinator can observe of the editor and protect before a transition. It is bound while mounted.
  useEffect(() => {
    coordinator.bindView({
      isComposing: () => editorRef.current?.isComposing() ?? false,
      readForNavigation: () => editorRef.current?.readForNavigation(),
      protectScratch: async () => {
        await scratchGuardRef.current?.protect();
      },
      flushResume: () => resume.flush(),
    });
    return () => coordinator.bindView(null);
  }, [coordinator, resume.flush]);

  // The editor reports a change synchronously; the coordinator takes the text and tells the machine.
  const onEditorChange = coordinator.editorChanged;

  useEffect(() => {
    let open = true;
    void BrowserJournal.open()
      .then(value => {
        if (!open) {
          value.close();
          return;
        }
        coordinator.bindJournal(value);
        setJournal(value);
        setJournalError('');
      })
      .catch((error: unknown) => {
        if (!open) return;
        setJournalError(error instanceof Error ? error.message : 'IndexedDB回復Journalを開けませんでした。');
      });
    return () => {
      open = false;
      coordinator.journal()?.close();
      coordinator.bindJournal(null);
    };
  }, [coordinator]);

  useEffect(() => {
    const onPageHide = () => {
      pageWasHiddenRef.current = true;
      resume.flush(true);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!pageWasHiddenRef.current && !event.persisted) return;
      pageWasHiddenRef.current = false;
      setResumeEpoch(value => value + 1);
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      const current = coordinator.readSession();
      const unprotectedScratch = scratchGuardRef.current?.hasUnprotectedInput() ?? false;
      if (!current && !unprotectedScratch) return;
      if (unprotectedScratch) {
        event.preventDefault();
        event.returnValue = '';
        return;
      }
      if (!current) return;
      // The machine knows whether the open text is in the journal; a clean text whose stale record is still
      // being removed is also unsafe to unload.
      const projection = selectPersistenceSaveProjection(coordinator.getSnapshot());
      if (
        shouldProtectBeforeUnload({
          isComposing: editorRef.current?.isComposing() ?? false,
          dirty: projection.dirty,
          recovery: projection.protection === 'protected' ? 'stored' : projection.protection,
          unsafeUndo: !projection.dirty && projection.protection === 'pending',
        })
      ) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [coordinator, resume.flush]);

  useEffect(() => {
    if (sessionBlocked) return;
    const controller = new AbortController();
    const deepLinkProjectId = parseApplicationLocation(window.location.href)?.resource?.projectId;
    if (deepLinkProjectId) {
      setProjectId(deepLinkProjectId);
      setPageError('');
      return () => controller.abort();
    }
    setProjectPageLoading(true);
    void api
      .persistenceProjectPage(200, undefined, controller.signal)
      .then(page => {
        if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
        setProjects(page.projects);
        setProjectPageReady(true);
        setProjectNextCursor(page.nextCursor);
        setProjectId(current => current || page.projects[0]?.id || '');
        setPageError('');
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setPageError(error instanceof Error ? error.message : '作品一覧を読み込めませんでした。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setProjectPageLoading(false);
      });
    return () => controller.abort();
  }, [resumeEpoch, sessionBlocked]);

  useEffect(() => {
    if (sessionBlocked || !projectId || projects.some(project => project.id === projectId)) return;
    const controller = new AbortController();
    const requestedProjectId = projectId;
    void api
      .persistenceProject(requestedProjectId, controller.signal)
      .then(({ project }) => {
        if (controller.signal.aborted || projectIdRef.current !== requestedProjectId || coordinator.isSessionBlocked()) return;
        setProjects(current =>
          current.some(item => item.id === project.id)
            ? current.map(item => (item.id === project.id ? project : item))
            : [project, ...current],
        );
        setPageError('');
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && projectIdRef.current === requestedProjectId) {
          setPageError(
            `指定された作品 (${requestedProjectId}) を読み込めませんでした。${error instanceof Error ? error.message : '作品を取得できませんでした。'}`,
          );
        }
      });
    return () => controller.abort();
  }, [projectId, projects, sessionBlocked]);

  async function loadMoreProjects(): Promise<void> {
    if (projectPageLoading || (projectPageReady && !projectNextCursor)) return;
    const sequence = ++projectPageSequenceRef.current;
    const cursor = projectPageReady ? (projectNextCursor ?? undefined) : undefined;
    setProjectPageLoading(true);
    try {
      const page = await api.persistenceProjectPage(200, cursor);
      if (sequence !== projectPageSequenceRef.current || coordinator.isSessionBlocked()) return;
      setProjects(current => {
        const byId = new Map(current.map(project => [project.id, project]));
        for (const project of page.projects) byId.set(project.id, project);
        return [...byId.values()];
      });
      setProjectPageReady(true);
      setProjectNextCursor(page.nextCursor);
      setProjectId(current => current || page.projects[0]?.id || '');
      setPageError('');
    } catch (error) {
      if (sequence === projectPageSequenceRef.current) {
        setPageError(error instanceof Error ? error.message : '作品一覧を読み込めませんでした。');
      }
    } finally {
      if (sequence === projectPageSequenceRef.current) setProjectPageLoading(false);
    }
  }

  useEffect(() => {
    if (sessionBlocked) return;
    setOutlineReadyProject('');
    setOutlineError('');
    if (!projectId) {
      setDocuments([]);
      setDocumentId('');
      closeActiveDocument();
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setPageError('');
    if (loadedDocumentsProjectRef.current !== projectId) {
      loadedDocumentsProjectRef.current = projectId;
      setDocuments([]);
      setNodes([]);
      setNodeId('');
      setSelectedKnowledgeNode(null);
      closeActiveDocument();
    }
    void api
      .persistenceDocuments(projectId, undefined, controller.signal)
      .then(documentResult => {
        if (controller.signal.aborted || coordinator.isSessionBlocked() || projectIdRef.current !== projectId) return;
        setDocuments(documentResult.documents);
        setOutlineReadyProject(projectId);
        const openDocumentId = coordinator.readSession()?.document.projectId === projectId ? coordinator.readSession()?.document.id : null;
        const stored = coordinator.selection();
        setDocumentId(current => {
          if (current && (current === openDocumentId || documentResult.documents.some(item => item.id === current))) return current;
          if (explicitRouteDocumentId && projectId === stored?.projectId && explicitRouteDocumentId === stored.documentId)
            return explicitRouteDocumentId;
          return (
            documentResult.documents.find(item => projectId === stored?.projectId && item.id === stored.documentId)?.id ??
            documentResult.documents[0]?.id ??
            ''
          );
        });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && projectIdRef.current === projectId) {
          setOutlineError(error instanceof Error ? error.message : '作品の内容を読み込めませんでした。');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [closeActiveDocument, coordinator, explicitRouteDocumentId, projectId, resumeEpoch, nativeOutlineEpoch, sessionBlocked]);

  useEffect(() => {
    if (sessionBlocked) return;
    const sequence = ++knowledgeBrowseSequenceRef.current;
    if (!projectId) {
      setNodes([]);
      setNodeId('');
      setSelectedKnowledgeNode(null);
      setKnowledgeListError('');
      setKnowledgeListLoading(false);
      return;
    }
    const controller = new AbortController();
    setKnowledgeListError('');
    setKnowledgeListLoading(true);
    setKnowledgePageLoading(false);
    setKnowledgeNextCursor(null);
    setKnowledgeComplete(false);
    setNodes([]);
    const delay = window.setTimeout(
      () =>
        void api
          .persistenceKnowledgePage(
            projectId,
            {
              q: knowledgeQuery,
              type: knowledgeTypeFilter,
              status: knowledgeStatusFilter,
            },
            controller.signal,
          )
          .then(result => {
            if (
              controller.signal.aborted ||
              sequence !== knowledgeBrowseSequenceRef.current ||
              coordinator.isSessionBlocked() ||
              projectIdRef.current !== projectId
            )
              return;
            setNodes(result.nodes);
            setKnowledgeNextCursor(result.nextCursor);
            setKnowledgeComplete(result.nextCursor === null);
            setKnowledgeListError('');
          })
          .catch((error: unknown) => {
            if (!controller.signal.aborted && sequence === knowledgeBrowseSequenceRef.current && projectIdRef.current === projectId) {
              setKnowledgeListError(error instanceof Error ? error.message : 'Knowledge一覧を読み込めませんでした。');
            }
          })
          .finally(() => {
            if (!controller.signal.aborted && sequence === knowledgeBrowseSequenceRef.current && projectIdRef.current === projectId)
              setKnowledgeListLoading(false);
          }),
      200,
    );
    return () => {
      window.clearTimeout(delay);
      controller.abort();
    };
  }, [projectId, knowledgeQuery, knowledgeTypeFilter, knowledgeStatusFilter, knowledgeListRetryEpoch, resumeEpoch, sessionBlocked]);

  const loadMoreKnowledge = useCallback(async () => {
    if (!projectId || !knowledgeNextCursor || knowledgePageLoading) return;
    const cursor = knowledgeNextCursor;
    const selectedProjectId = projectId;
    const sequence = knowledgeBrowseSequenceRef.current;
    setKnowledgePageLoading(true);
    try {
      const result = await api.persistenceKnowledgePage(selectedProjectId, {
        q: knowledgeQuery,
        type: knowledgeTypeFilter,
        status: knowledgeStatusFilter,
        cursor,
      });
      if (sequence !== knowledgeBrowseSequenceRef.current || projectIdRef.current !== selectedProjectId || coordinator.isSessionBlocked())
        return;
      setNodes(current => [...current, ...result.nodes]);
      setKnowledgeNextCursor(result.nextCursor);
      setKnowledgeComplete(result.nextCursor === null);
      setKnowledgeListError('');
    } catch (error) {
      if (sequence === knowledgeBrowseSequenceRef.current && projectIdRef.current === selectedProjectId && !coordinator.isSessionBlocked())
        setKnowledgeListError(error instanceof Error ? error.message : 'Knowledge一覧を読み込めませんでした。');
    } finally {
      if (sequence === knowledgeBrowseSequenceRef.current && projectIdRef.current === selectedProjectId && !coordinator.isSessionBlocked())
        setKnowledgePageLoading(false);
    }
  }, [projectId, knowledgeNextCursor, knowledgePageLoading, knowledgeQuery, knowledgeTypeFilter, knowledgeStatusFilter]);

  useEffect(() => {
    setKnowledgeSelectionError(null);
    if (sessionBlocked || !projectId || !nodeId || selectedNode) return;
    // A canonical evidence link can point outside the current browse page.
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && !coordinator.isSessionBlocked() && projectIdRef.current === projectId;
    void api
      .persistenceNode(projectId, nodeId, controller.signal)
      .then(({ node }) => {
        if (!isCurrent()) return;
        if (node.projectId !== projectId || node.id !== nodeId) throw new Error('Knowledgeの識別情報が一致しません。');
        setSelectedKnowledgeNode(node);
      })
      .catch((error: unknown) => {
        if (isCurrent())
          setKnowledgeSelectionError({
            projectId,
            nodeId,
            message: error instanceof Error ? error.message : 'Knowledge詳細を読み込めませんでした。',
          });
      });
    return () => controller.abort();
  }, [projectId, nodeId, selectedNode?.id, sessionBlocked]);

  useEffect(() => {
    if (sessionBlocked) return;
    setNodeEvidence(null);
    setNodeEvidenceError('');
    if (!projectId || !selectedNode) return;
    const selectedId = selectedNode.id;
    const controller = new AbortController();
    void api
      .persistenceNodeEvidence(projectId, selectedId, 500, controller.signal)
      .then(result => {
        if (!controller.signal.aborted && !coordinator.isSessionBlocked())
          setNodeEvidence({
            projectId,
            nodeId: selectedId,
            evidence: result.evidence.filter(item =>
              item.mentions.some(({ link }) => link.nodeId === selectedId && link.status !== 'rejected'),
            ),
          });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setNodeEvidenceError(error instanceof Error ? error.message : '根拠を読み込めませんでした。');
      });
    return () => controller.abort();
  }, [projectId, selectedNode?.id, active?.revision.id, active?.evidenceLoadKey, resumeEpoch, nativeReviewEpoch, sessionBlocked]);

  const refreshModules = useCallback(async () => {
    if (coordinator.isSessionBlocked() || projectIdRef.current !== projectId) return;
    const sequence = ++moduleSequenceRef.current;
    if (!projectId) {
      moduleReadRef.current = null;
      setModuleSnapshot(null);
      setModules([]);
      setContributions([]);
      setProposals([]);
      return;
    }
    const document = coordinator.readSession()?.document;
    const documentId = document?.projectId === projectId ? document.id : undefined;
    try {
      const [statuses, catalog, read, remote] = await Promise.all([
        api.modules(projectId),
        api.contributions(projectId),
        api.moduleSnapshot(projectId, documentId),
        api.proposalStatuses(projectId),
      ]);
      if (coordinator.isSessionBlocked() || sequence !== moduleSequenceRef.current) return;
      if (read.snapshot.projectId !== projectId) throw new Error('作品のRevisionが一致しません。');
      const currentJournal = coordinator.journal();
      if (currentJournal) {
        for (const status of remote.proposals) await currentJournal.putProposal(projectId, authorScope, status.proposal, status);
        const localProposals = await currentJournal.getProposals(projectId, authorScope);
        if (coordinator.isSessionBlocked() || sequence !== moduleSequenceRef.current || projectIdRef.current !== projectId) return;
        setProposals(localProposals);
      }
      if (coordinator.isSessionBlocked() || sequence !== moduleSequenceRef.current || projectIdRef.current !== projectId) return;
      moduleReadRef.current = read;
      setModules(statuses);
      setContributions(catalog);
      setModuleSnapshot(read.snapshot);
      setModuleError('');
    } catch (error) {
      if (sequence !== moduleSequenceRef.current) return;
      setModuleError(error instanceof Error ? error.message : 'モジュールを読み込めませんでした。');
    }
  }, [projectId, authorScope]);
  useEffect(() => {
    void refreshModules();
  }, [refreshModules, journal, active?.document.id, active?.revision.id, resumeEpoch, sessionBlocked]);

  const loadOpenEvidence = useCallback(
    async function loadOpenEvidence(
      identity: { projectId: string; documentId: string; revisionId: string; markdown: string },
      requestSequence: number,
    ): Promise<void> {
      evidenceReadControllerRef.current?.abort();
      const controller = new AbortController();
      evidenceReadControllerRef.current = controller;
      setEvidenceLoadPending({ projectId: identity.projectId, documentId: identity.documentId, revisionId: identity.revisionId });
      try {
        const snapshot = await editorAdapter.read(identity, controller.signal);
        if (controller.signal.aborted || requestSequence !== evidenceReadSequenceRef.current || coordinator.isSessionBlocked()) return;
        const latest = coordinator.readSession();
        if (!latest || latest.document.projectId !== identity.projectId || latest.document.id !== identity.documentId) return;
        if (latest.revision.id !== identity.revisionId) {
          const nextSequence = ++evidenceReadSequenceRef.current;
          return loadOpenEvidence(
            {
              projectId: latest.document.projectId,
              documentId: latest.document.id,
              revisionId: latest.revision.id,
              markdown: latest.revision.markdown,
            },
            nextSequence,
          );
        }
        const evidence = initializeDocumentEvidence(identity.markdown, identity.revisionId, snapshot);
        coordinator.attachEvidence(identity, unsettled => (unsettled ? markEvidenceNeedsReview(evidence) : evidence));
        setEvidenceLoadPending(null);
        setEvidenceLoadIssue(null);
      } catch (error) {
        if (controller.signal.aborted || requestSequence !== evidenceReadSequenceRef.current || coordinator.isSessionBlocked()) return;
        const latest = coordinator.readSession();
        if (!latest || latest.document.projectId !== identity.projectId || latest.document.id !== identity.documentId) return;
        if (latest.revision.id !== identity.revisionId) {
          const nextSequence = ++evidenceReadSequenceRef.current;
          return loadOpenEvidence(
            {
              projectId: latest.document.projectId,
              documentId: latest.document.id,
              revisionId: latest.revision.id,
              markdown: latest.revision.markdown,
            },
            nextSequence,
          );
        }
        setEvidenceLoadPending(null);
        setEvidenceLoadIssue({
          projectId: identity.projectId,
          documentId: identity.documentId,
          revisionId: identity.revisionId,
          message: error instanceof Error ? error.message : '根拠を読み込めませんでした。',
          retrying: false,
        });
      } finally {
        if (evidenceReadControllerRef.current === controller) evidenceReadControllerRef.current = null;
      }
    },
    [coordinator],
  );

  const refreshAfterNativeApply = useCallback(
    (changeSet: ChangeSet) => {
      const appliedProjectId = projectId;
      if (projectIdRef.current !== appliedProjectId) return;
      setNativeReviewEpoch(current => current + 1);
      if (changeSet.operations.some(({ type }) => type === 'document.update' || type === 'document.create' || type === 'document.delete')) {
        setNativeOutlineEpoch(current => current + 1);
      }
      refreshKnowledgeBrowse();
      void refreshModules();
      const captured = coordinator.readSession();
      if (captured?.document.projectId === appliedProjectId) {
        const evidenceRequestSequence = ++evidenceReadSequenceRef.current;
        void loadOpenEvidence(
          {
            projectId: appliedProjectId,
            documentId: captured.document.id,
            revisionId: captured.revision.id,
            markdown: captured.revision.markdown,
          },
          evidenceRequestSequence,
        );
      }
      void api
        .persistenceProject(appliedProjectId)
        .then(({ project: projectResult }) => {
          if (projectIdRef.current !== appliedProjectId) return;
          setProjects(current => current.map(item => (item.id === appliedProjectId ? projectResult : item)));
        })
        .catch((error: unknown) => {
          if (projectIdRef.current === appliedProjectId)
            setNotice(
              error instanceof Error
                ? `適用後の作品状態を再読み込みできませんでした。${error.message}`
                : '適用後の作品状態を再読み込みできませんでした。',
            );
        });
    },
    [loadOpenEvidence, projectId, refreshModules, refreshKnowledgeBrowse],
  );

  // The view side of the coordinator's events. `document-opened` is raised synchronously in the step that applied
  // the document, so the route, the notice and the reading position follow the session before anything else runs.
  const onCoordinatorEvent = useEffectEvent((event: AuthoringEvent) => {
    switch (event.type) {
      case 'revalidation-requested':
        setResumeEpoch(value => value + 1);
        return;
      case 'save-failure-reported':
        setSaveFailureDetail({ identity: event.identity, message: event.message });
        return;
      case 'document-read-started':
        revisionPageSequenceRef.current += 1;
        setShowRevisions(false);
        setRevisions([]);
        setRevisionCursor(null);
        setRevisionPageLoading(false);
        setRevisionPageError('');
        setPageError('');
        return;
      case 'document-opened': {
        const { projectId: openedProjectId, documentId: openedDocumentId, revision } = event;
        if (!event.sameDocument) textSelectionRef.current = null;
        setNotice('');
        evidenceReadSequenceRef.current++;
        evidenceReadControllerRef.current?.abort();
        evidenceReadControllerRef.current = null;
        setEvidenceLoadIssue(null);
        const evidenceIdentity = { projectId: openedProjectId, documentId: openedDocumentId, revisionId: revision.id };
        setEvidenceLoadPending(evidenceIdentity);
        const confirmed = { projectId: openedProjectId, documentId: openedDocumentId };
        persistSelectionSafely(authorScope, confirmed);
        updateRouteSelection(confirmed, event.replaceRoute);
        setDocumentId(openedDocumentId);
        const intent = event.intent ?? coordinator.currentSelectionIntent();
        const requested = continueRequestRef.current;
        const position =
          requested?.projectId === openedProjectId && requested.documentId === openedDocumentId && requested.intent === intent
            ? requested.position
            : undefined;
        if (event.intent !== undefined) setReading(position?.kind === 'reading');
        setEvidenceJump(undefined);
        if (event.sameDocument) {
          // A same-document refresh does not rerun the document selection effect.
          void loadOpenEvidence({ ...evidenceIdentity, markdown: revision.markdown }, evidenceReadSequenceRef.current);
        }
        if (event.recovery === 'stale-draft')
          setNotice('ブラウザーに保存された下書きのbase Revisionが変わっています。比較してから、どちらを使うか選んでください。');
        if (event.recovery === 'pending-save') setNotice('応答が失われた可能性のある保存操作を照合しています。');
        if (!position) {
          const resumePosition = loadWritingResume(authorScope, openedProjectId);
          if (resumePosition?.sceneId === openedDocumentId)
            requestAnimationFrame(() => {
              const open = coordinator.readSession();
              if (
                intent === coordinator.currentSelectionIntent() &&
                open?.document.projectId === openedProjectId &&
                open.document.id === openedDocumentId
              )
                editorRef.current?.restorePosition(resumePosition);
            });
        }
        setReadingPage(position?.kind === 'reading' ? position.pageIndex : loadReadingPage(authorScope, openedProjectId, openedDocumentId));
        return;
      }
    }
  });
  useEffect(() => coordinator.onEvent(event => onCoordinatorEvent(event)), [coordinator]);

  const reportOpenResult = useCallback((result: Awaited<ReturnType<WorkspaceAuthoringCoordinator['openDocument']>>) => {
    if (result.kind === 'failed') setPageError(result.error instanceof Error ? result.error.message : '文書を開けませんでした。');
    else if (result.kind === 'dropped' && result.blocked) {
      const message = navigationBlockMessage(result.blocked);
      if (message) setPageError(message);
    }
  }, []);

  /** Reads the open document again, or opens the effect's target. Not a selection: nothing is protected or granted. */
  const reopenDocument = useCallback(
    async (nextDocumentId: string): Promise<boolean> => {
      const currentProject = projects.find(item => item.id === projectId);
      if (!currentProject || !nextDocumentId || coordinator.hasPendingSelection()) return false;
      const result = await coordinator.openDocument(
        { projectId: currentProject.id, documentId: nextDocumentId },
        { isProjectCurrent: () => projectIdRef.current === currentProject.id },
      );
      reportOpenResult(result);
      return result.kind === 'opened';
    },
    [coordinator, projectId, projects, reportOpenResult],
  );

  const retryDraftProtection = useCallback((): void => {
    const current = coordinator.readSession();
    if (!current) return;
    coordinator.retryProtection({ projectId: current.document.projectId, documentId: current.document.id });
  }, [coordinator]);

  const revalidateActiveDocument = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      const captured = coordinator.readSession();
      const currentProject = projects.find(item => item.id === projectId);
      if (
        coordinator.isSessionBlocked() ||
        coordinator.hasPendingSelection() ||
        !captured ||
        !currentProject ||
        captured.document.id !== documentId ||
        captured.document.projectId !== projectId
      )
        return;
      const session = coordinator.capture();
      const intent = coordinator.currentSelectionIntent();
      const isCurrent = () => !signal.aborted && session.isCurrent() && coordinator.isSelectionCurrent(intent);
      try {
        const read = await api.persistenceDocument(projectId, captured.document.id, signal);
        if (coordinator.isSessionBlocked() || !isCurrent() || !read.revision) return;
        const latest = coordinator.readSession();
        if (!latest || latest.document.id !== captured.document.id) return;
        if (latest.revision.id === read.revision.id) {
          if (latest.document.version !== read.document.version) coordinator.refreshDocument(read.document);
          return;
        }
        // The head moved. Whether that is a conflict with unsent text, our own save's receipt, or a plain
        // refresh is the machine's decision; this only reports the observation and acts on the answer.
        coordinator.observeRemoteHead({ projectId: latest.document.projectId, documentId: latest.document.id }, read.revision.id);
        const answer = readSaveProjection();
        if (answer.conflictRevisionId === read.revision.id) {
          coordinator.holdRemoteHead(read.revision, read.document);
          return;
        }
        if (answer.settled) await reopenDocument(captured.document.id);
      } catch (error) {
        if (isCurrent()) setPageError(error instanceof Error ? error.message : '開いている文書を再確認できませんでした。');
      }
    },
    [coordinator, documentId, projectId, projects, readSaveProjection, reopenDocument],
  );

  useEffect(() => {
    if (sessionBlocked || !journal || !projectId || !documentId || explicitRouteDocumentUnavailable) return;
    const controller = new AbortController();
    const current = coordinator.readSession();
    if (current?.document.id === documentId && current.document.projectId === projectId) {
      void revalidateActiveDocument(controller.signal);
    } else {
      void reopenDocument(documentId);
    }
    return () => controller.abort();
  }, [
    coordinator,
    documentId,
    explicitRouteDocumentUnavailable,
    journal,
    reopenDocument,
    projectId,
    revalidateActiveDocument,
    resumeEpoch,
    sessionBlocked,
  ]);

  useEffect(() => {
    if (!active || sessionBlocked) {
      evidenceReadSequenceRef.current++;
      evidenceReadControllerRef.current?.abort();
      evidenceReadControllerRef.current = null;
      setEvidenceLoadPending(null);
      return;
    }
    const requestSequence = ++evidenceReadSequenceRef.current;
    void loadOpenEvidence(
      {
        projectId: active.document.projectId,
        documentId: active.document.id,
        revisionId: active.revision.id,
        markdown: active.revision.markdown,
      },
      requestSequence,
    );
    return () => {
      if (evidenceReadSequenceRef.current === requestSequence) {
        evidenceReadSequenceRef.current++;
        evidenceReadControllerRef.current?.abort();
        evidenceReadControllerRef.current = null;
      }
    };
  }, [active?.document.projectId, active?.document.id, authorScope, loadOpenEvidence, sessionBlocked]);

  useEffect(
    () => () => {
      evidenceReadSequenceRef.current++;
      evidenceReadControllerRef.current?.abort();
      evidenceReadControllerRef.current = null;
    },
    [],
  );

  // A manual save is a request to the machine. Whether it is accepted (protected generation, no conflict,
  // not already saving, authenticated) is the machine's guard; the answer is read from its projection.
  const saveDocument = useCallback(
    (request: 'save' | 'retry'): void => {
      const current = coordinator.readSession();
      if (!current) return;
      const identity = { projectId: current.document.projectId, documentId: current.document.id };
      if (request === 'retry') coordinator.retrySave(identity);
      else coordinator.saveManually(identity);
    },
    [coordinator],
  );

  async function createProject(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const title = projectTitle.trim();
    if (!title || creationInFlightRef.current) return;
    creationInFlightRef.current = true;
    let creationStarted = false;
    try {
      if (!(await protectTransition())) return;
      creationStarted = true;
    } finally {
      if (!creationStarted) creationInFlightRef.current = false;
    }
    const previousIntent = projectCreationIntentRef.current;
    const intent = previousIntent?.title === title ? previousIntent : { id: crypto.randomUUID() as ProjectId, title };
    projectCreationIntentRef.current = intent;
    setLoading(true);
    setPageError('');
    try {
      let result: Awaited<ReturnType<typeof api.createPersistenceProject>>;
      try {
        result = await api.createPersistenceProject({ id: intent.id, title: intent.title });
      } catch (createError) {
        // A timed-out response may have committed the project. Read the exact
        // client id before allowing another submission to allocate a project.
        try {
          const existing = await api.persistenceProject(intent.id);
          if (existing.project.title !== intent.title) {
            throw new Error('同じ作品IDに別の作品が存在するため、作成を完了できませんでした。作品名を確認してください。');
          }
          result = existing;
        } catch (readError) {
          throw readError instanceof Error && !(readError instanceof ApiError && readError.status === 404) ? readError : createError;
        }
      }
      if (result.project.id !== intent.id || result.project.title !== intent.title) {
        throw new Error('作成応答が要求した作品と一致しませんでした。作品名を確認してください。');
      }
      setProjects(current =>
        current.some(item => item.id === result.project.id)
          ? current.map(item => (item.id === result.project.id ? result.project : item))
          : [result.project, ...current],
      );
      if (!(await protectTransition())) return;
      commitSelection({ projectId: result.project.id, documentId: '' }, false);
      setProjectId(result.project.id);
      setDocumentId('');
      setProjectTitle('');
      projectCreationIntentRef.current = null;
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '作品を作成できませんでした。');
    } finally {
      creationInFlightRef.current = false;
      setLoading(false);
    }
  }

  function saveWorkBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  async function exportOpenWork(): Promise<void> {
    if (!project || workTransferBusy || openWorkExportAbort.current) return;
    const id = project.id;
    const controller = new AbortController();
    openWorkExportAbort.current = controller;
    setWorkTransferBusy(true);
    setWorkTransferStatus('');
    setPageError('');
    try {
      const blob = await api.downloadOpenWorkExport(id, controller.signal);
      controller.signal.throwIfAborted();
      saveWorkBlob(blob, `codexia-work-${id}.zip`);
      setWorkTransferStatus('ZIP の受信完了');
    } catch (error) {
      if (controller.signal.aborted) {
        setWorkTransferStatus('ZIP の受信を中止しました。');
      } else {
        switch (error instanceof ApiError ? error.status : null) {
          case 401:
          case 403:
            setPageError('認証を確認できませんでした。再認証後に離脱用 ZIP の取得をお試しください。');
            break;
          case 404:
            setPageError('この作品の離脱用 ZIP を取得できません。');
            break;
          case 413:
            setPageError('上限を超えたため、離脱用 ZIP を作成できませんでした。');
            break;
          default:
            setPageError('離脱用 ZIP の受信を完了できませんでした。もう一度お試しください。');
        }
      }
    } finally {
      openWorkExportAbort.current = null;
      setWorkTransferBusy(false);
    }
  }

  async function exportCurrentWork(): Promise<void> {
    if (!project || workTransferBusy) return;
    const current = coordinator.readSession();
    const exportView = readSaveProjection();
    if (
      current?.document.projectId === project.id &&
      (exportView.dirty || exportView.save === 'saving' || exportView.conflictRevisionId !== undefined)
    ) {
      setPageError('現在の原稿にPostgreSQL未保存の変更があります。保存または競合解決後にエクスポートしてください。');
      return;
    }
    setWorkTransferBusy(true);
    setWorkTransferStatus('');
    setPageError('');
    try {
      const archive = await api.exportWorkArchive(project.id);
      const blob = new Blob([`${JSON.stringify(archive)}\n`], { type: 'application/json;charset=utf-8' });
      saveWorkBlob(blob, `codexia-${project.title.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 64) || 'work'}.json`);
      setWorkTransferStatus(
        '作品のJSONスナップショットを生成しました。過去のRevisionとブラウザーDraftは含まれません。' +
          (archive.omittedRecords.length ? ` セキュリティ保護のため除外された項目が ${archive.omittedRecords.length} 項目あります。` : '') +
          (archive.evidence.unresolved.anchors.length
            ? ` 未解決の旧Evidenceが ${archive.evidence.unresolved.anchors.length} 件含まれています。`
            : ''),
      );
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '作品をエクスポートできませんでした。');
    } finally {
      setWorkTransferBusy(false);
    }
  }

  async function importPortableWork(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || workTransferBusy || !(await protectTransition())) return;
    const importSelection = { ...(coordinator.selection() ?? { projectId, documentId }) };
    const importEditor = coordinator.readSession();
    const importEditorIdentity = importEditor
      ? {
          projectId: importEditor.document.projectId,
          documentId: importEditor.document.id,
          generation: importEditor.generation,
          markdown: importEditor.markdown,
        }
      : null;
    if (file.size > 12 * 1024 * 1024) {
      setPageError('JSONファイルが12 MiBの受信上限を超えています。');
      return;
    }
    setWorkTransferBusy(true);
    setWorkTransferStatus('');
    setPageError('');
    try {
      const raw: unknown = JSON.parse(await file.text());
      const imported = await api.importWorkArchive(raw);
      setProjects(current => (current.some(item => item.id === imported.project.id) ? current : [imported.project, ...current]));
      // Import commits before its response arrives. Protect input written while
      // the request was pending before changing the selected work. If protection
      // fails, keep the source editor in place and leave the imported work in the
      // project list so it can be opened without submitting the archive again.
      if (!(await protectTransition())) {
        setWorkTransferStatus('作品JSONは取り込み済みです。元の原稿を保持しました。取り込み済みの作品は一覧から開けます。');
        return;
      }
      const latestSelection = coordinator.selection() ?? { projectId, documentId };
      const latestEditor = coordinator.readSession();
      const sameSelection =
        latestSelection.projectId === importSelection.projectId && latestSelection.documentId === importSelection.documentId;
      const sameEditor =
        importEditorIdentity === null
          ? latestEditor === null
          : latestEditor?.document.projectId === importEditorIdentity.projectId &&
            latestEditor.document.id === importEditorIdentity.documentId;
      if (!sameSelection || !sameEditor) {
        setWorkTransferStatus('作品JSONは取り込み済みです。現在の選択を保持しました。取り込み済みの作品は一覧から開けます。');
        return;
      }
      const protectedInterveningInput = Boolean(
        importEditorIdentity &&
          latestEditor &&
          (latestEditor.generation !== importEditorIdentity.generation || latestEditor.markdown !== importEditorIdentity.markdown),
      );
      closeActiveDocument();
      commitSelection({ projectId: imported.project.id, documentId: '' }, false);
      setDocumentId('');
      setProjectId(imported.project.id);
      setWorkTransferStatus(
        (imported.replayed ? 'このJSONは既に取り込み済みです。' : '新しい作品としてJSONを取り込みました。') +
          (protectedInterveningInput ? ' 待機中の原稿は回復下書きに保護しました。' : '') +
          (imported.unresolvedAnchors
            ? ` 旧RevisionのEvidence ${imported.unresolvedAnchors} 件は記録を保持し、現在の文書には自動リンクしていません。`
            : '') +
          (imported.omittedRecords ? ` 元データで機密設定など ${imported.omittedRecords} 項目は除外済みです。` : ''),
      );
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '作品JSONを取り込めませんでした。');
    } finally {
      setWorkTransferBusy(false);
    }
  }

  async function createDocument(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!project) return;
    const title = documentTitle.trim();
    if (!title || creationInFlightRef.current) return;
    creationInFlightRef.current = true;
    let creationStarted = false;
    try {
      if (!(await protectTransition())) return;
      if (!canCreateDocument) {
        setPageError('完全な目次を取得できていないか、文書数が現在の作品構成上限に達しています。');
        return;
      }
      creationStarted = true;
    } finally {
      if (!creationStarted) creationInFlightRef.current = false;
    }
    const parentId = (newDocumentParent || null) as DocumentId | null;
    const previousIntent = documentCreationIntentRef.current;
    const intent =
      previousIntent &&
      previousIntent.projectId === project.id &&
      previousIntent.parentId === parentId &&
      previousIntent.kind === documentKind &&
      previousIntent.title === title
        ? previousIntent
        : {
            projectId: project.id,
            documentId: crypto.randomUUID() as DocumentId,
            parentId,
            kind: documentKind,
            title,
            // Older same-epoch backends use this advisory key. Modern PostgreSQL
            // assigns the actual key inside the project transaction. Replays
            // retain both values from this original intent.
            orderKey: nextOrderKey(documents.filter(document => document.parentId === parentId).map(document => document.orderKey)),
            appendToEnd: true as const,
            markdown: '',
            idempotencyKey: crypto.randomUUID(),
          };
    documentCreationIntentRef.current = intent;
    setLoading(true);
    setPageError('');
    try {
      let result: Awaited<ReturnType<typeof api.createPersistenceDocument>>;
      try {
        result = await api.createPersistenceDocument(project.id, intent);
      } catch (createError) {
        // Recover a committed document after an ambiguous timeout or a
        // canonical duplicate response, using the exact document id.
        try {
          const existing = await api.persistenceDocument(project.id, intent.documentId);
          if (existing.document.title !== intent.title) {
            // A confirmed ID collision cannot be retried with the same intent.
            // Keep the intent for unknown outcomes such as timeouts and 404s.
            if (documentCreationIntentRef.current === intent) documentCreationIntentRef.current = null;
            throw new Error('同じ文書IDに別の文書が存在するため、作成を完了できませんでした。文書名を確認してください。');
          }
          if (!existing.revision) throw new Error('作成済み文書のRevisionを確認できませんでした。');
          result = { document: existing.document, revision: existing.revision, replayed: true };
        } catch (readError) {
          throw readError instanceof Error && !(readError instanceof ApiError && readError.status === 404) ? readError : createError;
        }
      }
      if (
        result.document.id !== intent.documentId ||
        result.document.projectId !== intent.projectId ||
        result.document.title !== intent.title
      ) {
        throw new Error('作成応答が要求した文書と一致しませんでした。文書名を確認してください。');
      }
      // Refresh the canonical outline instead of assuming local order.
      if (projectIdRef.current !== project.id) return;
      setDocumentTitle('');
      let documentResult: Awaited<ReturnType<typeof api.persistenceDocuments>>;
      try {
        documentResult = await api.persistenceDocuments(project.id);
      } catch (error) {
        if (projectIdRef.current === project.id) {
          setOutlineReadyProject('');
          setOutlineError(`文書は作成済みですが、目次を再取得できませんでした。${error instanceof Error ? error.message : ''}`);
        }
        return;
      }
      if (projectIdRef.current !== project.id || !(await protectTransition()) || projectIdRef.current !== project.id) return;
      setDocuments(documentResult.documents);
      setOutlineReadyProject(project.id);
      setOutlineError('');
      if (!documentResult.documents.some(item => item.id === result.document.id)) {
        setPageError('文書は作成済みですが、現在の目次取得範囲に含まれていません。');
        return;
      }
      commitSelection({ projectId: project.id, documentId: result.document.id }, false);
      setDocumentId(result.document.id);
      documentCreationIntentRef.current = null;
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '文書を作成できませんでした。');
    } finally {
      creationInFlightRef.current = false;
      setLoading(false);
    }
  }

  // A transition request. The coordinator observes the editor and the machine decides, for exactly this document,
  // generation and selection intent, whether the transition is allowed. This only shows why it was refused.
  const protectTransition = useCallback(
    async (isCurrent?: () => boolean, intent?: number): Promise<boolean> => {
      const result = await coordinator.protectTransition({ intent, isCurrent });
      if (!result.allowed && result.reason) {
        const message = navigationBlockMessage(result.reason);
        if (message) setPageError(message);
      }
      return result.allowed;
    },
    [coordinator],
  );

  const beginSelection = useCallback(() => {
    const intent = coordinator.beginSelection();
    continueRequestRef.current = undefined;
    setPendingContinue(undefined);
    return intent;
  }, [coordinator]);

  const selectDocument = useCallback(
    async (nextId: string, position?: ContinuePosition, replaceRoute = false): Promise<boolean> => {
      // The latest explicit selection owns the guard and the target read.
      const intent = beginSelection();
      const alreadyOpen =
        nextId === documentId && coordinator.selection()?.documentId === nextId && coordinator.readSession()?.document.id === nextId;
      const result = await coordinator.selectDocument({
        intent,
        projectId,
        documentId: nextId,
        alreadyOpen,
        force: Boolean(position),
        replaceRoute,
        isProjectCurrent: () => projectId === projectIdRef.current,
        onProtected: protectedIntent => {
          if (!position) return;
          continueRequestRef.current = { projectId, documentId: nextId, intent: protectedIntent, position };
          if (!alreadyOpen) setPendingContinue(protectedIntent);
        },
        onSettled: settledIntent => setPendingContinue(current => (current === settledIntent ? undefined : current)),
      });
      if (result.blocked) {
        const message = navigationBlockMessage(result.blocked);
        if (message) setPageError(message);
      }
      if (result.error !== undefined) setPageError(result.error instanceof Error ? result.error.message : '文書を開けませんでした。');
      if (!result.opened && continueRequestRef.current?.intent === intent) continueRequestRef.current = undefined;
      if (result.opened && position && result.current) setRequestedPanel({ id: 'editor', sequence: ++panelRequestSequenceRef.current });
      return result.opened && result.current;
    },
    [beginSelection, coordinator, documentId, projectId],
  );

  const requestedContinue = continueRequestRef.current;
  const activeContinue =
    requestedContinue?.projectId === active?.document.projectId &&
    requestedContinue?.documentId === active?.document.id &&
    coordinator.isSelectionCurrent(requestedContinue?.intent ?? -1)
      ? requestedContinue
      : undefined;
  useEffect(() => {
    if (!activeContinue || continueRequestRef.current !== activeContinue || coordinator.isSessionBlocked()) return;
    if (activeContinue.position.kind === 'reading') {
      continueRequestRef.current = undefined;
      setReadingPage(activeContinue.position.pageIndex);
      setReading(true);
    } else {
      setReading(false);
    }
  }, [activeContinue, coordinator]);
  const consumeWritingContinue = useCallback(
    (position: ManuscriptPosition) => {
      const request = continueRequestRef.current;
      const current = coordinator.readSession();
      if (
        !request ||
        request.position !== position ||
        !coordinator.isSelectionCurrent(request.intent) ||
        current?.document.id !== request.documentId ||
        current.document.projectId !== request.projectId ||
        coordinator.isSessionBlocked()
      )
        return false;
      continueRequestRef.current = undefined;
      return true;
    },
    [coordinator],
  );

  const beforeLegacyImport = useCallback(async (): Promise<void> => {
    legacyImportTargetRef.current = null;
    if (!coordinator.journal()) throw new Error(journalError || '回復Journalが利用できません。');
    if (!(await protectTransition())) throw new Error('現在の原稿を回復Journalへ保護できませんでした。');
    const current = coordinator.readSession();
    if (!current || !projectId || current.document.projectId !== projectId) throw new Error('先に移行先のPostgreSQL文書を開いてください。');
    if (!readSaveProjection().settled) {
      throw new Error('現在の原稿に未保存または競合中の変更があります。PostgreSQLへ保存してから旧Draftを取り込んでください。');
    }
    const editorMarkdown = editorRef.current?.readForNavigation();
    if (editorMarkdown !== undefined && editorMarkdown !== current.markdown) {
      throw new Error('現在の入力が画面状態へ反映されていません。原稿を保護してから再試行してください。');
    }
    legacyImportTargetRef.current = {
      authorScope,
      projectId,
      documentId: current.document.id,
      revisionId: current.revision.id,
      generation: current.generation,
      markdown: current.markdown,
    };
  }, [authorScope, journalError, projectId, protectTransition, readSaveProjection]);

  const importLegacyDraft = useCallback(
    async (markdown: string): Promise<void> => {
      const target = legacyImportTargetRef.current;
      legacyImportTargetRef.current = null;
      const current = coordinator.readSession();
      if (
        !target ||
        target.authorScope !== authorScope ||
        target.projectId !== projectId ||
        target.documentId !== documentId ||
        !current ||
        current.document.projectId !== target.projectId ||
        current.document.id !== target.documentId ||
        current.revision.id !== target.revisionId ||
        current.generation !== target.generation ||
        current.markdown !== target.markdown
      ) {
        throw new Error('プレビュー後に移行先の文書またはRevisionが変わりました。元Draftは保持しています。');
      }
      const editorMarkdown = editorRef.current?.readForNavigation();
      if (editorMarkdown !== undefined && editorMarkdown !== target.markdown) {
        throw new Error('プレビュー後に原稿が変更されました。元Draftは保持しています。');
      }
      if (markdown === current.markdown) return;

      // The machine decides whether the document is settled enough to be replaced, and holds saving off meanwhile.
      const identity = { projectId: current.document.projectId, documentId: current.document.id };
      if (!coordinator.requestExclusive('legacy-import', identity)) {
        throw new Error('プレビュー後に移行先の文書またはRevisionが変わりました。元Draftは保持しています。');
      }
      try {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const latest = coordinator.readSession();
        const editorText = editorRef.current?.readForNavigation();
        if (
          !latest ||
          latest.document.projectId !== target.projectId ||
          latest.document.id !== target.documentId ||
          latest.revision.id !== target.revisionId ||
          latest.generation !== target.generation ||
          latest.markdown !== target.markdown ||
          (editorText !== undefined && editorText !== target.markdown)
        ) {
          throw new Error('取り込み中に原稿が変更されました。元Draftは保持しています。');
        }
        const dirty = markdown !== latest.baseMarkdown;
        const generation = coordinator.replaceText(markdown, { dirty, protection: dirty ? 'pending' : 'protected' });
        if (generation === null) throw new Error('取り込み中に原稿が変更されました。元Draftは保持しています。');
        const protection = dirty ? await coordinator.protectionOutcome(identity) : { protected: true as const };
        if (!protection.protected) {
          // The imported text could not be protected. Put the previous text back; the source Draft is kept.
          coordinator.revertText(target.markdown, generation);
          throw new Error(
            protection.error === 'other-tab'
              ? '別タブに新しい回復Draftがあります。元Draftは保持しています。'
              : `${protection.error ? saveErrorMessage(protection.error) : '旧Draftを回復Journalへ保護できませんでした。'}元Draftは保持しています。`,
          );
        }
        setNotice(
          dirty ? '旧DraftをIndexedDB回復Journalへ取り込みました。PostgreSQLへ保存します。' : '旧DraftとPostgreSQLの原稿は同じ内容でした。',
        );
      } finally {
        coordinator.releaseExclusive('legacy-import');
      }
    },
    [authorScope, coordinator, documentId, projectId],
  );

  useEffect(() => {
    const onPopState = () => {
      const route = parseApplicationLocation(window.location.href);
      const target =
        route?.mode === mode && route.resource?.projectId
          ? { projectId: route.resource.projectId, documentId: route.resource.sceneId ?? '' }
          : null;
      const nextProjectId = target?.projectId ?? '';
      const nextDocumentId = target?.documentId ?? '';
      if (nextProjectId === projectId && nextDocumentId && nextDocumentId !== documentId) {
        // History navigation must retain the active editor until the target read
        // succeeds, just like an outline selection. Do not push a history entry.
        const pending = selectDocument(nextDocumentId, undefined, true);
        const intent = coordinator.currentSelectionIntent();
        void pending.then(opened => {
          if (intent !== coordinator.currentSelectionIntent()) return;
          if (opened) setExplicitRouteDocumentId(nextDocumentId);
          else updateRouteSelection(coordinator.selection(), true);
        });
        return;
      }
      const intent = beginSelection();
      if (nextProjectId === projectId && nextDocumentId === documentId) return;
      void (async () => {
        const allowed = await protectTransition(() => intent === coordinator.currentSelectionIntent(), intent);
        if (intent !== coordinator.currentSelectionIntent()) return;
        if (!allowed) {
          updateRouteSelection(projectId ? { projectId, documentId } : null, true);
          return;
        }
        coordinator.confirmSelection(target);
        setExplicitRouteDocumentId(nextDocumentId);
        if (target) persistSelectionSafely(authorScope, target);
        closeActiveDocument();
        setReading(false);
        setProjectId(nextProjectId);
        setDocumentId(nextDocumentId);
      })();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [
    authorScope,
    beginSelection,
    closeActiveDocument,
    coordinator,
    documentId,
    mode,
    projectId,
    protectTransition,
    selectDocument,
    updateRouteSelection,
  ]);

  async function editStructure(
    update: { title?: string; parentId?: string | null; orderKey?: string },
    remove = false,
    requestedDocumentId?: string,
  ): Promise<void> {
    const selectedDocument = coordinator.readSession()?.document;
    const targetDocumentId = requestedDocumentId ?? selectedDocument?.id;
    const target =
      selectedDocument && selectedDocument.id === targetDocumentId && selectedDocument.projectId === projectId
        ? selectedDocument
        : documents.find(document => document.id === targetDocumentId && document.projectId === projectId);
    if (!target || projectIdRef.current !== projectId || structureMutationRef.current) return;
    structureMutationRef.current = true;
    try {
      if (!(await protectTransition()) || projectIdRef.current !== projectId) return;
      const targetProjectId = target.projectId;
      const requestEditor = coordinator.readSession();
      const requestGeneration =
        requestEditor?.document.projectId === targetProjectId && requestEditor.document.id === target.id ? requestEditor.generation : -1;
      let committed = false;
      setOutlineError('');
      try {
        if (remove) await api.deletePersistenceDocument(targetProjectId, target.id, target.version);
        else await api.updatePersistenceDocument(targetProjectId, target.id, { ...update, expectedVersion: target.version });
        committed = true;
        if (projectIdRef.current !== targetProjectId) return;
        const result = await api.persistenceDocuments(targetProjectId);
        if (projectIdRef.current !== targetProjectId) return;
        setDocuments(result.documents);
        setOutlineReadyProject(targetProjectId);
        setOutlineError('');
        if (remove) {
          const targetStillSelected = (): boolean => {
            const selection = coordinator.selection();
            const activeDocument = coordinator.readSession()?.document;
            return (
              projectIdRef.current === targetProjectId &&
              selection?.projectId === targetProjectId &&
              selection.documentId === target.id &&
              activeDocument?.projectId === targetProjectId &&
              activeDocument.id === target.id
            );
          };
          let mayTransition = targetStillSelected();
          const latest = coordinator.readSession();
          if (mayTransition && latest && latest.generation !== requestGeneration) {
            if (!(await protectTransition())) {
              setOutlineError('文書は削除済みですが、現在の入力を回復Journalへ保護できないため別の文書へ移動していません。');
              mayTransition = false;
            } else if (projectIdRef.current !== targetProjectId) return;
            else mayTransition = targetStillSelected();
          }
          if (mayTransition) {
            closeActiveDocument();
            const nextDocumentId = result.documents[0]?.id ?? '';
            commitSelection({ projectId: targetProjectId, documentId: nextDocumentId }, true);
            setDocumentId(nextDocumentId);
          }
        } else {
          const document = result.documents.find(item => item.id === target.id);
          const latest = coordinator.readSession();
          if (document && latest?.document.id === target.id) coordinator.refreshDocument(document);
        }
        await refreshModules();
      } catch (error) {
        if (projectIdRef.current !== targetProjectId) return;
        const message = error instanceof Error ? error.message : '構成を更新できませんでした。';
        if (committed) {
          setOutlineReadyProject('');
          setOutlineError(
            (remove ? '文書は削除済みですが、目次を再取得できませんでした。' : '構成は変更済みですが、目次を再取得できませんでした。') +
              message,
          );
        } else setPageError(message);
      }
    } finally {
      structureMutationRef.current = false;
    }
  }

  async function refreshEvidence(value = coordinator.readSession()): Promise<void> {
    const currentProject = projects.find(item => item.id === projectId);
    if (!currentProject || !value) return;
    const requestSequence = ++evidenceReadSequenceRef.current;
    evidenceReadControllerRef.current?.abort();
    const controller = new AbortController();
    evidenceReadControllerRef.current = controller;
    setEvidenceLoadPending({ projectId: currentProject.id, documentId: value.document.id, revisionId: value.revision.id });
    try {
      const snapshot = await editorAdapter.read(
        {
          projectId: currentProject.id,
          documentId: value.document.id,
          revisionId: value.revision.id,
          markdown: value.revision.markdown,
        },
        controller.signal,
      );
      const latest = coordinator.readSession();
      if (
        controller.signal.aborted ||
        requestSequence !== evidenceReadSequenceRef.current ||
        coordinator.isSessionBlocked() ||
        latest?.document.projectId !== currentProject.id ||
        latest.document.id !== value.document.id
      )
        return;
      if (latest.revision.id !== value.revision.id) {
        const nextSequence = ++evidenceReadSequenceRef.current;
        void loadOpenEvidence(
          {
            projectId: latest.document.projectId,
            documentId: latest.document.id,
            revisionId: latest.revision.id,
            markdown: latest.revision.markdown,
          },
          nextSequence,
        );
        return;
      }
      const evidence = initializeDocumentEvidence(value.revision.markdown, value.revision.id, snapshot);
      coordinator.attachEvidence(
        { projectId: currentProject.id, documentId: value.document.id, revisionId: value.revision.id },
        unsettled => (unsettled ? markEvidenceNeedsReview(evidence) : evidence),
      );
      setEvidenceLoadPending(null);
      setEvidenceLoadIssue(null);
    } catch (error) {
      if (controller.signal.aborted || requestSequence !== evidenceReadSequenceRef.current || coordinator.isSessionBlocked()) return;
      const latest = coordinator.readSession();
      if (
        latest?.document.projectId === currentProject.id &&
        latest.document.id === value.document.id &&
        latest.revision.id !== value.revision.id
      ) {
        const nextSequence = ++evidenceReadSequenceRef.current;
        void loadOpenEvidence(
          {
            projectId: latest.document.projectId,
            documentId: latest.document.id,
            revisionId: latest.revision.id,
            markdown: latest.revision.markdown,
          },
          nextSequence,
        );
        return;
      }
      setEvidenceLoadPending(null);
      setEvidenceLoadIssue({
        projectId: currentProject.id,
        documentId: value.document.id,
        revisionId: value.revision.id,
        message: error instanceof Error ? error.message : '根拠を読み込めませんでした。',
        retrying: false,
      });
    } finally {
      if (evidenceReadControllerRef.current === controller) evidenceReadControllerRef.current = null;
    }
  }

  async function retryEvidence(): Promise<void> {
    const issue = evidenceLoadIssue;
    const value = coordinator.readSession();
    if (
      !issue ||
      !value ||
      issue.retrying ||
      coordinator.isSessionBlocked() ||
      value.document.projectId !== issue.projectId ||
      value.document.id !== issue.documentId
    )
      return;
    const requestedRevisionId = value.revision.id;
    setEvidenceLoadIssue({ ...issue, revisionId: requestedRevisionId, retrying: true });
    const requestSequence = ++evidenceReadSequenceRef.current;
    void loadOpenEvidence(
      {
        projectId: value.document.projectId,
        documentId: value.document.id,
        revisionId: requestedRevisionId,
        markdown: value.revision.markdown,
      },
      requestSequence,
    );
  }

  async function createAnchor(): Promise<void> {
    const current = coordinator.readSession();
    const editorSelection = editorRef.current?.getSelection();
    const rememberedSelection = textSelectionRef.current;
    const selection =
      editorSelection ??
      (rememberedSelection && current?.markdown.slice(rememberedSelection.from, rememberedSelection.to) === rememberedSelection.text
        ? rememberedSelection
        : null);
    if (!project || !current || !selection) {
      setNotice('Text Anchorにする本文範囲を選択してください。');
      return;
    }
    const anchorView = readSaveProjection();
    if (anchorView.dirty || anchorView.conflictRevisionId !== undefined || anchorView.save !== 'saved') {
      setNotice('Text Anchorを作るには、先に本文をPostgreSQLへ保存してください。');
      return;
    }
    try {
      const created = await api.createPersistenceAnchor(project.id, current.document.id, {
        id: crypto.randomUUID() as EvidenceId,
        revisionId: current.revision.id as RevisionId,
        fromUtf16: selection.from,
        toUtf16: selection.to,
        status: 'confirmed',
      });
      await refreshEvidence();
      setSelectedEvidenceId(created.anchor.id);
      setNotice(`Text Anchorを保存しました: ${created.quote}`);
      setRequestedPanel({ id: 'inspector', sequence: ++panelRequestSequenceRef.current });
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'Text Anchorを保存できませんでした。');
    }
  }

  async function createKnowledge(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!project || !knowledgeName.trim()) return;
    setKnowledgeCreateError(null);
    const name = knowledgeName.trim();
    const currentIntent = knowledgeCreateIntentRef.current;
    const intent =
      currentIntent && currentIntent.projectId === project.id && currentIntent.type === knowledgeType && currentIntent.name === name
        ? currentIntent
        : { projectId: project.id, id: crypto.randomUUID() as KnowledgeNodeId, type: knowledgeType, name, needsReconciliation: false };
    knowledgeCreateIntentRef.current = intent;
    setKnowledgeCreatePending(true);
    const complete = (node: KnowledgeNode): void => {
      if (projectIdRef.current !== intent.projectId) return;
      knowledgeCreateIntentRef.current = null;
      setKnowledgeCreateUncertain(null);
      refreshKnowledgeBrowse();
      setNodeId(node.id);
      setSelectedKnowledgeNode(node);
      setKnowledgeName('');
      setNotice('Knowledge候補を保存しました。内容を確認してから確定してください。');
    };
    const matchesIntent = (node: KnowledgeNode): boolean =>
      node.projectId === intent.projectId &&
      node.id === intent.id &&
      node.type === intent.type &&
      node.name === intent.name &&
      node.status === 'proposed' &&
      Object.keys(node.attributes).length === 0;
    const reportCreateError = (message: string): void => {
      if (projectIdRef.current !== intent.projectId) return;
      setKnowledgeCreateError({ projectId: intent.projectId, message });
    };
    try {
      if (intent.needsReconciliation) {
        let existing: KnowledgeNode | null = null;
        try {
          ({ node: existing } = await api.persistenceNode(intent.projectId, intent.id));
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) {
            setKnowledgeCreateUncertain({ projectId: intent.projectId, nodeId: intent.id });
            reportCreateError('保存結果を確認できません。入力を保ったまま、同じ候補の保存結果を再確認してください。');
            return;
          }
        }
        if (existing) {
          if (matchesIntent(existing)) complete(existing);
          else {
            setKnowledgeCreateUncertain({ projectId: intent.projectId, nodeId: intent.id });
            reportCreateError('保存結果が入力内容と一致しません。候補を変更せず、保存結果を再確認してください。');
          }
          return;
        }
        intent.needsReconciliation = false;
        setKnowledgeCreateUncertain(null);
      }
      const result = await api.savePersistenceNode(intent.projectId, intent.id, {
        type: intent.type,
        name: intent.name,
        attributes: {},
        status: 'proposed',
        expectedVersion: null,
      });
      complete(result.node);
    } catch (error) {
      intent.needsReconciliation = true;
      setKnowledgeCreateUncertain({ projectId: intent.projectId, nodeId: intent.id });
      const saveMessage = error instanceof Error ? error.message : 'Knowledgeを保存できませんでした。';
      try {
        const { node } = await api.persistenceNode(intent.projectId, intent.id);
        if (matchesIntent(node)) complete(node);
        else reportCreateError('保存結果が入力内容と一致しません。候補を変更せず、保存結果を再確認してください。');
      } catch (readError) {
        if (readError instanceof ApiError && readError.status === 404) {
          intent.needsReconciliation = false;
          setKnowledgeCreateUncertain(null);
          reportCreateError(saveMessage);
        } else {
          reportCreateError('保存結果を確認できません。入力を保ったまま、同じ候補の保存結果を再確認してください。');
        }
      }
    } finally {
      setKnowledgeCreatePending(false);
    }
  }

  async function confirmKnowledge(node: KnowledgeNode): Promise<void> {
    if (!project) return;
    try {
      const result = await api.savePersistenceNode(project.id, node.id, {
        type: node.type,
        name: node.name,
        attributes: node.attributes,
        status: 'confirmed',
        expectedVersion: node.version,
      });
      if (nodeId === node.id) setSelectedKnowledgeNode(result.node);
      refreshKnowledgeBrowse();
      setNotice(`Knowledge「${result.node.name}」を確定しました。`);
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'Knowledgeを確定できませんでした。');
    }
  }

  async function linkKnowledge(anchorId: string, status: 'proposed' | 'confirmed'): Promise<void> {
    if (!project || !active || !selectedNode) return;
    try {
      await api.savePersistenceMention(project.id, active.document.id, anchorId, {
        nodeId: selectedNode.id as KnowledgeNodeId,
        status,
      });
      await refreshEvidence();
      setNotice(status === 'confirmed' ? 'Knowledge参照を作者確認済みとして保存しました。' : 'Knowledge参照候補を保存しました。');
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'Knowledge参照を保存できませんでした。');
    }
  }

  async function loadRevisionPage(before: string | undefined, replace: boolean): Promise<void> {
    const requestedDocument = coordinator.readSession();
    if (!requestedDocument) return;
    const requestedProjectId = requestedDocument.document.projectId;
    const requestedDocumentId = requestedDocument.document.id;
    const requestedRevisionId = requestedDocument.revision.id;
    if (!project || project.id !== requestedProjectId) return;
    const documentSession = coordinator.capture();
    const requestSequence = ++revisionPageSequenceRef.current;
    const requestOwnsState = () => requestSequence === revisionPageSequenceRef.current;
    const sameDocumentNavigation = () =>
      !coordinator.isSessionBlocked() &&
      requestSequence === revisionPageSequenceRef.current &&
      projectIdRef.current === requestedProjectId &&
      documentSession.isCurrent() &&
      coordinator.readSession()?.document.projectId === requestedProjectId &&
      coordinator.readSession()?.document.id === requestedDocumentId;
    const requestIsCurrent = () => sameDocumentNavigation() && coordinator.readSession()?.revision.id === requestedRevisionId;
    setRevisionPageLoading(true);
    setRevisionPageError('');
    try {
      const page = await api.persistenceRevisions(requestedProjectId, requestedDocumentId, 50, before);
      if (!requestIsCurrent()) return;
      setRevisions(current => {
        if (replace) return [...page.revisions];
        const seen = new Set(current.map(revision => revision.id));
        return [...current, ...page.revisions.filter(revision => !seen.has(revision.id))];
      });
      setRevisionCursor(page.nextBefore);
    } catch (error) {
      if (requestIsCurrent()) setRevisionPageError(error instanceof Error ? error.message : 'Revision履歴を読み込めませんでした。');
    } finally {
      if (requestOwnsState()) {
        if (sameDocumentNavigation() && coordinator.readSession()?.revision.id !== requestedRevisionId) {
          setRevisions([]);
          setRevisionCursor(null);
          setRevisionPageError('');
          void loadRevisionPage(undefined, true);
        } else if (sameDocumentNavigation()) {
          setRevisionPageLoading(false);
        }
      }
    }
  }

  async function loadRevisions(): Promise<void> {
    if (showRevisions) {
      revisionPageSequenceRef.current += 1;
      setShowRevisions(false);
      setRevisions([]);
      setRevisionCursor(null);
      setRevisionPageLoading(false);
      setRevisionPageError('');
      return;
    }
    const requestedDocument = coordinator.readSession();
    if (!project || !requestedDocument || requestedDocument.document.projectId !== project.id) return;
    setShowRevisions(true);
    setRevisions([]);
    setRevisionCursor(null);
    setRevisionPageError('');
    void loadRevisionPage(undefined, true);
  }

  function loadMoreRevisions(): void {
    if (!revisionCursor || revisionPageLoading) return;
    void loadRevisionPage(revisionCursor, false);
  }

  function confirmRevisionChange(action: RevisionChange): void {
    const current = coordinator.readSession();
    const dialog = revisionDialogRef.current;
    if (!current || !dialog || dialog.open || coordinator.isSessionBlocked()) return;
    flushSync(() => setRevisionConfirmation({ ...action, current }));
    dialog.returnValue = '';
    dialog.showModal();
  }

  function finishRevisionConfirmation(confirmed: boolean): void {
    const confirmation = revisionConfirmation;
    setRevisionConfirmation(null);
    const current = coordinator.readSession();
    if (!confirmed || !confirmation || !current || coordinator.isSessionBlocked()) return;
    const original = confirmation.current;
    if (
      current.document.projectId !== original.document.projectId ||
      current.document.id !== original.document.id ||
      current.generation !== original.generation ||
      current.revision.id !== original.revision.id ||
      current.remoteHead?.id !== original.remoteHead?.id
    )
      return;
    if (confirmation.kind === 'restore') void restoreRevision(confirmation.source);
    else void useDatabaseRevision();
  }

  async function restoreRevision(source: DocumentRevision): Promise<void> {
    const captured = coordinator.readSession();
    if (!project || !captured || coordinator.isSessionBlocked()) return;
    if (source.projectId !== captured.document.projectId || source.documentId !== captured.document.id) return;
    if (!(await protectTransition())) return;
    const current = coordinator.readSession();
    if (!current || current !== captured || coordinator.isSessionBlocked()) return;
    const documentSession = coordinator.capture();
    const projectId = captured.document.projectId;
    const documentId = captured.document.id;
    // The machine decides whether the document is settled enough for a restore and holds saving off meanwhile.
    if (!coordinator.requestExclusive('restore', { projectId, documentId })) return;
    const stillSelected = () =>
      documentSession.isCurrent() &&
      coordinator.readSession()?.document.projectId === projectId &&
      coordinator.readSession()?.document.id === documentId;
    const unchanged = () =>
      stillSelected() &&
      coordinator.readSession()?.generation === captured.generation &&
      coordinator.readSession()?.revision.id === captured.revision.id &&
      coordinator.readSession()?.markdown === captured.markdown;
    setPageError('');
    try {
      const operation = {
        baseRevisionId: captured.revision.id as RevisionId,
        sourceRevisionId: source.id as RevisionId,
        idempotencyKey: crypto.randomUUID(),
      };
      const sendRestore = () => api.restorePersistenceDocument(projectId, documentId, operation);
      const restored = await sendRestore().catch((error: unknown) => {
        const resultUnknown = error instanceof TypeError || (error instanceof ApiError && error.status >= 500);
        if (!resultUnknown || !unchanged() || coordinator.isSessionBlocked()) throw error;
        return sendRestore();
      });
      if (
        restored.document.projectId !== projectId ||
        restored.document.id !== documentId ||
        restored.revision.projectId !== projectId ||
        restored.revision.documentId !== documentId ||
        restored.revision.parentRevisionId !== operation.baseRevisionId ||
        restored.revision.sha256 !== source.sha256 ||
        restored.document.headRevisionId !== restored.revision.id
      )
        throw new Error('復元結果の識別子が一致しません。');
      if (restored.replayed && unchanged()) {
        const live = await api.persistenceDocument(projectId, documentId);
        if (live.revision?.id !== restored.revision.id) {
          if (stillSelected()) setNotice('復元は保存済みです。その後に更新された最新版を読み込みます。');
          setResumeEpoch(value => value + 1);
          return;
        }
      }
      if (!unchanged()) {
        if (!(stillSelected() && coordinator.observeConflict({ projectId, documentId }, restored.revision)))
          setResumeEpoch(value => value + 1);
        return;
      }
      const snapshot = await editorAdapter.read(
        { projectId, documentId, revisionId: restored.revision.id, markdown: restored.revision.markdown },
        new AbortController().signal,
      );
      if (!unchanged()) {
        if (!(stillSelected() && coordinator.observeConflict({ projectId, documentId }, restored.revision)))
          setResumeEpoch(value => value + 1);
        return;
      }
      if (
        !coordinator.applyRevision({
          document: restored.document,
          revision: restored.revision,
          evidence: initializeDocumentEvidence(restored.revision.markdown, restored.revision.id, snapshot),
          resolveConflict: false,
        })
      )
        return;
      setNotice('選んだRevisionを新しいPostgreSQL Revisionとして復元しました。');
      revisionPageSequenceRef.current += 1;
      setShowRevisions(false);
      setRevisions([]);
      setRevisionCursor(null);
      setRevisionPageLoading(false);
      setRevisionPageError('');
    } catch (error) {
      if (!stillSelected()) {
        setResumeEpoch(value => value + 1);
        return;
      }
      if (error instanceof ApiError && error.status === 409) {
        try {
          const latest = await api.persistenceDocument(projectId, documentId);
          if (!stillSelected()) return;
          if (!latest.revision) throw new Error('競合した最新Revisionを確認できませんでした。');
          coordinator.observeConflict({ projectId, documentId }, latest.revision);
        } catch (cause) {
          if (stillSelected()) setPageError(cause instanceof Error ? cause.message : '競合した最新Revisionを確認できませんでした。');
        }
      } else {
        setPageError('Revisionの復元結果を確認できませんでした。最新の履歴を再確認してください。');
        setResumeEpoch(value => value + 1);
      }
    } finally {
      coordinator.releaseExclusive('restore');
    }
  }

  async function useDatabaseRevision(): Promise<void> {
    const current = coordinator.readSession();
    const remote = current?.remoteHead;
    const currentJournal = coordinator.journal();
    if (!project || !current || !remote || !currentJournal || coordinator.isSessionBlocked()) return;
    // Only a conflict the machine holds can be resolved by adopting the database revision.
    if (readSaveProjection().conflictRevisionId !== remote.id) return;
    const documentSession = coordinator.capture();
    const stillCurrent = () =>
      documentSession.isCurrent() &&
      coordinator.readSession()?.document.id === current.document.id &&
      coordinator.readSession()?.document.projectId === current.document.projectId &&
      coordinator.readSession()?.generation === current.generation &&
      coordinator.readSession()?.revision.id === current.revision.id &&
      coordinator.readSession()?.remoteHead?.id === remote.id &&
      coordinator.readSession()?.markdown === current.markdown;
    try {
      const read = await api.persistenceDocument(project.id, current.document.id);
      if (!read.revision) throw new Error('最新Revisionを読み込めませんでした。');
      const snapshot = await editorAdapter.read(
        { projectId: project.id, documentId: current.document.id, revisionId: read.revision.id, markdown: read.revision.markdown },
        new AbortController().signal,
      );
      if (!stillCurrent()) return;
      const existing = await currentJournal.getPersistenceDraft(project.id, current.document.id, authorScope);
      if (!stillCurrent()) return;
      const removed = existing
        ? existing.generation === current.generation &&
          existing.markdown === current.markdown &&
          existing.baseRevisionId === current.baseRevisionId &&
          (await currentJournal.removePersistenceDraft(project.id, current.document.id, authorScope, current.generation, current))
        : !readSaveProjection().dirty;
      if (!stillCurrent()) return;
      if (!removed) {
        setPageError('別タブに新しい回復記録があるため、破棄しませんでした。まずそのタブの保存状態を確認してください。');
        return;
      }
      if (
        !coordinator.applyRevision({
          document: read.document,
          revision: read.revision,
          evidence: initializeDocumentEvidence(read.revision.markdown, read.revision.id, snapshot),
          resolveConflict: true,
        })
      )
        return;
      setNotice('PostgreSQLの最新版を開きました。回復Draftは明示的に破棄しました。');
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'PostgreSQLの最新版を開けませんでした。');
    }
  }

  function adoptRecoveredDraft(): void {
    if (!coordinator.adoptRecoveredDraft()) return;
    setNotice('最新Revisionを基準に下書きを保護します。作品へ反映するには「今すぐ保存」を選んでください。');
  }

  const selectProject = async (nextProjectId: string): Promise<void> => {
    if (nextProjectId === projectId) return;
    const intent = beginSelection();
    const isCurrent = () => intent === coordinator.currentSelectionIntent();
    if (!(await protectTransition(isCurrent, intent)) || !isCurrent()) return;
    closeActiveDocument();
    commitSelection({ projectId: nextProjectId, documentId: '' }, false);
    setDocumentId('');
    setProjectId(nextProjectId);
    setOutlineQuery('');
    setOutlineZoomRoot(null);
    setOutlineFocusedId('');
    setReading(false);
  };

  const resolveTerms = useCallback(
    async (text: string, signal: AbortSignal): Promise<readonly EditorTermSpan[]> => {
      if (!moduleSnapshot || signal.aborted) return [];
      const enabled = new Set(
        modules.filter(item => item.availability === 'enabled-idle' || item.availability === 'active').map(item => item.id),
      );
      const adornments = contributions.filter(item => item.kind === 'editor-adornment' && enabled.has(item.module));
      const results = await Promise.allSettled(
        adornments.map(item => api.action(projectId, item.action, { text }, signal, moduleSnapshot)),
      );
      if (signal.aborted) return [];
      return results.flatMap(result =>
        result.status === 'fulfilled' &&
        result.value.ok &&
        snapshotKey(result.value.snapshot) === snapshotKey(moduleSnapshot) &&
        Array.isArray((result.value.data as { spans?: unknown })?.spans)
          ? (result.value.data as { spans: EditorTermSpan[] }).spans
          : [],
      );
    },
    [moduleSnapshot, modules, contributions, projectId],
  );
  const navigateReference = useCallback(
    async (path: string): Promise<void> => {
      // Snapshot file revisions are content hashes; PostgreSQL headRevisionId is a
      // revision UUID. Never equate them when resolving a module's document link.
      const canonicalPath = /^documents\/([^/]+)\.md$/u.exec(path);
      const findDocument = (id: string | null | undefined) => documents.find(item => item.projectId === projectId && item.id === id);
      let target = findDocument(canonicalPath?.[1]);
      if (!target) target = findDocument(await api.resolveDocumentReference(projectId, path, moduleSnapshot ?? undefined));
      if (projectIdRef.current !== projectId || coordinator.isSessionBlocked()) return;
      if (!target) throw new Error('この作品の文書が見つかりません。');
      if (!(await selectDocument(target.id))) throw new Error('回復JournalまたはIMEを確認できないため、参照先を開けませんでした。');
      // Search and terminology may be shown in another workspace tab. Reveal the
      // selected manuscript through the existing guarded panel request path.
      setRequestedPanel({ id: 'editor', sequence: ++panelRequestSequenceRef.current });
    },
    [documents, moduleSnapshot, projectId, selectDocument],
  );
  const handleEvidenceRangeResult = useCallback((request: EvidenceRangeRequest, revealed: boolean) => {
    setEvidenceJump(current => (current === request ? undefined : current));
    setNotice(
      revealed ? '現在のRevisionの根拠箇所を選択しました。' : '原稿またはRevisionが変わっているため、根拠の位置は再確認してください。',
    );
  }, []);

  useEffect(() => {
    if (!evidenceJump) return;
    if (evidenceJump.projectId !== projectId || evidenceJump.documentId !== documentId) {
      setEvidenceJump(undefined);
      return;
    }
    if (active?.document.id !== evidenceJump.documentId) return;
    if (!evidenceJump.positionConfirmed) {
      setEvidenceJump(undefined);
      setNotice('現在位置が未確定の根拠です。本文の位置を再確認してください。');
      return;
    }
    if (
      active.revision.id !== evidenceJump.revisionId ||
      saveProjection.dirty ||
      saveProjection.conflictRevisionId !== undefined ||
      active.markdown !== active.revision.markdown
    ) {
      setEvidenceJump(undefined);
      setNotice('原稿またはRevisionが変わっているため、根拠の位置は再確認してください。');
    }
  }, [evidenceJump, projectId, documentId, active]);

  async function openNodeEvidence(item: {
    anchor: Pick<PersistenceAnchorView['anchor'], 'projectId' | 'documentId' | 'revisionId' | 'fromUtf16' | 'toUtf16' | 'status'>;
    quote: string;
  }): Promise<void> {
    const { anchor, quote } = item;
    if (!project || anchor.projectId !== project.id || !documents.some(document => document.id === anchor.documentId)) {
      setPageError('この作品の根拠文書が見つかりません。');
      return;
    }
    // The same-document fast path of selectDocument does not perform a guard.
    if (coordinator.readSession()?.document.id === anchor.documentId && !(await protectTransition())) return;
    if (coordinator.selection()?.projectId !== project.id) return;
    if (!(await selectDocument(anchor.documentId))) return;
    if (coordinator.selection()?.projectId !== project.id || coordinator.selection()?.documentId !== anchor.documentId) return;
    setReading(false);
    setRequestedPanel({ id: 'editor', sequence: ++panelRequestSequenceRef.current });
    setEvidenceJump({
      projectId: project.id,
      documentId: anchor.documentId,
      revisionId: anchor.revisionId,
      from: anchor.fromUtf16,
      to: anchor.toUtf16,
      quote,
      positionConfirmed: anchor.status === 'confirmed' && anchor.toUtf16 > anchor.fromUtf16 && Boolean(quote),
    });
  }

  const handleTermNavigate = useCallback(
    (path: string) => {
      void navigateReference(path).catch(error => setPageError(error instanceof Error ? error.message : '参照を開けませんでした。'));
    },
    [navigateReference],
  );
  const editorFontFamily = typography.fontFamily === 'mincho' ? 'serif' : 'sans-serif';
  const typographyStyle = {
    fontSize: typography.fontSize,
    lineHeight: typography.lineHeight,
    letterSpacing: `${typography.letterSpacing}em`,
    maxWidth: typography.maxWidth,
    fontFamily: editorFontFamily,
    '--editor-font-size': `${typography.fontSize}px`,
    '--editor-line-height': String(typography.lineHeight),
    '--editor-letter-spacing': `${typography.letterSpacing}em`,
    '--editor-font-family': editorFontFamily,
    '--reader-max-width': `${typography.maxWidth}px`,
  } as CSSProperties;
  const library = (
    <aside className={`pg-library ${libraryStyle.aside}`} aria-label="作品と文書">
      <section className={libraryStyle.panel}>
        {(projects.length > 0 || projectId) && <label htmlFor="pg-project">作品</label>}
        {(projects.length > 0 || projectId) && (
          <select
            className={libraryStyle.select}
            id="pg-project"
            data-ux-control="LIB-01.A"
            value={projectId}
            onChange={event => void selectProject(event.target.value)}
          >
            {projectId && !projects.some(item => item.id === projectId) && (
              <option value={projectId} disabled>
                指定した作品を取得できません ({projectId})
              </option>
            )}
            {projects.map(item => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        )}
        {projectId && projects.length === 0 && <p>指定された作品ID: {projectId}</p>}
        {(!projectPageReady || projectNextCursor) && (
          <Button type="button" tone="outline" size="control" onClick={() => void loadMoreProjects()} disabled={projectPageLoading}>
            {projectPageLoading ? '作品一覧を読み込み中' : projectPageReady ? 'さらに作品を読み込む' : '作品一覧を読み込む'}
          </Button>
        )}
        {projectPageReady && <p>読み込み済みの作品: {projects.length}</p>}
        <details className="pg-library-create">
          <summary className={libraryStyle.summary}>作品を作成</summary>
          <form className={libraryStyle.form} data-ux-control="LIB-01.B" onSubmit={event => void createProject(event)}>
            <label htmlFor="pg-project-title">作品名</label>
            <TextInput
              id="pg-project-title"
              value={projectTitle}
              onChange={event => setProjectTitle(event.target.value)}
              maxLength={256}
              required
              placeholder="作品名"
            />
            <Button tone="outline" size="control" type="submit" disabled={loading || !projectTitle.trim()}>
              作成
            </Button>
          </form>
        </details>
        <details
          ref={attachWorkTransfer}
          onToggle={event => {
            if (!event.currentTarget.open) openWorkExportAbort.current?.abort();
          }}
        >
          <summary className={libraryStyle.summary}>作品のエクスポート・インポート</summary>
          <p>
            交換用の作品 JSON には、現在の Markdown 本文、構成、Knowledge、Evidence、作者データを収録します。離脱用 ZIP には保存済みの
            Revision 履歴も含まれます。
          </p>
          {project && (
            <Button
              tone="outline"
              size="control"
              type="button"
              data-ux-control="LIB-01.E"
              disabled={workTransferBusy || loading}
              onClick={() => void exportOpenWork()}
            >
              離脱用 ZIP をダウンロード
            </Button>
          )}
          {openWorkExportAbort.current && (
            <Button tone="outline" size="control" type="button" onClick={() => openWorkExportAbort.current?.abort()}>
              ZIP の受信を中止
            </Button>
          )}
          {project && (
            <Button
              tone="outline"
              size="control"
              type="button"
              data-ux-control="LIB-01.D"
              disabled={workTransferBusy || loading}
              onClick={() => void exportCurrentWork()}
            >
              選択中の作品をJSONでエクスポート
            </Button>
          )}
          <label htmlFor="pg-work-import">作品JSONをインポート（既存作品は上書きしません）</label>
          <input
            id="pg-work-import"
            className={fieldStyle({ control: 'text' })}
            data-ux-control="LIB-01.C"
            type="file"
            accept=".json,application/json"
            disabled={workTransferBusy || loading}
            onChange={event => void importPortableWork(event)}
          />
          {workTransferBusy && <p role="status">作品データを処理中です。</p>}
          {workTransferStatus && <p role="status">{workTransferStatus}</p>}
        </details>
      </section>
      {project && (
        <section className={libraryStyle.panel}>
          <h2 className={libraryStyle.heading}>目次</h2>
          <details className="pg-library-continue">
            <summary className={libraryStyle.summary}>続きを開く</summary>
            <section className={libraryStyle.continuePanel} aria-label="続きから">
              {resume.error && <p role="status">再開位置を同期できません: {resume.error}</p>}
              {mergeContinueCandidates(
                resume.localWriting,
                resume.items,
                { documents },
                {
                  identity: {
                    authorScope,
                    projectScopeKey: projectId,
                    projectId,
                    documentId,
                    viewTarget: reading ? 'reading' : 'writing',
                  },
                  snapshotIdentityKey: resume.snapshotIdentityKey,
                },
              ).map(candidate => {
                const title = documents.find(item => item.id === candidate.sceneId)?.title ?? candidate.sceneId;
                const handoff = formatHandoffHint(candidate.deviceType, candidate.updatedAt, Date.now(), resume.deviceType);
                return (
                  <p key={candidate.sceneId}>
                    <span>{title}</span>
                    {handoff && <small>{handoff}</small>}
                    <Button
                      tone="outline"
                      size="control"
                      type="button"
                      onClick={() =>
                        void selectDocument(candidate.sceneId, {
                          kind: 'writing',
                          cursorSentenceIndex: candidate.sentenceOffset,
                          scrollTop: candidate.scrollTop ?? 0,
                        })
                      }
                    >
                      続きを書く
                    </Button>
                    {candidate.pageIndex !== null && (
                      <Button
                        tone="outline"
                        size="control"
                        type="button"
                        onClick={() =>
                          void selectDocument(candidate.sceneId, {
                            kind: 'reading',
                            pageIndex: candidate.pageIndex ?? 0,
                          })
                        }
                      >
                        読書位置を開く
                      </Button>
                    )}
                  </p>
                );
              })}
            </section>
          </details>
          {outlineError && (
            <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
              {outlineError}
            </p>
          )}
          {!outlineError && documents.length >= 999 && <p>現在の作品構成上限に達しています。文書を追加できません。</p>}
          <label className={`pg-outline-search ${libraryStyle.searchLabel}`} htmlFor="pg-outline-search">
            構成を検索
          </label>
          <input
            id="pg-outline-search"
            className={libraryStyle.searchInput}
            data-ux-control="OUT-01.A"
            value={outlineQuery}
            onChange={event => setOutlineQuery(event.target.value)}
            placeholder="文書名を検索"
          />
          {project && (
            <nav className={`pg-outline-breadcrumb ${libraryStyle.breadcrumb}`} aria-label="構成の階層">
              <Button
                type="button"
                tone="outline"
                size="control"
                className={libraryStyle.breadcrumbAction}
                onClick={() => setOutlineZoomRoot(null)}
                aria-current={outlineZoomRoot ? undefined : 'page'}
              >
                全体
              </Button>
              {zoomAncestors.map(ancestor => (
                <span key={ancestor.id}>
                  <span aria-hidden="true"> › </span>
                  <Button tone="outline" size="control" type="button" onClick={() => setOutlineZoomRoot(ancestor.id)}>
                    {ancestor.title}
                  </Button>
                </span>
              ))}
              {zoomNode && (
                <span>
                  <span aria-hidden="true"> › </span>
                  <strong>{zoomNode.title}</strong>
                </span>
              )}
            </nav>
          )}
          <DocumentOutlineTree
            items={outlineTreeItems}
            selectedId={documentId}
            focusedId={outlineFocusId ?? ''}
            onFocusedIdChange={setOutlineFocusedId}
            collapsedIds={collapsedDocumentIds}
            onCollapsedIdsChange={setCollapsedDocumentIds}
            forceExpanded={Boolean(outlineQuery || outlineZoomRoot)}
            busy={loading}
            onSelect={id => {
              void selectDocument(id);
            }}
            onSelectHeading={(targetDocumentId, offset) => {
              const current = coordinator.readSession();
              const editor = editorRef.current;
              if (!current || current.document.id !== targetDocumentId || current.document.projectId !== projectId || !editor) return;
              let markdown: string;
              try {
                markdown = editor.readForNavigation();
              } catch {
                return;
              }
              if (!extractMarkdownHeadings(markdown).some(heading => heading.offset === offset)) return;
              if (reading) {
                setReading(false);
                requestAnimationFrame(() => {
                  editorRef.current?.revealOffset(offset);
                });
              } else {
                if (!editor.revealOffset(offset)) return;
              }
              setRequestedPanel({ id: 'editor', sequence: ++panelRequestSequenceRef.current });
            }}
            onZoom={setOutlineZoomRoot}
            onRename={(id, title) => {
              void editStructure({ title }, false, id);
            }}
            onMove={async (id, parentId) => {
              const source = documents.find(item => item.id === id && item.projectId === projectId);
              if (!source || source.parentId === parentId) return;
              const orderKey = nextOrderKey(
                documents
                  .filter(item => item.projectId === projectId && item.parentId === parentId && item.id !== id)
                  .map(item => item.orderKey),
              );
              await editStructure({ parentId, orderKey }, false, id);
            }}
            kindLabel={documentKindLabel}
          />
          {journal && active && (
            <PersistenceLegacyDraftImport
              targetKey={JSON.stringify([authorScope, projectId, active.document.id, active.revision.id])}
              targetLabel={`${project.title} / ${active.document.title}`}
              beforeImport={beforeLegacyImport}
              onImport={importLegacyDraft}
            />
          )}
          <details className="pg-library-create-document">
            <summary className={libraryStyle.summary}>巻・章・シーンを追加</summary>
            <form className={libraryStyle.form} data-ux-control="OUT-01.C" onSubmit={event => void createDocument(event)}>
              <label htmlFor="pg-document-title">文書名</label>
              <TextInput
                id="pg-document-title"
                value={documentTitle}
                onChange={event => setDocumentTitle(event.target.value)}
                maxLength={256}
                required
                placeholder="章・シーン名"
              />
              <label htmlFor="pg-document-kind">種類</label>
              <select
                className={libraryStyle.select}
                id="pg-document-kind"
                value={documentKind}
                onChange={event => setDocumentKind(event.target.value)}
              >
                <option value="volume">巻</option>
                <option value="chapter">章</option>
                <option value="scene">シーン</option>
                <option value="note">ノート</option>
              </select>
              <label htmlFor="pg-document-parent">追加先</label>
              <select
                className={libraryStyle.select}
                id="pg-document-parent"
                value={newDocumentParent}
                onChange={event => setNewDocumentParent(event.target.value)}
              >
                <option value="">作品の直下</option>
                {documents.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
              <Button tone="outline" size="control" type="submit" disabled={loading || !canCreateDocument || !documentTitle.trim()}>
                作成
              </Button>
            </form>
          </details>
          {active && (
            <details>
              <summary className={libraryStyle.summary}>選択文書の構成を変更</summary>
              <form
                className={libraryStyle.form}
                data-ux-control="OUT-01.D"
                onSubmit={event => {
                  event.preventDefault();
                  if (renameTitle.trim()) void editStructure({ title: renameTitle.trim() });
                }}
              >
                <label htmlFor="pg-rename">新しい文書名</label>
                <TextInput
                  id="pg-rename"
                  value={renameTitle}
                  onChange={event => setRenameTitle(event.target.value)}
                  required
                  maxLength={256}
                />
                <Button tone="outline" size="control" type="submit">
                  文書名を変更
                </Button>
              </form>
              <form
                className={libraryStyle.form}
                data-ux-control="OUT-01.D"
                onSubmit={event => {
                  event.preventDefault();
                  if (moveTargetAvailable) void editStructure({ parentId: moveParent || null });
                }}
              >
                <label htmlFor="pg-move">移動先</label>
                <select
                  className={libraryStyle.select}
                  id="pg-move"
                  value={moveParent}
                  onChange={event => setMoveParent(event.target.value)}
                >
                  <option value="">作品の直下</option>
                  {!moveTargetAvailable && (
                    <option value={moveParent} disabled>
                      選んだ移動先は利用できません
                    </option>
                  )}
                  {moveTargets.map(target => (
                    <option key={target.id} value={target.id}>
                      {target.label}
                    </option>
                  ))}
                </select>
                <Button tone="outline" size="control" type="submit" disabled={!moveTargetAvailable}>
                  文書を移動
                </Button>
              </form>
              <form
                className={libraryStyle.form}
                data-ux-control="OUT-01.D"
                onSubmit={event => {
                  event.preventDefault();
                  void editStructure({ orderKey: String(orderRank).padStart(8, '0') });
                }}
              >
                <label htmlFor="pg-order">並び順</label>
                <TextInput
                  id="pg-order"
                  type="number"
                  min="0"
                  max="99999999"
                  value={orderRank}
                  onChange={event => setOrderRank(Number(event.target.value))}
                />
                <Button tone="outline" size="control" type="submit">
                  並び順を変更
                </Button>
              </form>
              <Button
                tone="outline"
                size="control"
                type="button"
                data-ux-control="OUT-01.E"
                onClick={() => {
                  if (window.confirm(`「${active.document.title}」を削除しますか？保存済みRevisionは保持されます。`))
                    void editStructure({}, true);
                }}
              >
                文書を削除
              </Button>
            </details>
          )}
        </section>
      )}
    </aside>
  );
  const pendingSaveForDisplay = saveProjection.operationPending;
  const hasConflict = saveProjection.conflictRevisionId !== undefined;
  const saveFailureText =
    saveProjection.error === 'save-failed' &&
    saveFailureDetail &&
    saveFailureDetail.identity.projectId === saveProjection.identity?.projectId &&
    saveFailureDetail.identity.documentId === saveProjection.identity?.documentId
      ? saveFailureDetail.message
      : saveProjection.error
        ? saveErrorMessage(saveProjection.error)
        : '';
  // The comparison view needs the conflicting head's body, and only for the conflict the machine holds.
  const conflictHead =
    active && saveProjection.conflictRevisionId && active.remoteHead?.id === saveProjection.conflictRevisionId ? active.remoteHead : null;
  const editorReadOnly =
    Boolean(journalError) || legacyImportBusy || restoring || sessionBlocked || saveProjection.protection === 'other-tab';
  const evidencePendingForActive = Boolean(
    active &&
      evidenceLoadPending &&
      evidenceLoadPending.projectId === active.document.projectId &&
      evidenceLoadPending.documentId === active.document.id,
  );
  const evidenceIssueForActive =
    active && evidenceLoadIssue?.projectId === active.document.projectId && evidenceLoadIssue.documentId === active.document.id
      ? evidenceLoadIssue
      : null;
  const editor = (
    <main className={`pg-editor-column ${editorColumn.column}`} aria-label="PostgreSQL原稿編集">
      <dialog
        ref={revisionDialogRef}
        className={`pg-revision-confirmation ${revisionPanel.dialog}`}
        aria-labelledby={revisionDialogTitle}
        onClose={event => finishRevisionConfirmation(event.currentTarget.returnValue === 'confirm')}
      >
        <h2 className={revisionPanel.dialogTitle} id={revisionDialogTitle}>
          {revisionConfirmation?.kind === 'discard' ? '回復Draftの破棄' : 'Revisionの復元'}
        </h2>
        <p>
          {revisionConfirmation?.kind === 'discard'
            ? 'このブラウザーの回復Draftを破棄し、PostgreSQLの最新版を開きます。'
            : '選んだ内容を新しいRevisionとして保存します。現在のRevisionも履歴に残ります。'}
        </p>
        <form className={revisionPanel.dialogActions} method="dialog">
          <Button tone="outline" size="control" type="submit" value="cancel" autoFocus>
            キャンセル
          </Button>
          <Button tone="outline" size="control" type="submit" value="confirm">
            {revisionConfirmation?.kind === 'discard' ? '回復Draftを破棄' : '新しいRevisionとして復元'}
          </Button>
        </form>
      </dialog>
      {pageError && (
        <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
          {pageError}
        </p>
      )}
      {notice && (
        <p className={`pg-notice ${noticeStyle.notice}`} role="status">
          {notice}
        </p>
      )}
      {journalError && (
        <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
          {journalError}
        </p>
      )}
      {!project && !projectId && projectPageReady && !projectPageLoading && projects.length === 0 && !pageError && (
        <section className={`pg-empty ${noticeStyle.empty}`}>
          <h2 className={noticeStyle.emptyHeading}>最初の作品を作成してください</h2>
          <p className={noticeStyle.emptyText}>作品、原稿Revision、Knowledge、EvidenceはPostgreSQLへ保存されます。</p>
          <Button tone="outline" size="control" type="button" onClick={() => openCreation('project')}>
            最初の作品を作成
          </Button>
        </section>
      )}
      {openDocumentMissingFromOutline && (
        <section className={`pg-empty ${noticeStyle.empty}`} role="status">
          <h2 className={noticeStyle.emptyHeading}>開いている文書が目次からなくなりました</h2>
          <p className={noticeStyle.emptyText}>
            現在の原稿はこの画面に残しています。必要な内容を控えてから、目次で別の文書を選んでください。
          </p>
        </section>
      )}
      {missingExplicitRouteDocument && !openDocumentMissingFromOutline && (
        <section className={`pg-empty ${noticeStyle.empty}`} role="status">
          <h2 className={noticeStyle.emptyHeading}>指定された文書が見つかりません</h2>
          <p className={noticeStyle.emptyText}>この作品に指定された文書はありません。目次から開く文書を選択してください。</p>
        </section>
      )}
      {project && outlineReadyProject === project.id && documents.length === 0 && !missingExplicitRouteDocument && !active && (
        <section className={`pg-empty ${noticeStyle.empty}`}>
          <h2 className={noticeStyle.emptyHeading}>{project.title}</h2>
          <p className={noticeStyle.emptyText}>編集を始める文書を作成してください。</p>
          <Button tone="outline" size="control" type="button" disabled={!canCreateDocument} onClick={() => openCreation('document')}>
            最初の文書を作成
          </Button>
        </section>
      )}
      {active && (
        <section
          className={`pg-editor ${editorColumn.surface}`}
          data-reader={reading ? 'true' : undefined}
          aria-label={active.document.title}
        >
          <div className={`pg-editor-heading ${editorStyle.heading}`}>
            <div>
              <p className={`eyebrow ${editorStyle.headingEyebrow}`}>{writingContext}</p>
              <h2 className={editorStyle.headingTitle}>{active.document.title}</h2>
            </div>
            <details className={`pg-save-state ${saveState.root}`} data-state={desktopDurabilityFor(active ? saveProjection : null)}>
              <summary
                className={saveState.summary}
                aria-live={
                  saveProjection.error || hasConflict || saveProjection.protection === 'failed' || saveProjection.protection === 'other-tab'
                    ? 'off'
                    : saveProjection.save === 'saved' && !saveProjection.dirty && saveProjection.protection === 'protected'
                      ? 'polite'
                      : 'off'
                }
              >
                {saveProtectionLabel(saveProjection, Boolean(pendingSaveForDisplay))}
                {evidencePendingForActive && (
                  <span role="status" className="pg-evidence-pending">
                    {' '}
                    · 根拠を確認中
                  </span>
                )}
              </summary>
              <div className={`pg-save-state-detail ${saveState.detail}`}>
                <p className={saveState.detailText}>
                  この端末:{' '}
                  {saveProjection.protection === 'protected'
                    ? saveProjection.dirty
                      ? '現在の編集をこのブラウザーに記録しました。'
                      : 'この原稿に未保存の変更はありません'
                    : saveProjection.protection === 'pending'
                      ? '現在の編集をこのブラウザーに記録しています。'
                      : saveProjection.protection === 'other-tab'
                        ? '別タブに下書きがあります'
                        : '現在の編集の回復記録を確認できません。画面を開いたままエラーを確認してください。'}
                </p>
                <p className={saveState.detailText}>
                  サーバー:{' '}
                  {hasConflict
                    ? '作品に別の版が保存されています。原稿の比較を確認してください。'
                    : saveProjection.dirty
                      ? '直前に確認した版は作品に保存されています。'
                      : saveProjection.save === 'saved'
                        ? 'PostgreSQLへの保存を確認しました'
                        : '開いた版を表示しています。'}
                </p>
                <p className={saveState.detailText}>
                  確認した版の保存日時{' '}
                  <time dateTime={active.revision.createdAt}>{new Date(active.revision.createdAt).toLocaleString()}</time>
                </p>
                {pendingSaveForDisplay && (
                  <p className={saveState.detailText}>
                    {saveProjection.save === 'failed' ? '今回の保存結果を確認できません。' : '今回の保存結果を確認しています。'}
                    送信後の入力は今回の保存に含まれません。
                    {saveProjection.save === 'failed' &&
                      saveProjection.dirty &&
                      saveProjection.protection === 'protected' &&
                      !hasConflict &&
                      '保存を再試行すると同じ操作の結果を確かめます。'}
                  </p>
                )}
                {saveProjection.save === 'failed' &&
                  !pendingSaveForDisplay &&
                  !hasConflict &&
                  saveProjection.protection !== 'failed' &&
                  saveProjection.protection !== 'other-tab' && (
                    <p className={saveState.detailText}>現在の編集を作品に保存できませんでした。エラーを確認してから再試行してください。</p>
                  )}
                {saveProjection.protection === 'failed' && (
                  <p className={saveState.detailText}>
                    このタブを閉じないでください。下書きの記録に失敗しています。空き容量などを確認し、下書きを再保護してください。
                  </p>
                )}
                {saveProjection.protection === 'protected' && saveProjection.dirty && (
                  <p className={saveState.detailText}>このブラウザーに記録した後続入力は、別端末からはまだ開けません。</p>
                )}
                {saveProjection.explicitSaveRequired && !hasConflict && !pendingSaveForDisplay && (
                  <p className={saveState.detailText}>復旧した下書きを作品に反映するには「今すぐ保存」を選んでください。</p>
                )}
              </div>
            </details>
          </div>
          {saveProjection.error && (
            <div className={`pg-alert ${noticeStyle.alert}`} role="alert">
              <p>{saveFailureText}</p>
              {saveProjection.dirty &&
                (saveProjection.error === 'journal-write-failed' || saveProjection.error === 'journal-quota-exceeded') && (
                  <Button
                    tone="outline"
                    size="control"
                    type="button"
                    data-ux-control="REC-01.A"
                    disabled={saveProjection.protection === 'pending' || sessionBlocked}
                    onClick={() => void retryDraftProtection()}
                  >
                    {saveProjection.protection === 'pending' ? '下書きを再保護中…' : '下書きを再保護'}
                  </Button>
                )}
            </div>
          )}
          {evidenceIssueForActive && (
            <div className={`pg-alert ${noticeStyle.alert}`} role="alert">
              <p>このRevisionの根拠を取得できませんでした。登録状況は未確認です。{evidenceIssueForActive.message}</p>
              <Button
                tone="outline"
                size="control"
                type="button"
                disabled={evidenceIssueForActive.retrying || sessionBlocked}
                onClick={() => void retryEvidence()}
              >
                {evidenceIssueForActive.retrying ? '根拠を再読み込みしています…' : '根拠を再試行'}
              </Button>
            </div>
          )}
          <fieldset className={`pg-editor-actions ${editorStyle.actions}`} aria-label="原稿の操作">
            <legend className={visuallyHidden}>原稿の操作</legend>
            <button
              className={editorStyle.actionButton}
              type="button"
              data-ux-control="WRT-01.A"
              data-ux-control-alias="REC-01.B"
              onClick={() => saveDocument(saveProjection.save === 'failed' && pendingSaveForDisplay ? 'retry' : 'save')}
              disabled={!saveProjection.canSaveManually}
            >
              {saveProjection.save === 'failed' && pendingSaveForDisplay
                ? '保存結果を確認して再試行'
                : saveProjection.save === 'failed'
                  ? '作品への保存を再試行'
                  : '今すぐ保存'}
            </button>
            <button
              className={editorStyle.actionButton}
              type="button"
              data-ux-control="WRT-01.B"
              aria-pressed={reading}
              onClick={() =>
                void protectTransition().then(allowed => {
                  if (!allowed) return;
                  setReading(!reading);
                  if (reading) requestAnimationFrame(() => editorRef.current?.restorePosition(editorPositionRef.current));
                })
              }
            >
              {reading ? '編集へ戻る' : '読む'}
            </button>
            <details className={`pg-editor-command-menu ${editorStyle.menu}`}>
              <summary className={editorStyle.menuSummary}>その他</summary>
              <div className={editorStyle.menuPanel}>
                <button
                  className={editorStyle.actionButton}
                  type="button"
                  onClick={() => {
                    if (!editorRef.current) return;
                    try {
                      const markdown = editorRef.current.readForNavigation();
                      flushSync(() => setPrintSnapshot({ documentId: active.document.id, generation: active.generation, markdown }));
                      window.print();
                    } catch (error) {
                      setPageError(error instanceof Error ? error.message : '変換を確定してください。');
                    }
                  }}
                >
                  印刷
                </button>
                <button
                  className={editorStyle.actionButton}
                  type="button"
                  data-ux-control="WRT-02.A"
                  onClick={() => void loadRevisions()}
                  disabled={saveProjection.dirty || hasConflict}
                >
                  Revision履歴
                </button>
                <button
                  className={editorStyle.actionButton}
                  type="button"
                  data-ux-control="WRT-01.C"
                  onClick={() => void createAnchor()}
                  disabled={
                    saveProjection.dirty ||
                    hasConflict ||
                    saveProjection.save !== 'saved' ||
                    evidencePendingForActive ||
                    Boolean(evidenceIssueForActive)
                  }
                >
                  選択範囲をText Anchorにする
                </button>
              </div>
            </details>
            <details className={`pg-editor-display-menu ${editorStyle.menu}`}>
              <summary className={editorStyle.menuSummary}>表示と書式</summary>
              <div className={editorStyle.menuPanel}>
                <label>
                  組版
                  <Select
                    data-ux-control="WRT-01.D"
                    aria-label="組版プリセット"
                    defaultValue=""
                    onChange={event => {
                      const next = { ...typography, ...typographyPresetValues(event.target.value as TypographyPresetId) };
                      setTypography(next);
                      storeTypographySettings(next);
                    }}
                  >
                    <option value="" disabled>
                      表示設定
                    </option>
                    {Object.entries(TYPOGRAPHY_PRESETS).map(([id, preset]) => (
                      <option key={id} value={id}>
                        {preset.label}
                      </option>
                    ))}
                  </Select>
                </label>
                <label>
                  文字サイズ
                  <TextInput
                    aria-label="原稿の文字サイズ"
                    type="number"
                    min="14"
                    max="24"
                    value={typography.fontSize}
                    onChange={event => {
                      const next = { ...typography, fontSize: Math.max(14, Math.min(24, Number(event.target.value))) };
                      setTypography(next);
                      storeTypographySettings(next);
                    }}
                  />
                </label>
                {reading && (
                  <label>
                    組方向
                    <Select
                      aria-label="組方向"
                      value={readingDirection}
                      onChange={event => setReadingDirection(event.target.value as 'horizontal' | 'vertical')}
                    >
                      <option value="horizontal">横書き</option>
                      <option value="vertical">縦書き</option>
                    </Select>
                  </label>
                )}
                {!reading && (
                  <div className="pg-editor-symbol-menu">
                    {WRITING_SYMBOLS.map(symbol => (
                      <button
                        className={editorStyle.actionButton}
                        key={symbol.id}
                        type="button"
                        aria-label={symbol.ariaLabel}
                        disabled={editorReadOnly}
                        onClick={() => editorRef.current?.insert(symbol.id)}
                      >
                        {symbol.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </details>
          </fieldset>
          <div hidden={reading || (pendingContinue !== undefined && pendingContinue === coordinator.currentSelectionIntent())}>
            <label id="pg-manuscript-label" className={editorColumn.manuscriptLabel} htmlFor="manuscript">
              本文
            </label>
            <ManuscriptInput
              key={active.document.id}
              ref={editorRef}
              style={typographyStyle}
              resolveTerms={resolveTerms}
              termResolutionKey={moduleSnapshot ? snapshotKey(moduleSnapshot) : ''}
              onTermNavigate={handleTermNavigate}
              onCursorPositionChange={(cursorSentenceIndex, scrollTop) => {
                editorPositionRef.current = { cursorSentenceIndex, scrollTop };
                resume.onWritingPosition(active.document.id, cursorSentenceIndex, scrollTop);
              }}
              requestedPosition={!reading && activeContinue?.position.kind === 'writing' ? activeContinue.position : undefined}
              consumeRequestedPosition={consumeWritingContinue}
              onSelectionChange={selection => {
                textSelectionRef.current = selection;
              }}
              value={active.markdown}
              externalTextRevision={active.generation}
              readOnly={editorReadOnly}
              onChange={onEditorChange}
              documentRevision={active.revision.id}
              evidenceState={active.evidence}
              evidenceLoadKey={active.evidenceLoadKey}
              evidenceSourceText={active.revision.markdown}
              evidenceRangeRequest={
                evidenceJump?.positionConfirmed &&
                evidenceJump.projectId === projectId &&
                evidenceJump.documentId === active.document.id &&
                evidenceJump.revisionId === active.revision.id &&
                !saveProjection.dirty &&
                !hasConflict
                  ? evidenceJump
                  : undefined
              }
              onEvidenceRangeResult={handleEvidenceRangeResult}
              onEvidenceChange={evidence => {
                const current = coordinator.readSession();
                if (current?.document.id === active.document.id) coordinator.replaceEvidence(current.document.id, evidence);
              }}
              labelledBy="pg-manuscript-label"
              placeholder="物語の続きを書く"
            />
          </div>
          {reading && (
            <section
              aria-label="原稿の閲覧"
              className={`scene-reading scene-reading-${readingDirection} ${readingStyle.view}`}
              style={typographyStyle}
            >
              <MobileReadingPager
                mode={readingDirection}
                pageIndex={readingPage}
                onPageIndexChange={page => {
                  setReadingPage(page);
                  resume.onReadingPage(active.document.id, page);
                }}
              >
                <TermAwareRubyText
                  className={readingPageClassNames[readingDirection]}
                  text={active.markdown}
                  resolveTerms={resolveTerms}
                  onTermNavigate={handleTermNavigate}
                />
              </MobileReadingPager>
            </section>
          )}
          <p className={`pg-editor-hint ${editorColumn.hint}`}>
            {active.markdown.length}字 · UTF-16差分をRevisionへ保存します。本文を送る前にIndexedDBの回復Journalへ記録します。
          </p>

          {journal && (
            <PersistenceScratch
              key={`${active.document.projectId}:${active.document.id}`}
              projectId={active.document.projectId}
              documentId={active.document.id}
              authorScope={authorScope}
              journal={journal}
              canCreateNote={canCreateDocument}
              registerGuard={registerScratchGuard}
              onSaved={async () => {
                if (projectIdRef.current !== projectId) return;
                setNotice('スクラッチを独立したノートとしてPostgreSQLへ保存しました。');
                try {
                  const result = await api.persistenceDocuments(projectId);
                  if (projectIdRef.current !== projectId) return;
                  setDocuments(result.documents);
                  setOutlineReadyProject(projectId);
                  setOutlineError('');
                } catch (error) {
                  if (projectIdRef.current !== projectId) return;
                  setOutlineReadyProject('');
                  setOutlineError(`ノートは保存済みですが、目次を再取得できませんでした。${error instanceof Error ? error.message : ''}`);
                }
              }}
            />
          )}
          {conflictHead && (
            <section className={`pg-conflict ${conflict.panel}`} aria-labelledby="pg-conflict-title">
              <h3 id="pg-conflict-title">Revision競合</h3>
              <p>ブラウザーDraftのbaseとPostgreSQLの最新版が違います。本文は上書きしていません。</p>
              <div className={`pg-conflict-comparison ${conflict.comparison}`}>
                <div className={conflict.comparisonColumn}>
                  <h4>PostgreSQL最新版</h4>
                  <pre className={conflict.text}>{conflictHead.markdown}</pre>
                </div>
                <div className={conflict.comparisonColumn}>
                  <h4>回復Draft</h4>
                  <pre className={conflict.text}>{active.markdown}</pre>
                </div>
              </div>
              <Button
                tone="outline"
                size="control"
                type="button"
                className={conflict.action}
                data-ux-control="REC-01.C"
                onClick={adoptRecoveredDraft}
              >
                比較後、この回復Draftを最新版へ適用
              </Button>
              <Button
                tone="outline"
                size="control"
                type="button"
                className={conflict.action}
                onClick={() => confirmRevisionChange({ kind: 'discard' })}
              >
                回復Draftを破棄してPostgreSQL最新版を開く
              </Button>
            </section>
          )}

          {showRevisions && (
            <section className={`pg-revisions ${revisionPanel.section}`} aria-label="Revision履歴">
              <h3>Revision履歴</h3>
              {revisions.map(revision => (
                <article key={revision.id} className={revisionPanel.item} data-revision-id={revision.id}>
                  <p>
                    {new Date(revision.createdAt).toLocaleString()} · {revision.id === active.revision.id ? '現在' : '保存済み'}
                  </p>
                  <pre className={conflict.text}>{revision.markdown.slice(0, 700) || '（空の原稿）'}</pre>
                  {revision.id !== active.revision.id && <RevisionDifference previous={revision} current={active.revision} />}
                  {revision.id !== active.revision.id && (
                    <Button
                      tone="outline"
                      size="control"
                      type="button"
                      className={conflict.action}
                      data-ux-control="WRT-02.B"
                      disabled={loading || restoring || saveProjection.dirty}
                      onClick={() => confirmRevisionChange({ kind: 'restore', source: revision })}
                    >
                      このRevisionを新しいRevisionとして復元
                    </Button>
                  )}
                </article>
              ))}
              {revisionPageError && <p role="alert">{revisionPageError}</p>}
              {revisionPageLoading && <p role="status">古いRevision履歴を読み込んでいます。</p>}
              {revisionCursor && (
                <Button
                  tone="outline"
                  size="control"
                  type="button"
                  className={conflict.action}
                  disabled={loading || restoring || revisionPageLoading || saveProjection.dirty || hasConflict}
                  onClick={loadMoreRevisions}
                >
                  さらに古いRevisionを読む
                </Button>
              )}
              {revisionPageError && revisions.length === 0 && (
                <Button
                  tone="outline"
                  size="control"
                  type="button"
                  className={conflict.action}
                  disabled={revisionPageLoading}
                  onClick={() => void loadRevisionPage(undefined, true)}
                >
                  Revision履歴を再試行
                </Button>
              )}
            </section>
          )}
        </section>
      )}
    </main>
  );
  const knowledge = (
    <aside className={`pg-knowledge ${knowledgeStyle.aside}`} aria-label="知識と根拠">
      <section className={knowledgeStyle.panel}>
        <h2 className={knowledgeStyle.heading}>作品内の知識</h2>
        <details className="pg-knowledge-tools">
          <summary className={knowledgeStyle.summary}>知識候補を追加・根拠に指定</summary>
          <form className={knowledgeStyle.form} data-ux-control="KNO-01.B" onSubmit={event => void createKnowledge(event)}>
            <label htmlFor="pg-knowledge-name">Knowledge候補を追加</label>
            <TextInput
              id="pg-knowledge-name"
              value={knowledgeName}
              onChange={event => setKnowledgeName(event.target.value)}
              maxLength={512}
              required
              disabled={knowledgeCreatePending || knowledgeCreateUncertain?.projectId === projectId}
              placeholder="人物・場所・用語"
            />
            <label htmlFor="pg-knowledge-type">種類</label>
            <select
              className={knowledgeStyle.select}
              id="pg-knowledge-type"
              value={knowledgeType}
              onChange={event => setKnowledgeType(event.target.value)}
              disabled={knowledgeCreatePending || knowledgeCreateUncertain?.projectId === projectId}
            >
              <option value="person">人物</option>
              <option value="place">場所</option>
              <option value="event">出来事</option>
              <option value="setting">設定</option>
              <option value="term">用語</option>
            </select>
            <Button tone="outline" size="control" type="submit" disabled={!project || !knowledgeName.trim() || knowledgeCreatePending}>
              {knowledgeCreatePending ? '保存中…' : knowledgeCreateUncertain?.projectId === projectId ? '保存結果を再確認' : '候補を保存'}
            </Button>
          </form>
          <label htmlFor="pg-knowledge-target">Text AnchorのKnowledge先</label>
          <select
            className={knowledgeStyle.select}
            id="pg-knowledge-target"
            value={nodeId}
            onChange={event => {
              const selectedId = event.target.value;
              setNodeId(selectedId);
              setSelectedKnowledgeNode(
                nodes.find(item => item.id === selectedId && item.projectId === projectId) ??
                  (selectedKnowledgeNode?.id === selectedId && selectedKnowledgeNode.projectId === projectId
                    ? selectedKnowledgeNode
                    : null),
              );
            }}
            disabled={nodes.length === 0 && !selectedNode}
          >
            <option value="">Knowledgeを選択</option>
            {selectedNode && !nodes.some(item => item.id === selectedNode.id) && (
              <option value={selectedNode.id}>{selectedNode.name} · 選択中</option>
            )}
            {nodes.map(node => (
              <option key={node.id} value={node.id}>
                {node.name} · {node.status === 'confirmed' ? '確定' : node.status === 'proposed' ? '候補' : '退役'}
              </option>
            ))}
          </select>
        </details>
        {knowledgeCreateError?.projectId === projectId && (
          <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
            {knowledgeCreateError.message}
          </p>
        )}
        <search aria-label="Knowledgeを検索・絞り込み">
          <form className={knowledgeStyle.form} onSubmit={event => event.preventDefault()}>
            <label htmlFor="pg-knowledge-search">名前または別名で検索</label>
            <TextInput
              id="pg-knowledge-search"
              data-ux-control="KNO-01.A"
              type="search"
              maxLength={128}
              value={knowledgeQuery}
              onChange={event => setKnowledgeQuery(event.target.value)}
              placeholder="名前・別名"
            />
            <label htmlFor="pg-knowledge-filter-type">種類で絞り込み</label>
            <select
              className={knowledgeStyle.select}
              id="pg-knowledge-filter-type"
              value={knowledgeTypeFilter}
              onChange={event => setKnowledgeTypeFilter(event.target.value)}
            >
              <option value="">すべての種類</option>
              <option value="person">人物</option>
              <option value="place">場所</option>
              <option value="event">出来事</option>
              <option value="setting">設定</option>
              <option value="term">用語</option>
              {[...new Set(nodes.map(node => node.type))]
                .filter(type => !['person', 'place', 'event', 'setting', 'term'].includes(type))
                .sort()
                .map(type => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
            </select>
            <label htmlFor="pg-knowledge-filter-status">状態で絞り込み</label>
            <select
              className={knowledgeStyle.select}
              id="pg-knowledge-filter-status"
              value={knowledgeStatusFilter}
              onChange={event => setKnowledgeStatusFilter(event.target.value)}
            >
              <option value="">すべての状態</option>
              <option value="confirmed">作者確定</option>
              <option value="proposed">未確認候補</option>
              <option value="retired">退役</option>
            </select>
          </form>
        </search>
        <p role="status" aria-live="polite">
          {knowledgeListLoading
            ? 'Knowledgeを検索しています。'
            : knowledgeListError
              ? `${nodes.length}件取得済み。Knowledgeの取得に失敗しました。`
              : nodes.length === 0 && knowledgeComplete
                ? '該当するKnowledgeはありません。'
                : knowledgeComplete
                  ? `すべての絞り込み結果を取得済み（${nodes.length}件）。`
                  : `${nodes.length}件取得済み。続きがあります。`}
        </p>
        <ul className={`pg-knowledge-list ${knowledgeStyle.list}`}>
          {knowledgeListLoading && nodes.length === 0 && (
            <li className={knowledgeStyle.listItem} role="status">
              Knowledge一覧を読み込んでいます。
            </li>
          )}
          {nodes.map(node => (
            <li className={knowledgeStyle.listItem} key={node.id}>
              <button
                type="button"
                className={`${knowledgeStyle.item} ${node.id === nodeId ? 'is-selected' : ''}`}
                onClick={() => {
                  setNodeId(node.id);
                  setSelectedKnowledgeNode(node);
                }}
              >
                <span>{node.name}</span>
                <small className={knowledgeStyle.meta}>
                  {knowledgeTypeLabel(node.type)} ·{' '}
                  {node.status === 'confirmed' ? '作者確定' : node.status === 'proposed' ? '未確認候補' : '退役'}
                </small>
              </button>
              {node.status === 'proposed' && (
                <Button tone="outline" size="control" type="button" onClick={() => void confirmKnowledge(node)}>
                  内容を確認して確定
                </Button>
              )}
            </li>
          ))}
        </ul>
        {knowledgeNextCursor && (
          <Button tone="outline" size="control" type="button" onClick={() => void loadMoreKnowledge()} disabled={knowledgePageLoading}>
            {knowledgePageLoading ? '読み込み中…' : '続きのKnowledgeを読み込む'}
          </Button>
        )}
        {knowledgeListError && (
          <div className={`pg-alert ${noticeStyle.alert}`} role="alert">
            <p>Knowledge一覧を読み込めませんでした。{knowledgeListError}</p>
            <Button
              tone="outline"
              size="control"
              type="button"
              onClick={() => setKnowledgeListRetryEpoch(value => value + 1)}
              disabled={knowledgeListLoading}
            >
              再試行
            </Button>
          </div>
        )}
        {nodeId &&
          !selectedNode &&
          (selectedNodeError ? (
            <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
              {selectedNodeError}
            </p>
          ) : (
            <p role="status">Knowledge詳細を読み込んでいます。</p>
          ))}
        {selectedNode && knowledgeDraftKey && (
          <KnowledgeContextInspector
            key={knowledgeDraftKey}
            node={selectedNode}
            nodes={nodes}
            draft={knowledgeDrafts[knowledgeDraftKey]}
            onDraftChange={update => {
              setKnowledgeDrafts(current => {
                const previous = current[knowledgeDraftKey] ?? emptyKnowledgeDraft;
                const next = update(previous);
                return next === previous ? current : { ...current, [knowledgeDraftKey]: next };
              });
            }}
            documentId={active?.document.id}
            revisionId={active?.revision.id}
            clean={Boolean(active && !saveProjection.dirty && !hasConflict && saveProjection.save === 'saved')}
            selectedEvidenceId={selectedEvidenceId ?? ''}
            evidenceLoadKey={(active?.evidenceLoadKey ?? 0) + nativeReviewEpoch}
            onOpenEvidence={item => void openNodeEvidence(item)}
            onDataChanged={refreshKnowledgeBrowse}
            onNodeUpdate={updated => {
              setSelectedKnowledgeNode(updated);
              refreshKnowledgeBrowse();
            }}
            onMerge={(target, _source) => {
              setSelectedKnowledgeNode(target);
              setNodeId(target.id);
              refreshKnowledgeBrowse();
              setNotice('Knowledgeを統合しました。');
            }}
          />
        )}
        {selectedNode && (
          <section className={knowledgeStyle.nested} aria-label="Knowledgeの根拠">
            <h3>{selectedNode.name}の根拠</h3>
            {nodeEvidenceError && <p role="alert">{nodeEvidenceError}</p>}
            {!nodeEvidenceError && selectedNodeEvidence === null && <p role="status">根拠を読み込んでいます。</p>}
            {selectedNodeEvidence?.length === 0 && <p>このKnowledgeにリンクされた根拠はありません。</p>}
            <ul className={`pg-node-evidence-list ${knowledgeStyle.list}`}>
              {selectedNodeEvidence?.map(item => {
                const { anchor, quote } = item;
                const link = item.mentions.find(({ link }) => link.nodeId === selectedNode.id)?.link;
                const title = documents.find(document => document.id === anchor.documentId)?.title;
                const status =
                  anchor.status === 'confirmed'
                    ? '確認済みの根拠'
                    : anchor.status === 'orphaned'
                      ? '本文から削除'
                      : anchor.status === 'needs_review'
                        ? '位置の再確認が必要'
                        : '確認待ち';
                return (
                  <li className={knowledgeStyle.listItem} key={anchor.id}>
                    <button className={knowledgeStyle.item} type="button" disabled={!title} onClick={() => void openNodeEvidence(item)}>
                      <span>{title ?? '文書不明'}</span>
                      <q className={knowledgeStyle.quote}>{quote || '引用なし'}</q>
                      <small className={knowledgeStyle.meta}>
                        {link?.status === 'confirmed' ? '確定リンク' : '候補リンク'} · {status}
                      </small>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </section>
      <section className={knowledgeStyle.panel} aria-busy={evidencePendingForActive}>
        <h2 className={knowledgeStyle.heading}>本文の根拠</h2>
        {!active && <p>文書を開くと、この作品の知識と根拠を利用できます。</p>}
        {evidencePendingForActive && <p>Text Anchorを読み込んでいます。</p>}
        {!evidencePendingForActive && evidenceIssueForActive && (
          <div className={`pg-alert ${noticeStyle.alert}`}>
            <p>Text Anchorを取得できませんでした。{evidenceIssueForActive.message}</p>
            <Button tone="outline" size="control" type="button" disabled={sessionBlocked} onClick={() => void retryEvidence()}>
              Text Anchorを再試行
            </Button>
          </div>
        )}
        {active && !evidencePendingForActive && !evidenceIssueForActive && active.evidence.anchors.length === 0 && (
          <p>このRevisionにText Anchorはありません。本文で範囲を選び、作成してください。</p>
        )}
        {active && active.evidence.anchors.length > 0 && (
          <ul className={`pg-evidence-list ${knowledgeStyle.list}`}>
            {active.evidence.anchors.map(anchor => (
              <li className={knowledgeStyle.listItem} key={anchor.id}>
                <button
                  type="button"
                  className={`${knowledgeStyle.item} ${selectedEvidenceId === anchor.id ? 'is-selected' : ''}`}
                  onClick={() => setSelectedEvidenceId(anchor.id)}
                >
                  <q className={knowledgeStyle.quote}>{anchor.quote || '引用位置を確認できません'}</q>
                  <small className={knowledgeStyle.meta}>
                    {anchor.status === 'current'
                      ? '現在のRevision'
                      : anchor.status === 'proposed'
                        ? '確認待ち'
                        : anchor.status === 'needs_review'
                          ? '再確認が必要'
                          : anchor.status === 'orphaned'
                            ? '本文から削除'
                            : 'Revision不一致'}
                  </small>
                </button>
                {(anchor.targets ?? (anchor.target ? [anchor.target] : [])).map(target => (
                  <p className={knowledgeStyle.paragraph} key={target.id}>
                    確定先: {target.label}{' '}
                    <Button tone="outline" size="control" type="button" onClick={() => setNodeId(target.id)}>
                      Knowledgeの根拠を表示
                    </Button>
                  </p>
                ))}
                {anchor.candidates?.map(candidate => (
                  <p className={knowledgeStyle.paragraph} key={candidate.id}>
                    候補: {candidate.label}
                  </p>
                ))}
                {anchor.status === 'current' && selectedNode && (
                  <div className={`pg-link-actions ${linkActions.row}`}>
                    <Button tone="outline" size="inline" type="button" onClick={() => void linkKnowledge(anchor.id, 'proposed')}>
                      候補としてリンク
                    </Button>
                    <Button
                      tone="outline"
                      size="inline"
                      type="button"
                      data-ux-control="KNO-02.B"
                      disabled={selectedNode.status !== 'confirmed'}
                      onClick={() => void linkKnowledge(anchor.id, 'confirmed')}
                    >
                      Knowledgeリンクを確定
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
  const panels: WorkspacePanel[] = [
    { id: 'outline', title: '作品と構成', render: () => library },
    {
      id: 'editor',
      title: '原稿',
      preserveContainer: editorPortalContainer ?? undefined,
      preserveParkingRef: editorPortalParkingRef,
      render: () => editor,
    },
    { id: 'inspector', title: '知識と根拠', render: () => knowledge },
  ];
  const readCurrentEditor = (): BrowserEditorDocument | null => {
    const current = coordinator.readSession();
    const read = moduleReadRef.current;
    if (
      !current ||
      !read ||
      !moduleSnapshot ||
      snapshotKey(read.snapshot) !== snapshotKey(moduleSnapshot) ||
      read.snapshot.projectId !== current.document.projectId ||
      projectIdRef.current !== current.document.projectId ||
      coordinator.isSessionBlocked()
    )
      return null;
    const documentPath = `documents/${current.document.id}.md`;
    if (read.document?.path !== documentPath || read.document.revision !== current.revision.sha256) return null;
    return {
      sceneId: current.document.id,
      documentPath,
      documentRevision: current.revision.id,
      sceneRevision: current.revision.id,
      text: current.markdown,
      snapshot: read.snapshot,
      baseSnapshot: read.snapshot,
      baseSceneRevision: current.revision.id,
    };
  };
  const modulePanels = availableModulePanels({
    items: workspaceContributions(contributions, modules),
    contributions,
    modules,
    projectId,
    authorScope,
    snapshot: moduleSnapshot,
    journal,
    refresh: refreshModules,
    onProposalStored: () => {
      void refreshModules();
    },
    readCurrentEditor,
    onNativeChangeSetProposed: (proposedProjectId, changeSetId) => {
      if (projectIdRef.current === proposedProjectId && !coordinator.isSessionBlocked()) {
        setNativeReviewRequest({ projectId: proposedProjectId, changeSetId });
      }
    },
    navigateDocument: navigateReference,
  });
  panels.push(
    {
      id: 'review',
      title: '提案レビュー',
      render: () => (
        <>
          {moduleError && <p role="alert">{moduleError}</p>}
          <NativeChangeSetReview
            key={projectId}
            projectId={projectId}
            showCoreReviews={Boolean(journalError)}
            requestedChangeSetId={nativeReviewRequest?.projectId === projectId ? nativeReviewRequest.changeSetId : undefined}
            onApplied={refreshAfterNativeApply}
            onOpenSource={(anchor, quote) => openNodeEvidence({ anchor, quote })}
          />
          {journal && (
            <ProposalReview
              projectId={projectId}
              authorScope={authorScope}
              journal={journal}
              proposals={proposals}
              onChange={() => {
                void refreshModules();
              }}
              onStatus={message => setNotice(message)}
            />
          )}
        </>
      ),
    },
    ...modulePanels,
  );
  return (
    <div className={workspaceRoot}>
      <div className="pg-preserved-editor-parking" hidden inert aria-hidden="true" ref={attachEditorPortalParking} />
      {editorPortalContainer ? createPortal(editor, editorPortalContainer) : null}
      {active &&
        !sessionBlocked &&
        createPortal(
          <article className="print-view pg-print-document" style={typographyStyle}>
            <h1>{active.document.title}</h1>
            <div className="pg-print-manuscript">
              {printSnapshot?.documentId === active.document.id && printSnapshot.generation === active.generation
                ? printSnapshot.markdown
                : active.markdown}
            </div>
          </article>,
          document.body,
        )}
      <DesktopShell
        header={
          <>
            <h1 className={visuallyHidden}>Database workspace</h1>
            <JobInbox />
            <ThemeControl
              mode={theme}
              placement="header"
              error={themeError}
              onChange={next => {
                setTheme(next);
                applyThemeMode(next);
                try {
                  persistThemeMode(next);
                  setThemeError('');
                } catch {
                  setThemeError('外観設定をこのブラウザーへ保存できませんでした。');
                }
              }}
            />
            <Button
              type="button"
              tone="chrome"
              size="dense"
              onClick={() =>
                void protectTransition().then(allowed => {
                  if (allowed) onSignOut();
                })
              }
            >
              ログアウト
            </Button>
          </>
        }
        documentTitle={active?.document.title}
        documentContext={writingContext}
        status={loading && <p role="status">PostgreSQLの状態を読み込んでいます。</p>}
        workspaceScope={`postgres:${authorScope}`}
        panels={panels}
        requestedPanel={requestedPanel}
        beforeLayoutChange={protectTransition}
      />
    </div>
  );
}
