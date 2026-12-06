import type { BrowserEditorDocument } from '@codexia/contracts';
import { snapshotKey } from '@codexia/contracts';
import type { ChangeSet, DocumentRevision, EvidenceId, KnowledgeNodeId, RevisionId } from '@codexia/persistence-contracts';
import { useSelector } from '@xstate/react';
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { api } from '../api';
import type { AuthoringEvent } from '../application/authoring-coordinator';
import { parseApplicationLocation } from '../application/navigation';
import { selectPersistenceSaveProjection } from '../application/persistence-save-machine';
import type { ActiveDocument as PersistenceActiveDocument } from '../application/persistence-save-state';
import { shouldProtectBeforeUnload } from '../application/unload-protection';
import { JobInbox } from '../components/JobInbox';
import { ThemeControl } from '../components/ThemeControl';
import { workspaceContributions } from '../contributions/catalog';
import { ProposalReview } from '../contributions/ProposalReview';
import type { DocumentEvidenceState } from '../editor/evidence';
import type { EvidenceRangeRequest, ManuscriptCaret, ManuscriptInputHandle, ManuscriptPosition } from '../editor/ManuscriptInput';
import type { EditorTermSpan } from '../editor/terms';
import { loadTypographySettings } from '../editor/typography';
import { loadWritingResume } from '../resume/continueCandidates';
import { useRecentActivityResume } from '../resume/useRecentActivityResume';
import { DesktopShell } from '../shells/desktop/DesktopShell';
import { BrowserJournal } from '../storage/journal';
import { editorTypographyVars, readerMaxWidth, readerTypographyVars } from '../styles.css';
import { applyThemeMode, loadThemeMode, persistThemeMode } from '../theme';
import { Button } from '../ui/Button';
import { visuallyHidden } from '../ui/visually-hidden.css';
import type { WorkspaceCommands, WorkspacePanel, WorkspacePanelRequest } from '../workspace/contracts';
import { availableModulePanels } from './AvailableModulePanels';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { extractMarkdownHeadings } from './markdownOutline';
import { NativeChangeSetReview } from './NativeChangeSetReview';
import {
  buildDocumentOutline,
  buildOutlineTreeItems,
  documentMoveTargets,
  filterDocumentOutline,
  findOutlineNode,
  findOutlineTreeItem,
  firstOutlineNodeId,
  outlineAncestors,
} from './outline-projection';
import { PersistenceScratch, type ScratchGuard } from './PersistenceScratch';
import { root as workspaceRoot } from './PersistenceWorkspace.css';
import { ConflictPanel } from './panels/ConflictPanel';
import { EditorActions } from './panels/EditorActions';
import { EditorColumn, ManuscriptSection } from './panels/EditorColumn';
import { EditorNotices } from './panels/EditorNotices';
import { EvidenceSection, KnowledgePanel, KnowledgeSection, type NodeEvidenceTarget } from './panels/KnowledgePanel';
import { LibraryPanel } from './panels/LibraryPanel';
import { type ContinuePosition, type ContinueRequest, type EvidenceJump, ManuscriptView } from './panels/ManuscriptView';
import { OutlinePanelSection } from './panels/OutlinePanelSection';
import { RevisionConfirmationDialog } from './panels/RevisionConfirmationDialog';
import { RevisionHistoryPanel } from './panels/RevisionHistoryPanel';
import { navigationBlockMessage, saveErrorMessage } from './saveMessages';
import { workspaceSelectionPath, writeWorkspaceSelection } from './selection';
import {
  selectWorkspaceSaveProjection,
  useActiveHeadings,
  useActiveStructure,
  workspaceSaveProjectionEqual,
} from './useAuthoringProjection';
import { useDocumentEvidence } from './useDocumentEvidence';
import { useDocumentStructure } from './useDocumentStructure';
import { useKnowledge, visibleNodeEvidence } from './useKnowledge';
import { useModules } from './useModules';
import { useOutline } from './useOutline';
import { useProjectLibrary } from './useProjectLibrary';
import { useRevisionHistory } from './useRevisionHistory';
import { useWorkCreation } from './useWorkCreation';
import { useWorkTransfer } from './useWorkTransfer';

type ActiveDocument = PersistenceActiveDocument<DocumentEvidenceState>;

type RevisionChange = { kind: 'discard' } | { kind: 'restore'; source: DocumentRevision };
type RevisionConfirmation = RevisionChange & { current: ActiveDocument };

function inlineVarName(variable: `var(--${string})`): `--${string}` {
  return variable.slice(4, -1) as `--${string}`;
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
  const uniqueElementId = useId();
  const mode = 'desktop';
  const authorScope = coordinator.authorScope;
  const textSelectionRef = useRef<{ from: number; to: number; text: string } | null>(null);
  const pageWasHiddenRef = useRef(false);
  const [reading, setReading] = useState(false);
  // The text of a print request. The print document exists only from the request until the print dialog closes.
  const [printSnapshot, setPrintSnapshot] = useState<{ documentId: string; markdown: string } | null>(null);
  const [readingDirection, setReadingDirection] = useState<'horizontal' | 'vertical'>('horizontal');
  const [typography, setTypography] = useState(loadTypographySettings);
  const editorPositionRef = useRef<() => ManuscriptCaret>(() => ({ cursorSentenceIndex: null, scrollTop: 0 }));
  const [theme, setTheme] = useState(loadThemeMode);
  const [themeError, setThemeError] = useState('');
  const [journal, setJournal] = useState<BrowserJournal | null>(null);
  const [journalError, setJournalError] = useState('');
  const [explicitRouteDocumentId, setExplicitRouteDocumentId] = useState(() => {
    const route = parseApplicationLocation(window.location.href);
    return route?.mode === mode ? (route.resource?.sceneId ?? '') : '';
  });
  const [projectId, setProjectId] = useState(() => coordinator.selection()?.projectId ?? '');
  const [nativeReviewRequest, setNativeReviewRequest] = useState<{ projectId: string; changeSetId: string }>();
  // The project an asynchronous result is applied for, compared after an await. It follows the committed project.
  const projectIdRef = useRef(projectId);
  useLayoutEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);
  const [documentId, setDocumentId] = useState('');
  const [evidenceJump, setEvidenceJump] = useState<EvidenceJump>();
  // The open document as the coordinator projects it. The coordinator's session is the only writer; text typed
  // since the last projection is read with `coordinator.readSession()`.
  // Typed text and the evidence that follows it are read by the components that show them (`useActiveText`).
  const active = useActiveStructure(coordinator);
  const activeHeadings = useActiveHeadings(coordinator);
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
  // A continue request travels from the selection command to the event that opens the document; it is never read while
  // rendering. Once the document is open it is applied: a reading position sets the view, a writing position waits
  // in `writingContinue` for the editor to take it.
  const continueRequestRef = useRef<ContinueRequest | undefined>(undefined);
  const [writingContinue, setWritingContinue] = useState<ContinueRequest>();
  const [pendingContinue, setPendingContinue] = useState<number>();
  const workspaceCommands = useRef<WorkspaceCommands>(null);
  const requestPanel = useCallback((request: WorkspacePanelRequest): void => workspaceCommands.current?.revealPanel(request), []);
  const [pageError, setPageError] = useState('');
  const [notice, setNotice] = useState('');
  const [renameTitle, setRenameTitle] = useState('');
  const [orderRank, setOrderRank] = useState(0);
  const [moveParent, setMoveParent] = useState('');
  const [selectedEvidenceId, setSelectedEvidenceId] = useState('');

  const library = useProjectLibrary(
    coordinator,
    { projectId, sessionBlocked },
    {
      onSuggested: (suggested, source) => {
        if (source === 'deep-link') setProjectId(suggested);
        else setProjectId(current => current || suggested);
      },
    },
  );
  const { projects, reload: reloadProject } = library;
  const outline = useOutline(
    coordinator,
    { projectId, sessionBlocked, selectedDocumentId: documentId },
    {
      onStart: (startedProjectId, changed) => {
        if (!startedProjectId) {
          setDocumentId('');
          closeActiveDocument();
          return;
        }
        setPageError('');
        if (changed) closeActiveDocument();
      },
      onLoaded: (loadedProjectId, loaded) => {
        const openDocumentId =
          coordinator.readSession()?.document.projectId === loadedProjectId ? coordinator.readSession()?.document.id : null;
        const stored = coordinator.selection();
        setDocumentId(current => {
          if (current && (current === openDocumentId || loaded.some(item => item.id === current))) return current;
          if (explicitRouteDocumentId && loadedProjectId === stored?.projectId && explicitRouteDocumentId === stored.documentId)
            return explicitRouteDocumentId;
          return loaded.find(item => loadedProjectId === stored?.projectId && item.id === stored.documentId)?.id ?? loaded[0]?.id ?? '';
        });
      },
    },
  );
  const { documents, readyProject: outlineReadyProject, error: outlineError } = outline;
  const resume = useRecentActivityResume({
    binding: projectId
      ? { projectId, authorScope, projectScopeKey: projectId, documentId, viewTarget: reading ? 'reading' : 'writing' }
      : null,
    enabled: Boolean(projectId),
  });
  const project = projects.find(candidate => candidate.id === projectId) ?? null;
  const documentEvidence = useDocumentEvidence(
    coordinator,
    active ? { projectId: active.document.projectId, documentId: active.document.id } : null,
    sessionBlocked,
  );
  const { reload: reloadEvidence } = documentEvidence;
  const revisionHistory = useRevisionHistory(coordinator, project?.id ?? '', sessionBlocked);
  const moduleFeature = useModules(coordinator, journal, {
    projectId,
    authorScope,
    documentId: active?.document.id,
    revisionId: active?.revision.id,
    sessionBlocked,
  });
  const { modules, contributions, proposals, refresh: refreshModules, snapshot: moduleSnapshot } = moduleFeature;
  const knowledge = useKnowledge(
    coordinator,
    { authorScope, projectId, projectReady: Boolean(project), sessionBlocked },
    { revisionId: active?.revision.id, evidenceLoadKey: active?.evidenceLoadKey ?? 0 },
    { notice: setNotice },
  );
  const { selectedNode } = knowledge;
  const selectedNodeEvidence =
    selectedNode && knowledge.linkedEvidence ? visibleNodeEvidence(knowledge.linkedEvidence, selectedNode.id) : null;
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
  const filteredDocumentOutline = useMemo(
    () => filterDocumentOutline(documentOutline, outline.view.query),
    [documentOutline, outline.view.query],
  );
  const zoomNode = useMemo(
    () => (outline.view.zoomRoot ? findOutlineNode(documentOutline, outline.view.zoomRoot) : null),
    [documentOutline, outline.view.zoomRoot],
  );
  const zoomResults = useMemo(
    () => (zoomNode ? filterDocumentOutline([zoomNode], outline.view.query) : []),
    [zoomNode, outline.view.query],
  );
  const visibleDocumentOutline = zoomNode ? zoomResults : filteredDocumentOutline;
  const outlineTreeItems = useMemo(
    () => buildOutlineTreeItems(visibleDocumentOutline, active?.document.projectId === projectId ? active : null, activeHeadings),
    [visibleDocumentOutline, active?.document.id, active?.document.projectId, activeHeadings, projectId],
  );
  const outlineFocusId =
    findOutlineTreeItem(outlineTreeItems, outline.view.focusedId)?.id ??
    findOutlineTreeItem(outlineTreeItems, documentId)?.id ??
    firstOutlineNodeId(visibleDocumentOutline);
  const zoomAncestors = outline.view.zoomRoot ? (outlineAncestors(documentOutline, outline.view.zoomRoot) ?? []) : [];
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
  const openCreation = useCallback(
    (kind: 'project' | 'document') => {
      requestPanel({
        id: 'outline',
        getFocusTarget: panel => {
          const selector = kind === 'project' ? '.pg-library-create' : '.pg-library-create-document';
          const details = panel.querySelector<HTMLDetailsElement>(selector);
          if (!details) return undefined;
          details.open = true;
          return details.querySelector<HTMLInputElement>('input') ?? undefined;
        },
      });
    },
    [requestPanel],
  );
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
  const saveProjection = useSelector(coordinator.actor, selectWorkspaceSaveProjection, workspaceSaveProjectionEqual);
  const readSaveProjection = coordinator.readProjection;
  const _unsettledText = coordinator.hasUnsettledText;
  const closeActiveDocument = useCallback(() => {
    textSelectionRef.current = null;
    coordinator.closeDocument();
  }, [coordinator]);
  const restoring = saveProjection.exclusive === 'restore';
  const legacyImportBusy = saveProjection.exclusive === 'legacy-import';
  // What the coordinator can observe of the editor and protect before a transition. It is bound while mounted.
  useEffect(() => {
    coordinator.bindView({
      isComposing: () => editorRef.current?.isComposing() ?? false,
      readForNavigation: () => editorRef.current?.readForNavigation(),
      protectScratch: async () => {
        await scratchGuardRef.current?.protect();
      },
      flushResume: () => resume.flush(),
      settle: () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())),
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
    // The resume feature flushes its own position when the page is hidden; here only the return is observed.
    const onPageHide = () => {
      pageWasHiddenRef.current = true;
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!pageWasHiddenRef.current && !event.persisted) return;
      pageWasHiddenRef.current = false;
      revalidateAfterReturn();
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
  }, [coordinator]);

  const refreshAfterNativeApply = useCallback(
    (changeSet: ChangeSet) => {
      const appliedProjectId = projectId;
      if (projectIdRef.current !== appliedProjectId) return;
      if (changeSet.operations.some(({ type }) => type === 'document.update' || type === 'document.create' || type === 'document.delete')) {
        outline.refresh();
      }
      knowledge.refresh();
      void refreshModules();
      const captured = coordinator.readSession();
      if (captured?.document.projectId === appliedProjectId) {
        void reloadEvidence();
      }
      reloadProject(appliedProjectId).catch((error: unknown) => {
        setNotice(
          error instanceof Error
            ? `適用後の作品状態を再読み込みできませんでした。${error.message}`
            : '適用後の作品状態を再読み込みできませんでした。',
        );
      });
    },
    [outline.refresh, reloadEvidence, reloadProject, projectId, refreshModules, knowledge.refresh],
  );

  // The view side of the coordinator's events. `document-opened` is raised synchronously in the step that applied
  // the document, so the route, the notice and the reading position follow the session before anything else runs.
  const applyContinueRequest = useCallback((request: ContinueRequest): void => {
    if (request.position.kind === 'reading') {
      continueRequestRef.current = undefined;
      setReading(true);
    } else {
      setReading(false);
      setWritingContinue(request);
    }
  }, []);
  const onCoordinatorEvent = useEffectEvent((event: AuthoringEvent) => {
    switch (event.type) {
      case 'revalidation-requested':
        revalidateAll();
        return;
      case 'save-failure-reported':
        setSaveFailureDetail({ identity: event.identity, message: event.message });
        return;
      case 'document-read-started':
        revisionHistory.reset();
        setPageError('');
        return;
      case 'document-opened': {
        const { projectId: openedProjectId, documentId: openedDocumentId, revision } = event;
        if (!event.sameDocument) textSelectionRef.current = null;
        setNotice('');
        documentEvidence.documentOpened(
          { projectId: openedProjectId, documentId: openedDocumentId, revisionId: revision.id },
          event.sameDocument,
        );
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
        if (requested && position) applyContinueRequest(requested);
        setEvidenceJump(undefined);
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
        return;
      }
    }
  });
  useEffect(() => coordinator.onEvent(event => onCoordinatorEvent(event)), [coordinator]);

  // The print document is removed when the print dialog closes.
  useEffect(() => {
    if (!printSnapshot) return;
    const clear = () => setPrintSnapshot(null);
    window.addEventListener('afterprint', clear);
    return () => window.removeEventListener('afterprint', clear);
  }, [printSnapshot]);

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

  // The open document is read again when its key changes, not when an unrelated list (the works' next page) is replaced.
  // A returning page or a coordinator request asks for the same read through `revalidateAll`.
  const projectKnown = projects.some(item => item.id === projectId);
  const headSyncable =
    !sessionBlocked && Boolean(journal) && projectKnown && Boolean(projectId) && Boolean(documentId) && !explicitRouteDocumentUnavailable;
  const headControllerRef = useRef<AbortController | null>(null);
  const syncActiveDocument = useCallback((): void => {
    headControllerRef.current?.abort();
    headControllerRef.current = null;
    if (!headSyncable) return;
    const controller = new AbortController();
    headControllerRef.current = controller;
    const current = coordinator.readSession();
    if (current?.document.id === documentId && current.document.projectId === projectId) {
      void revalidateActiveDocument(controller.signal);
    } else {
      void reopenDocument(documentId);
    }
  }, [coordinator, documentId, headSyncable, projectId, reopenDocument, revalidateActiveDocument]);
  const syncOnKeyChange = useEffectEvent(syncActiveDocument);
  useEffect(() => {
    if (!headSyncable) return;
    syncOnKeyChange();
    return () => {
      headControllerRef.current?.abort();
      headControllerRef.current = null;
    };
  }, [coordinator, documentId, explicitRouteDocumentUnavailable, journal, projectId, projectKnown, sessionBlocked, headSyncable]);

  // The page returned or the open document was revalidated: every read that follows the page's freshness is
  // requested directly, in the order the screen shows them, instead of through a counter that effects would notice.
  const revalidateAll = useCallback((): void => {
    library.revalidate();
    outline.refresh();
    moduleFeature.revalidate();
    knowledge.revalidate();
    syncActiveDocument();
  }, [knowledge.revalidate, library.revalidate, moduleFeature.revalidate, outline.refresh, syncActiveDocument]);
  const revalidateAfterReturn = useEffectEvent(revalidateAll);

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

  const transfer = useWorkTransfer(
    coordinator,
    { projectId, documentId, project },
    { protectTransition, setPageError, upsertProject: library.upsert, closeActiveDocument, commitSelection, setDocumentId, setProjectId },
  );
  const creation = useWorkCreation(
    { project, documents, canCreateDocument, projectIdRef },
    {
      protectTransition,
      setPageError,
      commitSelection,
      setProjectId,
      setDocumentId,
      upsertProject: library.upsert,
      readOutline: outline.read,
    },
  );
  const loading = outline.loading || creation.busy || loadingDocument;

  const beginSelection = useCallback(() => {
    const intent = coordinator.beginSelection();
    continueRequestRef.current = undefined;
    setWritingContinue(undefined);
    setPendingContinue(undefined);
    setEvidenceJump(undefined);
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
      // A document that was already open raises no opening event: the request is applied here.
      const requested = continueRequestRef.current;
      if (alreadyOpen && result.opened && result.current && requested?.intent === intent) applyContinueRequest(requested);
      if (result.opened && position && result.current) requestPanel({ id: 'editor' });
      return result.opened && result.current;
    },
    [applyContinueRequest, beginSelection, coordinator, documentId, projectId],
  );

  const consumeWritingContinue = useCallback(
    (position: ManuscriptPosition) => {
      const request = writingContinue;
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
      setWritingContinue(undefined);
      return true;
    },
    [coordinator, writingContinue],
  );

  const beforeLegacyImport = useCallback(async (): Promise<void> => {
    const prepared = await coordinator.prepareLegacyImport(projectId);
    if (prepared.ok) return;
    switch (prepared.reason) {
      case 'journal-unavailable':
        throw new Error(journalError || '回復Journalが利用できません。');
      case 'not-protected': {
        const message = prepared.blocked ? navigationBlockMessage(prepared.blocked) : '';
        if (message) setPageError(message);
        throw new Error('現在の原稿を回復Journalへ保護できませんでした。');
      }
      case 'no-document':
        throw new Error('先に移行先のPostgreSQL文書を開いてください。');
      case 'unsettled':
        throw new Error('現在の原稿に未保存または競合中の変更があります。PostgreSQLへ保存してから旧Draftを取り込んでください。');
      case 'editor-not-synced':
        throw new Error('現在の入力が画面状態へ反映されていません。原稿を保護してから再試行してください。');
    }
  }, [coordinator, journalError, projectId]);

  const importLegacyDraft = useCallback(
    async (markdown: string): Promise<void> => {
      const result = await coordinator.importLegacyDraft(markdown, { projectId, documentId });
      switch (result.kind) {
        case 'same':
          return;
        case 'imported':
          setNotice(
            result.dirty
              ? '旧DraftをIndexedDB回復Journalへ取り込みました。PostgreSQLへ保存します。'
              : '旧DraftとPostgreSQLの原稿は同じ内容でした。',
          );
          return;
        case 'changed-after-preview':
          throw new Error('プレビュー後に移行先の文書またはRevisionが変わりました。元Draftは保持しています。');
        case 'edited-during-import':
          throw new Error('取り込み中に原稿が変更されました。元Draftは保持しています。');
        case 'protection-failed':
          throw new Error(
            result.error === 'other-tab'
              ? '別タブに新しい回復Draftがあります。元Draftは保持しています。'
              : `${result.error ? saveErrorMessage(result.error) : '旧Draftを回復Journalへ保護できませんでした。'}元Draftは保持しています。`,
          );
      }
    },
    [coordinator, documentId, projectId],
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
          if (opened) {
            setExplicitRouteDocumentId(nextDocumentId);
            outline.refresh();
          } else updateRouteSelection(coordinator.selection(), true);
        });
        return;
      }
      const intent = beginSelection();
      if (nextProjectId === projectId && nextDocumentId === documentId) return;
      void (async () => {
        const result = await coordinator.transitionTo({ intent, selection: target });
        if (!coordinator.isSelectionCurrent(intent)) return;
        if (!result.transitioned) {
          const message = result.blocked ? navigationBlockMessage(result.blocked) : '';
          if (message) setPageError(message);
          updateRouteSelection(projectId ? { projectId, documentId } : null, true);
          return;
        }
        setExplicitRouteDocumentId(nextDocumentId);
        outline.refresh();
        if (target) persistSelectionSafely(authorScope, target);
        textSelectionRef.current = null;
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

  const editStructure = useDocumentStructure(
    coordinator,
    { projectId, documents, projectIdRef },
    { protectTransition, setPageError, closeActiveDocument, commitSelection, setDocumentId, outline, refreshModules },
  );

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
      await documentEvidence.reload();
      setSelectedEvidenceId(created.anchor.id);
      setNotice(`Text Anchorを保存しました: ${created.quote}`);
      requestPanel({ id: 'inspector' });
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'Text Anchorを保存できませんでした。');
    }
  }

  async function linkKnowledge(anchorId: string, status: 'proposed' | 'confirmed'): Promise<void> {
    if (!project || !active || !selectedNode) return;
    try {
      await api.savePersistenceMention(project.id, active.document.id, anchorId, {
        nodeId: selectedNode.id as KnowledgeNodeId,
        status,
      });
      await documentEvidence.reload();
      setNotice(status === 'confirmed' ? 'Knowledge参照を作者確認済みとして保存しました。' : 'Knowledge参照候補を保存しました。');
    } catch (error) {
      setPageError(error instanceof Error ? error.message : 'Knowledge参照を保存できませんでした。');
    }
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
    else void adoptDatabaseRevision();
  }

  async function restoreRevision(source: DocumentRevision): Promise<void> {
    if (!project) return;
    setPageError('');
    const result = await coordinator.restoreRevision(source);
    switch (result.kind) {
      case 'restored':
        setNotice('選んだRevisionを新しいPostgreSQL Revisionとして復元しました。');
        revisionHistory.reset();
        return;
      case 'reload':
        if (result.newerHead) setNotice('復元は保存済みです。その後に更新された最新版を読み込みます。');
        revalidateAll();
        return;
      case 'failed':
        if (result.phase === 'conflict-readback')
          setPageError(result.error instanceof Error ? result.error.message : '競合した最新Revisionを確認できませんでした。');
        else {
          setPageError('Revisionの復元結果を確認できませんでした。最新の履歴を再確認してください。');
          revalidateAll();
        }
        return;
      case 'refused': {
        const message = result.blocked ? navigationBlockMessage(result.blocked) : '';
        if (message) setPageError(message);
        return;
      }
      case 'conflict':
      case 'dropped':
        return;
    }
  }

  async function adoptDatabaseRevision(): Promise<void> {
    if (!project) return;
    const result = await coordinator.adoptDatabaseRevision();
    switch (result.kind) {
      case 'adopted':
        setNotice('PostgreSQLの最新版を開きました。回復Draftは明示的に破棄しました。');
        return;
      case 'other-tab':
        setPageError('別タブに新しい回復記録があるため、破棄しませんでした。まずそのタブの保存状態を確認してください。');
        return;
      case 'failed':
        setPageError(result.error instanceof Error ? result.error.message : 'PostgreSQLの最新版を開けませんでした。');
        return;
      case 'refused':
      case 'dropped':
        return;
    }
  }

  function adoptRecoveredDraft(): void {
    if (!coordinator.adoptRecoveredDraft()) return;
    setNotice('最新Revisionを基準に下書きを保護します。作品へ反映するには「今すぐ保存」を選んでください。');
  }

  const selectProject = async (nextProjectId: string): Promise<void> => {
    if (nextProjectId === projectId) return;
    const intent = beginSelection();
    const next = { projectId: nextProjectId, documentId: '' };
    const result = await coordinator.transitionTo({ intent, selection: next });
    if (result.blocked) {
      const message = navigationBlockMessage(result.blocked);
      if (message) setPageError(message);
    }
    if (!result.transitioned) return;
    persistSelectionSafely(authorScope, next);
    updateRouteSelection(next, false);
    textSelectionRef.current = null;
    setDocumentId('');
    setProjectId(nextProjectId);
    outline.view.reset();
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
      requestPanel({ id: 'editor' });
    },
    [coordinator, documents, moduleSnapshot, projectId, requestPanel, selectDocument],
  );
  const handleEvidenceRangeResult = useCallback((request: EvidenceRangeRequest, revealed: boolean) => {
    setEvidenceJump(current => (current === request ? undefined : current));
    setNotice(
      revealed ? '現在のRevisionの根拠箇所を選択しました。' : '原稿またはRevisionが変わっているため、根拠の位置は再確認してください。',
    );
  }, []);

  async function openNodeEvidence(item: NodeEvidenceTarget): Promise<void> {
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
    requestPanel({ id: 'editor' });
    // An evidence whose position is not confirmed is reported here; a request is made only for one that can be revealed.
    if (!(anchor.status === 'confirmed' && anchor.toUtf16 > anchor.fromUtf16 && Boolean(quote))) {
      setNotice('現在位置が未確定の根拠です。本文の位置を再確認してください。');
      return;
    }
    setEvidenceJump({
      projectId: project.id,
      documentId: anchor.documentId,
      revisionId: anchor.revisionId,
      from: anchor.fromUtf16,
      to: anchor.toUtf16,
      quote,
      positionConfirmed: true,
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
    [inlineVarName(editorTypographyVars.fontSize)]: `${typography.fontSize}px`,
    [inlineVarName(editorTypographyVars.lineHeight)]: String(typography.lineHeight),
    [inlineVarName(editorTypographyVars.letterSpacing)]: `${typography.letterSpacing}em`,
    [inlineVarName(editorTypographyVars.fontFamily)]: editorFontFamily,
    [inlineVarName(readerTypographyVars.fontSize)]: `${typography.fontSize}px`,
    [inlineVarName(readerTypographyVars.lineHeight)]: String(typography.lineHeight),
    [inlineVarName(readerTypographyVars.letterSpacing)]: `${typography.letterSpacing}em`,
    [inlineVarName(readerTypographyVars.fontFamily)]: editorFontFamily,
    [inlineVarName(readerMaxWidth)]: `${typography.maxWidth}px`,
  } as CSSProperties;

  /** An outline heading is revealed in the open editor, or in the reading view after it returns to editing. */
  const revealHeading = (targetDocumentId: string, offset: number): void => {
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
    requestPanel({ id: 'editor' });
  };
  /** A print request carries the text of the editor as it is now; an unconfirmed conversion refuses it. */
  const requestPrint = (): void => {
    if (!editorRef.current || !active) return;
    try {
      const markdown = editorRef.current.readForNavigation();
      flushSync(() => setPrintSnapshot({ documentId: active.document.id, markdown }));
      window.print();
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '変換を確定してください。');
    }
  };
  const reportCursorPosition = (reportedDocumentId: string, read: () => ManuscriptCaret): void => {
    editorPositionRef.current = read;
    resume.onWritingPosition(reportedDocumentId, read);
  };
  const libraryPanel = (
    <LibraryPanel
      idPrefix={uniqueElementId}
      projectId={projectId}
      project={project}
      library={library}
      loading={loading}
      creation={creation}
      transfer={transfer}
      selectProject={selectProject}
    >
      {project !== null && (
        <OutlinePanelSection
          idPrefix={uniqueElementId}
          project={project}
          loading={loading}
          authorScope={authorScope}
          projectId={projectId}
          documentId={documentId}
          reading={reading}
          documents={documents}
          outline={outline}
          outlineError={outlineError}
          zoomAncestors={zoomAncestors}
          zoomNode={zoomNode}
          outlineTreeItems={outlineTreeItems}
          outlineFocusId={outlineFocusId}
          resume={resume}
          active={active}
          hasJournal={journal !== null}
          canCreateDocument={canCreateDocument}
          creation={creation}
          structureForm={{
            renameTitle,
            setRenameTitle,
            moveParent,
            setMoveParent,
            orderRank,
            setOrderRank,
            moveTargets,
            moveTargetAvailable,
          }}
          selectDocument={selectDocument}
          revealHeading={revealHeading}
          editStructure={editStructure}
          beforeLegacyImport={beforeLegacyImport}
          importLegacyDraft={importLegacyDraft}
        />
      )}
    </LibraryPanel>
  );
  const hasConflict = saveProjection.conflictRevisionId !== undefined;
  // The comparison view needs the conflicting head's body, and only for the conflict the machine holds.
  const conflictHead =
    active && saveProjection.conflictRevisionId && active.remoteHead?.id === saveProjection.conflictRevisionId ? active.remoteHead : null;
  const editorReadOnly =
    Boolean(journalError) || legacyImportBusy || restoring || sessionBlocked || saveProjection.protection === 'other-tab';
  const editor = (
    <EditorColumn>
      <RevisionConfirmationDialog
        dialogRef={revisionDialogRef}
        titleId={revisionDialogTitle}
        kind={revisionConfirmation?.kind}
        onFinish={finishRevisionConfirmation}
      />
      <EditorNotices
        pageError={pageError}
        libraryError={library.error}
        notice={notice}
        journalError={journalError}
        project={project}
        projectId={projectId}
        projectCount={projects.length}
        libraryPageReady={library.pageReady}
        libraryPageLoading={library.pageLoading}
        openDocumentMissingFromOutline={openDocumentMissingFromOutline}
        missingExplicitRouteDocument={missingExplicitRouteDocument}
        outlineReadyProject={outlineReadyProject}
        documents={documents}
        hasActiveDocument={active !== null}
        canCreateDocument={canCreateDocument}
        openCreation={openCreation}
      />
      {active && (
        <ManuscriptSection
          coordinator={coordinator}
          active={active}
          reading={reading}
          writingContext={writingContext}
          documentEvidence={documentEvidence}
          saveFailureDetail={saveFailureDetail}
          sessionBlocked={sessionBlocked}
          retryDraftProtection={retryDraftProtection}
        >
          <EditorActions
            coordinator={coordinator}
            reading={reading}
            setReading={setReading}
            protectTransition={protectTransition}
            editorRef={editorRef}
            editorPositionRef={editorPositionRef}
            saveDocument={saveDocument}
            requestPrint={requestPrint}
            createAnchor={createAnchor}
            saveProjection={saveProjection}
            hasConflict={hasConflict}
            documentEvidence={documentEvidence}
            revisionHistory={revisionHistory}
            typography={typography}
            setTypography={setTypography}
            readingDirection={readingDirection}
            setReadingDirection={setReadingDirection}
            editorReadOnly={editorReadOnly}
          />
          <ManuscriptView
            idPrefix={uniqueElementId}
            coordinator={coordinator}
            active={active}
            projectId={projectId}
            reading={reading}
            readingDirection={readingDirection}
            hideEditor={pendingContinue !== undefined && pendingContinue === coordinator.currentSelectionIntent()}
            typographyStyle={typographyStyle}
            editorRef={editorRef}
            resolveTerms={resolveTerms}
            moduleSnapshot={moduleSnapshot}
            onTermNavigate={handleTermNavigate}
            onCursorPositionChange={reportCursorPosition}
            writingContinue={writingContinue}
            consumeWritingContinue={consumeWritingContinue}
            onSelectionChange={selection => {
              textSelectionRef.current = selection;
            }}
            editorReadOnly={editorReadOnly}
            onEditorChange={onEditorChange}
            evidenceJump={evidenceJump}
            evidenceJumpBlocked={saveProjection.dirty || hasConflict}
            onEvidenceRangeResult={handleEvidenceRangeResult}
          />
          {journal !== null && (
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
                await outline.read(projectId, { failurePrefix: 'ノートは保存済みですが、目次を再取得できませんでした。', apply: true });
              }}
            />
          )}
          {conflictHead !== null && (
            <ConflictPanel
              idPrefix={uniqueElementId}
              coordinator={coordinator}
              head={conflictHead}
              adoptRecoveredDraft={adoptRecoveredDraft}
              discardRecoveredDraft={() => confirmRevisionChange({ kind: 'discard' })}
            />
          )}
          {Boolean(revisionHistory.open) && (
            <RevisionHistoryPanel
              history={revisionHistory}
              current={active.revision}
              busy={loading}
              restoring={restoring}
              dirty={saveProjection.dirty}
              hasConflict={hasConflict}
              requestRestore={source => confirmRevisionChange({ kind: 'restore', source })}
            />
          )}
        </ManuscriptSection>
      )}
    </EditorColumn>
  );
  const knowledgePanel = (
    <KnowledgePanel>
      <KnowledgeSection
        idPrefix={uniqueElementId}
        project={project}
        projectId={projectId}
        knowledge={knowledge}
        selectedNodeEvidence={selectedNodeEvidence}
        documents={documents}
        outlineReadyProject={outlineReadyProject}
        outlineError={outlineError}
        active={active}
        saveProjection={saveProjection}
        hasConflict={hasConflict}
        selectedEvidenceId={selectedEvidenceId}
        openNodeEvidence={openNodeEvidence}
      />
      <EvidenceSection
        coordinator={coordinator}
        active={active}
        selectedNode={selectedNode}
        documentEvidence={documentEvidence}
        sessionBlocked={sessionBlocked}
        selectedEvidenceId={selectedEvidenceId}
        setSelectedEvidenceId={setSelectedEvidenceId}
        knowledge={knowledge}
        linkKnowledge={linkKnowledge}
      />
    </KnowledgePanel>
  );
  const panels: WorkspacePanel[] = [
    { id: 'outline', title: '作品と構成', render: () => libraryPanel },
    {
      id: 'editor',
      title: '原稿',
      preserveContainer: editorPortalContainer ?? undefined,
      preserveParkingRef: editorPortalParkingRef,
      render: () => editor,
    },
    { id: 'inspector', title: '知識と根拠', render: () => knowledgePanel },
  ];
  const readCurrentEditor = (): BrowserEditorDocument | null => {
    const current = coordinator.readSession();
    const read = moduleFeature.read;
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
          {Boolean(moduleFeature.error) && <p role="alert">{moduleFeature.error}</p>}
          <NativeChangeSetReview
            key={projectId}
            projectId={projectId}
            showCoreReviews={Boolean(journalError)}
            requestedChangeSetId={nativeReviewRequest?.projectId === projectId ? nativeReviewRequest.changeSetId : undefined}
            onApplied={refreshAfterNativeApply}
            onOpenSource={(anchor, quote) => openNodeEvidence({ anchor, quote })}
          />
          {journal !== null && (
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
        printSnapshot?.documentId === active.document.id &&
        createPortal(
          // biome-ignore lint/style/noInlineStyles: Printed manuscript typography comes from runtime author settings.
          <article className="print-view pg-print-document" style={typographyStyle}>
            <h1>{active.document.title}</h1>
            <div className="pg-print-manuscript">{printSnapshot.markdown}</div>
          </article>,
          document.body,
        )}
      <DesktopShell
        header={
          <>
            <h1 className={visuallyHidden}>Database workspace</h1>
            <JobInbox sessionBlocked={sessionBlocked} />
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
        commands={workspaceCommands}
        beforeLayoutChange={protectTransition}
      />
    </div>
  );
}
