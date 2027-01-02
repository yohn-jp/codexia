import type {
  BrowserEditorDocument,
  BrowserModuleContext,
  BrowserSelectionRevisionRequest,
  DocumentReferenceOptions,
  SubjectReference,
} from '@codexia/contracts';
import { snapshotKey } from '@codexia/contracts';
import { NATIVE_DOCUMENT_PATH } from '@codexia/contracts/manuscript';
import type { ChangeSet, DocumentRevisionSummary, Document as ProjectDocument } from '@codexia/persistence-contracts';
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
import { helpPath, LIBRARY_PATH, parseApplicationLocation } from '../application/navigation';
import { selectPersistenceSaveProjection } from '../application/persistence-save-machine';
import type { ActiveDocument as PersistenceActiveDocument } from '../application/persistence-save-state';
import { shouldProtectBeforeUnload } from '../application/unload-protection';
import { JobInbox } from '../components/JobInbox';
import { ThemeControl, useThemeSetting } from '../components/ThemeControl';
import { workspaceContributions } from '../contributions/catalog';
import { DriveSyncDocumentStatus } from '../drive-sync/DriveSyncDocumentStatus';
import type { EvidenceRangeRequest, ManuscriptInputHandle } from '../editor/ManuscriptInput';
import type { SelectionAction } from '../editor/MarkupCommands';
import { loadTypographySettings } from '../editor/typography';
import { loadWritingResume, type WritingResumePosition } from '../resume/continueCandidates';
import { useSessionPrincipal, useWorkAccess } from '../session-access';
import type { SecurityDialogHandle } from '../settings/IdentityManagementPanel';
import { DesktopShell } from '../shells/desktop/DesktopShell';
import { editorTypographyVars, readerMaxWidth, readerTypographyVars } from '../styles.css';
import { themeVars } from '../theme.css';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { type CommandCandidate, createCommandGate } from '../ui/command-contract';
import { visuallyHidden } from '../ui/visually-hidden.css';
import type { WorkspaceCommands, WorkspacePanel, WorkspacePanelRequest } from '../workspace/contracts';
import { panelGroupLabels } from '../workspace/labels';
import { availableModulePanels } from './AvailableModulePanels';
import { readWorkspaceEvidence, type WorkspaceAuthoringCoordinator } from './authoring-composition';
import { authoringMenu } from './command-menu';
import { revealableEvidence } from './evidence-source';
import { persistenceLabels } from './labels';
import { extractMarkdownHeadings } from './markdownOutline';
import { NativeChangeSetReview } from './NativeChangeSetReview';
import { refreshAfterReview } from './native-review-refresh';
import {
  buildDocumentOutline,
  buildOutlineTreeItems,
  documentPlaceNames,
  documentScopeOptions,
  filterDocumentOutline,
  findOutlineNode,
  findOutlineTreeItem,
  firstOutlineNodeId,
  outlineAncestors,
} from './outline-projection';
import { actionButton } from './PersistenceEditor.css';
import { PersistenceScratch, type ScratchGuard } from './PersistenceScratch';
import { root as workspaceRoot } from './PersistenceWorkspace.css';
import { ConflictPanel } from './panels/ConflictPanel';
import { EditorActions } from './panels/EditorActions';
import { EditorColumn, ManuscriptSection } from './panels/EditorColumn';
import { EditorNotices } from './panels/EditorNotices';
import { EvidenceSection, KnowledgePanel, KnowledgeSection, type NodeEvidenceTarget, type StorySurface } from './panels/KnowledgePanel';
import { LibraryPanel, type LibraryPanelHandle } from './panels/LibraryPanel';
import { type EvidenceJump, ManuscriptView } from './panels/ManuscriptView';
import { type OutlinePanelHandle, OutlinePanelSection } from './panels/OutlinePanelSection';
import { RevisionConfirmationDialog } from './panels/RevisionConfirmationDialog';
import { RevisionHistoryPanel } from './panels/RevisionHistoryPanel';
import { VocabularyPanel, VocabularySaveDialog } from './panels/VocabularyPanel';
import { PROFILE_DESCRIPTION, profileLabel } from './profile-label';
import { ChangeSetWorkspace } from './proposals/ChangeSetWorkspace';
import * as changeSetStyles from './proposals/ChangeSetWorkspace.css';
import { operationSubjects } from './proposals/change-set-subjects';
import type { DiffView } from './proposals/DocumentDiff';
import { ProposalMarker, ProposalReadStatus, type SubjectMarkerMount, SubjectProposalsProvider } from './proposals/SubjectProposals';
import { useChangeSetWorkspaceRoute } from './proposals/useChangeSetWorkspaceRoute';
import { usePendingProposals } from './proposals/usePendingProposals';
import { ManualSaveButton, SaveStateDisclosure } from './SaveStateDisclosure';
import type { WorkspaceEvidence } from './saved-evidence';
import { navigationBlockMessage } from './saveMessages';
import type { SubjectTab } from './subject/subject';
import { useSubjectHub } from './subject/useSubjectHub';
import { useWorkspaceJournal } from './use-workspace-journal';
import { useWorkspaceSelection } from './use-workspace-selection';
import {
  selectWorkspaceSaveProjection,
  useActiveHeadings,
  useActiveStructure,
  workspaceSaveProjectionEqual,
} from './useAuthoringProjection';
import { useDocumentEvidence } from './useDocumentEvidence';
import { useDocumentStructure } from './useDocumentStructure';
import { useDocumentSync } from './useDocumentSync';
import { useKnowledge, visibleNodeEvidence } from './useKnowledge';
import { useKnowledgeBrowse } from './useKnowledgeBrowse';
import { useManuscriptNavigation } from './useManuscriptNavigation';
import { useManuscriptPrint } from './useManuscriptPrint';
import { useModules } from './useModules';
import { useNativeReview } from './useNativeReview';
import { useOutline } from './useOutline';
import { useProjectLibrary } from './useProjectLibrary';
import { useReadingDictionary } from './useReadingDictionary';
import { useRevisionHistory } from './useRevisionHistory';
import { useVocabulary, vocabularyDraft } from './useVocabulary';
import { useWorkCreation } from './useWorkCreation';

type ActiveDocument = PersistenceActiveDocument<WorkspaceEvidence>;

type RevisionChange = { kind: 'discard' } | { kind: 'restore'; source: DocumentRevisionSummary };
type RevisionConfirmation = RevisionChange & { current: ActiveDocument };

const EVIDENCE_POSITION_STALE = '原稿またはRevisionが変わっているため、根拠の位置は再確認してください。';

function inlineVarName(variable: `var(--${string})`): `--${string}` {
  return variable.slice(4, -1) as `--${string}`;
}

export function PersistenceWorkspace({
  coordinator,
  onSignOut,
  onLeaveWork,
  sessionBlocked = false,
}: {
  /** The Authoring Coordinator of this author scope. Created and disposed by the Composition Root. */
  coordinator: WorkspaceAuthoringCoordinator;
  onSignOut: () => void;
  /** The screen may show another address; the manuscript is already protected and closed. */
  onLeaveWork: (workPath: string) => void;
  sessionBlocked?: boolean;
}) {
  const uniqueElementId = useId();
  const mode = 'desktop';
  const authorScope = coordinator.authorScope;
  const textSelectionRef = useRef<{ from: number; to: number; text: string } | null>(null);
  const pageWasHiddenRef = useRef(false);
  const [typography, setTypography] = useState(loadTypographySettings);

  const { theme, themeError, changeTheme } = useThemeSetting();
  const [explicitRouteDocumentId, setExplicitRouteDocumentId] = useState(() => {
    const route = parseApplicationLocation(window.location.href);
    return route?.mode === mode ? (route.resource?.sceneId ?? '') : '';
  });
  const [projectId, setProjectId] = useState(() => coordinator.selection()?.projectId ?? '');
  const [nativeReviewRequest, setNativeReviewRequest] = useState<{
    projectId: string;
    changeSetId: string;
    sequence: number;
    returnTo?: { subject: SubjectReference; tab: SubjectTab; authorScope: string };
  }>();
  const [markerMounts, setMarkerMounts] = useState<readonly SubjectMarkerMount[]>([]);
  const mountProposalMarker = useCallback((element: HTMLElement, target: { path: string; label: string }) => {
    const mount: SubjectMarkerMount = { element, subject: { kind: 'story-artifact', id: target.path }, label: target.label };
    setMarkerMounts(previous => [...previous, mount]);
    return () => setMarkerMounts(previous => previous.filter(item => item !== mount));
  }, []);
  const proposalsNearSubject = usePendingProposals(projectId, !sessionBlocked);
  const changesRoute = useChangeSetWorkspaceRoute();
  const [diffView, setDiffView] = useState<DiffView>('inline');
  // 対象の画面へ移ったときの、戻り先の選択。作業画面は隠したまま保持する。
  const [reviewReturn, setReviewReturn] = useState<{ projectId: string; changeSetId: string; operation: number | null }>();
  const reviewReturnRef = useRef(reviewReturn);
  useLayoutEffect(() => {
    reviewReturnRef.current = reviewReturn;
  }, [reviewReturn]);
  // The project an asynchronous result is applied for, compared after an await. It follows the committed project.
  const currentCommands = useRef<() => readonly CommandCandidate[]>(() => []);
  const securityDialog = useRef<SecurityDialogHandle>(null);
  const principal = useSessionPrincipal();
  const commandGate = useMemo(() => createCommandGate(() => currentCommands.current()), []);
  const projectIdRef = useRef(projectId);
  useLayoutEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);
  const [documentId, setDocumentId] = useState('');
  const [evidenceJump, setEvidenceJump] = useState<EvidenceJump>();
  const [referenceOrigin, setReferenceOrigin] = useState<{
    projectId: string;
    documentId: string;
    position: WritingResumePosition | null;
  }>();
  // Counts documents opened in place of another, so a scroll offset of an earlier visit is not reused.
  const [manuscriptVisit, setManuscriptVisit] = useState(0);
  // The open document as the coordinator projects it. The coordinator's session is the only writer; text typed
  // since the last projection is read with `coordinator.readSession()`.
  // Typed text and the evidence that follows it are read by the components that show them (`useActiveText`).
  const active = useActiveStructure(coordinator);
  const hasWriter = useSyncExternalStore(coordinator.subscribe, coordinator.canWriteDocument);
  const activeHeadings = useActiveHeadings(coordinator);
  const loadingDocument = useSyncExternalStore(coordinator.subscribe, coordinator.getLoadingDocument);
  const [revisionConfirmation, setRevisionConfirmation] = useState<RevisionConfirmation | null>(null);
  const revisionDialogRef = useRef<HTMLDialogElement>(null);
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
  const workspaceCommands = useRef<WorkspaceCommands>(null);
  const requestPanel = useCallback((request: WorkspacePanelRequest) => workspaceCommands.current?.revealPanel(request), []);
  const [pageError, setPageError] = useState('');
  const [notice, setNotice] = useState('');
  // A notice about a recovered draft or an unconfirmed save asks for a decision, so it is not replaced.
  const reportPositionMismatch = () => setNotice(current => current || '原稿が変わったため、再開位置を復元できません。');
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
  const {
    reading,
    readingRef,
    setReading,
    readingDirection,
    setReadingDirection,
    resume,
    toggleReading,
    protectTransition,
    reportCursorPosition,
    beginSelection,
    selectDocument,
    documentOpened,
    hideEditor,
    writingContinue,
    consumeWritingContinue,
  } = useManuscriptNavigation(coordinator, {
    projectId,
    documentId,
    projectIdRef,
    editorRef,
    setPageError,
    onPositionMismatch: reportPositionMismatch,
    setEvidenceJump,
    requestPanel,
  });
  const { reflectSelection, commitSelection, selectProject, navigateAway } = useWorkspaceSelection({
    mode,
    authorScope,
    coordinator,
    projectId,
    setProjectId,
    documentId,
    setDocumentId,
    textSelectionRef,
    setExplicitRouteDocumentId,
    beginSelection,
    selectDocument,
    setPageError,
    setReading,
    refreshOutline: outline.refresh,
    resetOutline: () => outline.view.reset(),
    onLeaveWork,
  });
  const goHome = useCallback(() => void navigateAway(LIBRARY_PATH), [navigateAway]);
  const project = projects.find(candidate => candidate.id === projectId) ?? null;
  const documentEvidence = useDocumentEvidence(
    coordinator,
    active
      ? {
          projectId: active.document.projectId,
          documentId: active.document.id,
          revisionId: active.revision.id,
          saved: active.savedEvidence,
        }
      : null,
    sessionBlocked,
    readWorkspaceEvidence,
  );
  const { reload: reloadEvidence } = documentEvidence;
  const revisionHistory = useRevisionHistory(coordinator, project?.id ?? '', sessionBlocked);
  const { journal, journalError, retryJournal, journalRecoverable } = useWorkspaceJournal(coordinator);
  const moduleFeature = useModules(coordinator, {
    projectId,
    authorScope,
    documentId: active?.document.id,
    revisionId: active?.revision.id,
    sessionBlocked,
  });
  const { modules, contributions, refresh: refreshModules, snapshot: moduleSnapshot } = moduleFeature;
  const availableContributions = workspaceContributions(contributions, modules);
  const moduleProfileLabel = profileLabel(modules);
  const readingDictionary = useReadingDictionary({
    projectId,
    authorScope,
    sessionBlocked,
    modules,
    moduleError: moduleFeature.error,
    projectVersion: moduleSnapshot?.projectVersion,
  });
  const knowledgeBrowse = useKnowledgeBrowse(coordinator, projectId, sessionBlocked);
  const knowledge = useKnowledge(
    coordinator,
    { authorScope, projectId, projectReady: Boolean(project), sessionBlocked },
    { revisionId: active?.revision.id, evidenceLoadKey: active?.evidenceLoadKey ?? 0 },
    { notice: setNotice },
    knowledgeBrowse,
  );
  const { selectedNode } = knowledge;
  const hub = useSubjectHub(projectId, knowledge);
  // The Story entity the author asked to edit; a new object is a new request.
  const [entityRequest, setEntityRequest] = useState<{ projectId: string; entityId: string }>();
  const [selectionRevision, setSelectionRevision] = useState<{ projectId: string; request: BrowserSelectionRevisionRequest }>();
  const consumeSelectionRevision = useCallback((request: BrowserSelectionRevisionRequest) => {
    setSelectionRevision(current => (current?.request === request ? undefined : current));
  }, []);
  // The reference document of the manuscript term that opened the subject, kept for that subject only.
  const [termTarget, setTermTarget] = useState<{ projectId: string; nodeId: string; path: string }>();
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
  const { canWrite, canPropose, canApprove } = useWorkAccess(projectId);
  const canCreateDocument = canWrite && outlineReadyProject === projectId && !!projectId && documents.length < 999;
  const documentOutline = useMemo(() => buildDocumentOutline(documents), [documents]);
  // Only the open project's list names documents; a list still held for another project names none.
  const documentNames = useMemo(() => documentPlaceNames(documents.filter(item => item.projectId === projectId)), [documents, projectId]);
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
    // Outline ancestors run from the root; the trail reads work, volume, chapter.
    return (project ? [project.title] : []).concat((ancestors ?? []).map(ancestor => ancestor.title)).join(' / ');
  }, [activeDocument, documentOutline, outlineReadyProject, project]);
  const libraryHandle = useRef<LibraryPanelHandle>(null);
  const outlineHandle = useRef<OutlinePanelHandle>(null);
  const openCreation = useCallback(() => {
    requestPanel({ id: 'outline', getFocusTarget: () => outlineHandle.current?.openCreation() });
  }, [requestPanel]);
  // Display-only wording of the last failed save. Whether a save failed is the machine's fact.
  const [saveFailureDetail, setSaveFailureDetail] = useState<{
    identity: { projectId: string; documentId: string };
    message: string;
  } | null>(null);
  // The coordinator is the only owner of the editor session and of the save machine, which alone decides save,
  // recovery, conflict and transition protection. This component sends commands and reads projections.
  const saveProjection = useSelector(coordinator.actor, selectWorkspaceSaveProjection, workspaceSaveProjectionEqual);
  const closeActiveDocument = useCallback(() => {
    textSelectionRef.current = null;
    coordinator.closeDocument();
  }, [coordinator]);
  const restoring = saveProjection.exclusive === 'restore';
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

  // The view side of the coordinator's events. `document-opened` is raised synchronously in the step that applied
  // the document, so the route, the notice and the reading position follow the session before anything else runs.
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
        // A new session may have identical text and the same CodeMirror instance.
        editorRef.current?.closeWorkCompletion();
        const { projectId: openedProjectId, documentId: openedDocumentId, revision } = event;
        if (!event.sameDocument) {
          textSelectionRef.current = null;
          // A reload of the open document keeps the result the author was just told.
          setNotice('');
          setManuscriptVisit(visit => visit + 1);
        }
        documentEvidence.documentOpened(
          { projectId: openedProjectId, documentId: openedDocumentId, revisionId: revision.id },
          event.sameDocument,
        );
        reflectSelection({ projectId: openedProjectId, documentId: openedDocumentId }, event.replaceRoute);
        setDocumentId(openedDocumentId);
        documentOpened(event);
        setEvidenceJump(undefined);
        if (event.recovery === 'stale-draft')
          setNotice('ブラウザーに保存された下書きのbase Revisionが変わっています。比較してから、どちらを使うか選んでください。');
        if (event.recovery === 'pending-save') setNotice('応答が失われた可能性のある保存操作を照合しています。');
        return;
      }
    }
  });
  useEffect(() => coordinator.onEvent(event => onCoordinatorEvent(event)), [coordinator]);

  const { printSnapshot, requestPrint } = useManuscriptPrint(editorRef, active?.document.id, setPageError);

  const retryDraftProtection = useCallback((): void => {
    const current = coordinator.readSession();
    if (!current) return;
    coordinator.retryProtection({ projectId: current.document.projectId, documentId: current.document.id });
  }, [coordinator]);

  const syncActiveDocument = useDocumentSync(coordinator, {
    projectId,
    documentId,
    projectIdRef,
    projectKnown: project !== null,
    sessionBlocked,
    journal,
    explicitRouteDocumentUnavailable,
    setPageError,
  });

  // The page returned or the open document was revalidated: every read that follows the page's freshness is
  // requested directly, in the order the screen shows them, instead of through a counter that effects would notice.
  const revalidateAll = useCallback((): void => {
    library.revalidate();
    outline.refresh();
    moduleFeature.revalidate();
    knowledge.revalidate();
    syncActiveDocument();
    proposalsNearSubject.refresh();
  }, [
    knowledge.revalidate,
    library.revalidate,
    moduleFeature.revalidate,
    outline.refresh,
    proposalsNearSubject.refresh,
    syncActiveDocument,
  ]);
  const revalidateAfterReturn = useEffectEvent(revalidateAll);

  const refreshAfterNativeApply = useCallback(
    (changeSet: ChangeSet) => {
      if (projectIdRef.current !== projectId) return;
      proposalsNearSubject.refresh();
      refreshAfterReview(changeSet, {
        projectId,
        documentId,
        readDocument: () => coordinator.readSession()?.document,
        refreshOutline: outline.refresh,
        refreshKnowledge: knowledge.refresh,
        refreshModules,
        syncActiveDocument,
        reloadEvidence,
        reloadProject,
        notify: setNotice,
      });
    },
    [
      coordinator,
      documentId,
      outline.refresh,
      proposalsNearSubject.refresh,
      reloadEvidence,
      reloadProject,
      projectId,
      refreshModules,
      knowledge.refresh,
      syncActiveDocument,
    ],
  );

  // The machine still owns save admission and receipt. Both UI surfaces request this same event.
  function saveCommand() {
    const current = coordinator.readSession();
    const projection = coordinator.readProjection();
    const retry = projection.save === 'failed' && projection.operationPending;
    const identity = { projectId: current?.document.projectId ?? '', documentId: current?.document.id ?? '' };
    const capture = coordinator.capture();
    return commandGate.bind({
      id: retry ? 'REC-01.B' : 'WRT-01.A',
      scope: { authorScope, ...identity, revisionId: current?.revision.id ?? '', generation: current?.generation ?? -1 },
      args: { action: retry ? 'retry' : 'save' },
      label: retry ? '保存結果を確認して再試行' : projection.save === 'failed' ? '作品への保存を再試行' : '今すぐ保存',
      isCurrent: () => {
        const live = coordinator.readSession();
        return (
          capture.isCurrent() &&
          !!current &&
          live?.document.id === identity.documentId &&
          live.document.projectId === identity.projectId &&
          live.revision.id === current.revision.id &&
          live.generation === current.generation
        );
      },
      blocked: () =>
        coordinator.getSnapshot().can({ type: 'SAVE.MANUAL', identity }) &&
        (!retry || coordinator.getSnapshot().can({ type: 'SAVE.RETRY', identity }))
          ? null
          : '現在の保存状態では操作できません。',
      request: () => (retry ? coordinator.retrySave(identity) : coordinator.saveManually(identity)),
    });
  }

  const creation = useWorkCreation(
    coordinator,
    { project, canCreateDocument, documents, projectIdRef },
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

  const editStructure = useDocumentStructure(
    coordinator,
    { projectId, documents, projectIdRef },
    { protectTransition, setPageError, closeActiveDocument, commitSelection, setDocumentId, outline, refreshModules },
  );

  function readAnchorSelection() {
    const current = coordinator.readSession();
    const editorSelection = editorRef.current?.getSelection();
    const rememberedSelection = textSelectionRef.current;
    const selection =
      editorSelection ??
      (rememberedSelection && current?.markdown.slice(rememberedSelection.from, rememberedSelection.to) === rememberedSelection.text
        ? rememberedSelection
        : null);
    return selection;
  }

  async function createAnchor(selection: NonNullable<ReturnType<typeof readAnchorSelection>>): Promise<boolean | 'cancelled'> {
    const source = coordinator.readSession();
    const capture = coordinator.capture();
    const intent = coordinator.currentSelectionIntent();
    if (!source) return false;
    const created = await documentEvidence.createAnchor(selection);
    const live = coordinator.readSession();
    // The old document's write may have committed, but its receipt cannot open a new
    // document's Inspector or overwrite the new scope's success/error disclosure.
    if (
      !capture.isCurrent() ||
      coordinator.currentSelectionIntent() !== intent ||
      projectIdRef.current !== source.document.projectId ||
      live?.document.id !== source.document.id ||
      live.document.projectId !== source.document.projectId ||
      live.revision.id !== source.revision.id ||
      live.generation !== source.generation
    )
      return 'cancelled';
    switch (created.kind) {
      case 'created':
        setSelectedEvidenceId(created.anchorId);
        setNotice(`本文の根拠を保存しました: ${created.quote}`);
        requestPanel({ id: 'inspector' });
        return true;
      case 'unsaved':
        setNotice('本文の根拠を作るには、先に本文をPostgreSQLへ保存してください。');
        return false;
      case 'failed':
        setPageError(created.error instanceof Error ? created.error.message : '本文の根拠を保存できませんでした。');
        return false;
      case 'no-document':
        return false;
    }
  }

  const nativeReview = useNativeReview(projectId, {
    onSettled: proposalsNearSubject.refresh,
    onApplied: refreshAfterNativeApply,
  });
  const vocabulary = useVocabulary(projectId, refreshAfterNativeApply);

  const [vocabularyDialog, setVocabularyDialog] = useState<{ projectId: string; documentId?: string; returnToEditor: boolean }>();
  const canRegisterExpression = canPropose && canApprove && !sessionBlocked;
  useLayoutEffect(() => {
    setVocabularyDialog(undefined);
    setSelectionRevision(undefined);
  }, [projectId, active?.document.id, sessionBlocked, canRegisterExpression]);

  function openVocabulary(rating: 'like' | 'avoid' | '' = '', fromSelection = true): void {
    if (!projectId || !canRegisterExpression || vocabulary.busy || coordinator.isSessionBlocked()) return;
    const current = coordinator.readSession();
    const selection = editorRef.current?.getSelection();
    if (fromSelection) {
      if (!current || current.document.projectId !== projectId || !selection?.text.trim() || editorRef.current?.isComposing()) return;
      vocabulary.start({
        ...vocabularyDraft(selection, {
          documentId: current.document.id,
          revisionId: current.revision.id,
          title: current.document.title,
          kind: current.document.kind,
          unsaved: saveProjection.dirty || hasConflict || current.markdown !== current.revision.markdown,
        }),
        rating,
      });
    } else vocabulary.start({ expression: '', rating: '', memo: '' });
    setVocabularyDialog({ projectId, documentId: current?.document.id, returnToEditor: fromSelection });
  }
  function requestSelectedRevision(): void {
    const current = readCurrentEditor();
    if (coordinator.isSessionBlocked() || editorRef.current?.isComposing()) return;
    if (!current?.selectedText?.trim()) {
      setNotice('現在の原稿と選択範囲を確認できません。場面を開き直すか、もう一度本文を選択してください。');
      return;
    }
    const request = { sceneId: current.sceneId, documentRevision: current.documentRevision, selectedText: current.selectedText };
    requestPanel({
      id: 'module:assistant.context',
      getFocusTarget: panel => {
        if (projectIdRef.current === projectId && !coordinator.isSessionBlocked()) setSelectionRevision({ projectId, request });
        return panel;
      },
    });
  }

  async function linkKnowledge(anchorId: string, status: 'proposed' | 'confirmed'): Promise<void> {
    if (!selectedNode) return;
    const linked = await documentEvidence.linkMention(anchorId, selectedNode.id, status);
    if (linked.kind === 'linked') {
      setNotice(status === 'confirmed' ? '知識参照を作者確認済みとして保存しました。' : '知識参照候補を保存しました。');
    } else if (linked.kind === 'failed') {
      setPageError(linked.error instanceof Error ? linked.error.message : '知識参照を保存できませんでした。');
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

  async function restoreRevision(source: DocumentRevisionSummary): Promise<void> {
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

  // Only the loaded project's documents can name or open a default snapshot reference.
  useLayoutEffect(() => {
    setReferenceOrigin(undefined);
  }, [projectId, sessionBlocked]);
  const documentsById = useMemo(
    () => new Map<string, ProjectDocument>(documents.filter(item => item.projectId === projectId).map(item => [item.id, item])),
    [documents, projectId],
  );
  const localDocumentReference = useCallback(
    (path: string) => {
      const id = NATIVE_DOCUMENT_PATH.exec(path)?.[1];
      return id ? (documentsById.get(id) ?? null) : undefined;
    },
    [documentsById],
  );
  const navigateReference = useCallback(
    async (path: string, options?: DocumentReferenceOptions): Promise<void> => {
      // Snapshot file revisions are content hashes; PostgreSQL headRevisionId is a
      // revision UUID. Never equate them when resolving a module's document link.
      if (options?.snapshot && options.snapshot.projectId !== projectId) return;
      const referenceIntent = beginSelection();
      const isReferenceCurrent = () =>
        projectIdRef.current === projectId && !coordinator.isSessionBlocked() && coordinator.isSelectionCurrent(referenceIntent);
      // A projected file can have a native-looking filename belonging to another document.
      let target = options?.documentId
        ? documentsById.get(options.documentId)
        : options?.keepReference
          ? undefined
          : localDocumentReference(path);
      if (!target && !options?.documentId) {
        const id = await api.resolveDocumentReference(projectId, path, options?.snapshot ?? moduleSnapshot ?? undefined);
        target = id ? documentsById.get(id) : undefined;
      }
      if (!isReferenceCurrent()) return;
      if (!target) throw new Error('この作品の文書が見つかりません。');
      const origin = coordinator.readSession();
      if (options?.keepReference && !editorRef.current?.isComposing()) resume.flush();
      const savedPosition = loadWritingResume(authorScope, projectId);
      // The selection guard's same-document shortcut cannot skip IME or draft protection for a range jump.
      if (
        (options?.range || options?.keepReference) &&
        coordinator.readSession()?.document.id === target.id &&
        !(await protectTransition(isReferenceCurrent, referenceIntent))
      ) {
        if (isReferenceCurrent()) throw new Error('回復JournalまたはIMEを確認できないため、参照先を開けませんでした。');
        return;
      }
      if (!isReferenceCurrent()) return;
      const selection = selectDocument(target.id);
      const selectionIntent = coordinator.currentSelectionIntent();
      const selected = await selection;
      if (projectIdRef.current !== projectId || coordinator.isSessionBlocked() || !coordinator.isSelectionCurrent(selectionIntent)) return;
      if (!selected) throw new Error('回復JournalまたはIMEを確認できないため、参照先を開けませんでした。');
      const current = coordinator.readSession();
      if (
        current?.document.id !== target.id ||
        current.document.projectId !== projectId ||
        projectIdRef.current !== projectId ||
        coordinator.isSessionBlocked()
      )
        return;
      // Search and terminology may be shown in another workspace tab. Reveal the
      // selected manuscript through the existing guarded panel request path.
      if (
        options?.keepReference &&
        origin?.document.projectId === projectId &&
        (origin.document.id !== target.id || savedPosition?.sceneId === origin.document.id)
      ) {
        setReferenceOrigin(previous =>
          previous?.projectId === projectId
            ? previous
            : { projectId, documentId: origin.document.id, position: savedPosition?.sceneId === origin.document.id ? savedPosition : null },
        );
      }
      requestPanel({ id: 'editor', keepReference: options?.keepReference });
      if (options?.range !== undefined) {
        setReading(false);
        const range = options.range;
        const projection = selectPersistenceSaveProjection(coordinator.getSnapshot());
        const revision = range?.revision;
        if (
          !range ||
          !revision ||
          (revision.kind === 'id'
            ? current.revision.id !== revision.value
            : revision.kind !== 'hash' || current.revision.sha256 !== revision.value) ||
          projection.dirty ||
          projection.conflictRevisionId !== undefined ||
          !Number.isSafeInteger(range.start) ||
          !Number.isSafeInteger(range.end) ||
          range.start < 0 ||
          range.end <= range.start ||
          range.end > current.revision.markdown.length ||
          current.revision.markdown.slice(range.start, range.end) !== range.quote
        ) {
          setNotice('参照元の位置を確認できません。本文は開きましたが、位置は選択していません。必要なら参照元を再確認してください。');
          return;
        }
        setEvidenceJump({
          projectId,
          documentId: target.id,
          revisionId: current.revision.id,
          from: range.start,
          to: range.end,
          quote: range.quote,
          positionConfirmed: true,
        });
      }
    },
    [
      authorScope,
      beginSelection,
      coordinator,
      documentsById,
      localDocumentReference,
      moduleSnapshot,
      projectId,
      protectTransition,
      requestPanel,
      resume.flush,
      selectDocument,
      setReading,
    ],
  );
  const handleEvidenceRangeResult = useCallback((request: EvidenceRangeRequest, revealed: boolean) => {
    setEvidenceJump(current => (current === request ? undefined : current));
    setNotice(revealed ? '現在のRevisionの根拠箇所を選択しました。' : EVIDENCE_POSITION_STALE);
  }, []);

  async function navigateNodeEvidence(item: NodeEvidenceTarget): Promise<void> {
    const { anchor, quote } = item;
    if (!project || anchor.projectId !== projectId || !documentsById.has(anchor.documentId))
      throw new Error('この作品の根拠文書が見つかりません。');
    await navigateReference(`documents/${anchor.documentId}.md`, {
      documentId: anchor.documentId,
      keepReference: true,
      range: revealableEvidence(item)
        ? { revision: { kind: 'id', value: anchor.revisionId }, start: anchor.fromUtf16, end: anchor.toUtf16, quote }
        : null,
    });
  }

  async function openNodeEvidence(item: NodeEvidenceTarget): Promise<void> {
    try {
      await navigateNodeEvidence(item);
    } catch (error) {
      if (projectIdRef.current === projectId && !coordinator.isSessionBlocked())
        setPageError(error instanceof Error ? error.message : '根拠文書を開けませんでした。');
    }
  }

  const handleTermNavigate = useCallback(
    (path: string, options?: DocumentReferenceOptions) => {
      void navigateReference(path, options).catch(error =>
        setPageError(error instanceof Error ? error.message : '参照を開けませんでした。'),
      );
    },
    [navigateReference],
  );
  const openSubject = (subject: SubjectReference): void => {
    if (coordinator.isSessionBlocked() || !subject.id || (subject.kind !== 'knowledge' && subject.kind !== 'story')) return;
    hub.open(subject);
    requestPanel({ id: 'inspector' });
  };
  // A manuscript term of a Knowledge node shows that subject beside the manuscript; its document stays one step away.
  const openManuscriptTerm = (path: string, termId?: string): void => {
    const knowledgeId = termId?.startsWith('knowledge-') ? termId.slice('knowledge-'.length) : '';
    if (!knowledgeId) {
      handleTermNavigate(path);
      return;
    }
    setTermTarget({ projectId, nodeId: knowledgeId, path });
    openSubject({ kind: 'knowledge', id: knowledgeId });
  };
  const openTermCandidate = (text: string): void => {
    const current = coordinator.readSession();
    if (!project || current?.document.projectId !== project.id || coordinator.isSessionBlocked()) return;
    const create = knowledge.create;
    // Preserve an existing candidate draft or uncertain write; selection is only a draft for the existing form.
    if (create.name !== '' || (create.type !== 'person' && create.type !== 'term') || create.pending || create.uncertain) {
      setNotice('入力中の知識候補を保持しました。確認してから新しい用語を指定してください。');
    } else {
      create.setName(text);
      create.setType('term');
    }
    requestPanel({
      id: 'inspector',
      getFocusTarget: panel => {
        const field = panel.querySelector<HTMLInputElement>('[data-ux-control="KNO-01.B"] input');
        const details = field?.closest('details');
        if (details) details.open = true;
        return field ?? undefined;
      },
    });
  };
  const editorFontFamily = typography.fontFamily === 'mincho' ? themeVars.manuscriptSerif : themeVars.manuscriptSans;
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
  const libraryPanel = (
    <LibraryPanel idPrefix={uniqueElementId} projectId={projectId} library={library} selectProject={selectProject} handle={libraryHandle}>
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
          documentOutline={documentOutline}
          zoomAncestors={zoomAncestors}
          zoomNode={zoomNode}
          hasProjectMatches={filteredDocumentOutline.length > 0}
          outlineTreeItems={outlineTreeItems}
          outlineFocusId={outlineFocusId}
          resume={resume}
          canCreateDocument={canCreateDocument}
          creation={creation}
          handle={outlineHandle}
          selectDocument={selectDocument}
          openScene={id => void sceneCommand(id).request()}
          revealHeading={revealHeading}
          editStructure={editStructure}
        />
      )}
    </LibraryPanel>
  );
  const hasConflict = saveProjection.conflictRevisionId !== undefined;
  // The comparison view needs the conflicting head's body, and only for the conflict the machine holds.
  const conflictHead =
    active && saveProjection.conflictRevisionId && active.remoteHead?.id === saveProjection.conflictRevisionId ? active.remoteHead : null;
  const editorReadOnly =
    !canWrite ||
    !hasWriter ||
    Boolean(journalError) ||
    journal === null ||
    restoring ||
    sessionBlocked ||
    saveProjection.protection === 'other-tab';
  function sceneCommand(id: string, target = documents.find(item => item.id === id && item.projectId === projectId)) {
    const capture = coordinator.capture();
    return commandGate.bind({
      id: 'OUT-01.B',
      scope: { authorScope, projectId, selectionIntent: coordinator.currentSelectionIntent() },
      args: { documentId: id },
      group: '原稿へ移動',
      label: `${documentNames.get(id) ?? target?.title ?? '原稿'}を開く`,
      isCurrent: () => capture.isCurrent() && projectIdRef.current === projectId && !!target,
      // A fresh explicit selection supersedes an earlier read or creation. Navigation owns the guard.
      blocked: () => null,
      request: ({ documentId }) => selectDocument(documentId),
    });
  }

  function assistantBlocked() {
    if (!availableContributions.some(item => item.id === 'assistant.context')) return 'AI連携はこの構成では利用できません。';
    if (!projectId) return '作品を選択するとAIに依頼できます';
    return moduleSnapshot ? null : '作品情報を準備しています';
  }
  function assistantCommand() {
    const capture = coordinator.capture();
    return commandGate.bind({
      id: 'TOOL-01.A',
      scope: { authorScope, projectId },
      args: { action: 'compose' },
      label: 'AIに依頼',
      isCurrent: () => capture.isCurrent() && projectIdRef.current === projectId,
      blocked: assistantBlocked,
      request: () => requestPanel({ id: 'module:assistant.context', getFocusTarget: panel => panel }) ?? false,
    });
  }
  function reviseSelectionCommand() {
    const current = coordinator.readSession();
    const selection = editorRef.current?.getSelection();
    const capture = coordinator.capture();
    return commandGate.bind({
      id: 'TOOL-01.A',
      scope: { authorScope, projectId, documentId: current?.document.id ?? '', revisionId: current?.revision.id ?? '' },
      args: { action: 'revise-selection', from: selection?.from ?? -1, to: selection?.to ?? -1 },
      label: '選択範囲をAI推敲',
      isCurrent: () => {
        const selected = editorRef.current?.getSelection();
        return (
          capture.isCurrent() &&
          projectIdRef.current === projectId &&
          coordinator.readSession()?.document.id === current?.document.id &&
          selected?.from === selection?.from &&
          selected?.to === selection?.to &&
          selected?.text === selection?.text
        );
      },
      blocked: () => {
        if (coordinator.isSessionBlocked()) return '作品を確認できません。';
        if (editorRef.current?.isComposing()) return '入力の確定後に操作できます。';
        return assistantBlocked() ?? (selection?.text.trim() ? null : '本文範囲を選択してください。');
      },
      request: () => requestSelectedRevision(),
    });
  }

  function anchorBlocked() {
    if (!canWrite || coordinator.isSessionBlocked()) return '本文の根拠を変更する権限がありません。';
    const projection = coordinator.readProjection();
    return projection.dirty ||
      projection.conflictRevisionId !== undefined ||
      projection.save !== 'saved' ||
      documentEvidence.loading ||
      documentEvidence.issue
      ? '保存済みの本文範囲が必要です。'
      : null;
  }

  function anchorCommand() {
    const current = coordinator.readSession();
    const selection = readAnchorSelection();
    const capture = coordinator.capture();
    return commandGate.bind({
      id: 'WRT-01.C',
      scope: {
        authorScope,
        projectId,
        documentId: current?.document.id ?? '',
        revisionId: current?.revision.id ?? '',
        generation: current?.generation ?? -1,
      },
      args: { from: selection?.from ?? -1, to: selection?.to ?? -1 },
      label: persistenceLabels.anchorSelection,
      isCurrent: () => {
        const live = coordinator.readSession();
        const selected = readAnchorSelection();
        return (
          capture.isCurrent() &&
          projectIdRef.current === projectId &&
          !!current &&
          live?.document.id === current.document.id &&
          live.revision.id === current.revision.id &&
          live.generation === current.generation &&
          selected?.from === selection?.from &&
          selected?.to === selection?.to &&
          selected?.text === selection?.text
        );
      },
      blocked: () =>
        anchorBlocked() ?? (!selection?.text.trim() || editorRef.current?.isComposing() ? '本文範囲を選択してください。' : null),
      request: () => (selection ? createAnchor(selection) : false),
    });
  }

  const selectionActions: SelectionAction[] = [
    {
      label: persistenceLabels.anchorSelection,
      compactLabel: '根拠にする',
      control: 'WRT-01.C',
      disabled: anchorBlocked() !== null,
      run: () => void anchorCommand().request(),
    },
    {
      label: '用語登録',
      run: () => {
        const selected = editorRef.current?.getSelection();
        if (selected) openTermCandidate(selected.text);
      },
    },
    ...(canRegisterExpression ? [{ label: '語彙登録', run: () => openVocabulary() }] : []),
    ...(availableContributions.some(item => item.id === 'assistant.context')
      ? [
          {
            label: 'AI推敲',
            disabled: assistantBlocked() !== null,
            run: () =>
              void reviseSelectionCommand()
                .request()
                .then(result => {
                  if ('reason' in result) setNotice(result.reason);
                }),
          },
        ]
      : []),
  ];
  const reviewTools = sessionBlocked
    ? []
    : availableContributions
        .filter(item => ['diagnostics.analysis', 'diagnostics.scene', 'diagnostics.lint', 'speaker.attribution'].includes(item.id))
        .map(item => ({ label: item.title, run: () => requestPanel({ id: `module:${item.id}` }) }));
  const editor = (
    <EditorColumn>
      {referenceOrigin?.projectId === projectId && !sessionBlocked && (
        <Button
          type="button"
          tone="quiet"
          size="compact"
          onClick={() => {
            const origin = referenceOrigin;
            void selectDocument(
              origin.documentId,
              origin.position ? { kind: 'writing', ...origin.position, remoteRevisionId: origin.position.baseRevisionId } : undefined,
              false,
              true,
            ).then(opened => {
              if (opened) {
                setReferenceOrigin(current => (current === origin ? undefined : current));
                // Resume restores the model caret; the workspace must focus the existing editor, not its frame.
                requestPanel({ id: 'editor', keepReference: true, getFocusTarget: () => editorRef.current ?? undefined });
              }
            });
          }}
        >
          参照前の原稿へ戻る
        </Button>
      )}
      {active && !hasWriter && !sessionBlocked && (
        <div>
          <p role="status">このタブは閲覧のみです。別タブが編集中か、ブラウザーで編集権を確認できません。</p>
          <button type="button" onClick={coordinator.retryDocumentWriter} disabled={loadingDocument}>
            編集権を再確認
          </button>
        </div>
      )}
      <RevisionConfirmationDialog dialogRef={revisionDialogRef} kind={revisionConfirmation?.kind} onFinish={finishRevisionConfirmation} />
      <EditorNotices
        pageError={pageError}
        libraryError={library.error}
        notice={notice}
        journalError={journalError}
        onRetryJournal={journalRecoverable ? retryJournal : undefined}
        project={project}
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
          documentEvidence={documentEvidence}
          saveFailureDetail={saveFailureDetail}
          sessionBlocked={sessionBlocked}
          retryDraftProtection={retryDraftProtection}
        >
          <EditorActions
            documentKey={`${active.document.projectId}:${active.document.id}`}
            reading={reading}
            historyCommand={() => manuscriptViewCommand('WRT-02.A')}
            editorRef={editorRef}
            requestPrint={requestPrint}
            selectionActions={selectionActions}
            reviewTools={reviewTools}
            typography={typography}
            setTypography={setTypography}
            readingDirection={readingDirection}
            setReadingDirection={setReadingDirection}
            editorReadOnly={editorReadOnly}
            proposalMarker={<ProposalMarker subject={{ kind: 'document', id: active.document.id }} label={active.document.title} />}
          />
          <ManuscriptView
            idPrefix={uniqueElementId}
            coordinator={coordinator}
            active={active}
            projectId={projectId}
            reading={reading}
            readingDirection={readingDirection}
            hideEditor={hideEditor}
            typographyStyle={typographyStyle}
            editorRef={editorRef}
            readingRef={readingRef}
            resolveTerms={moduleFeature.resolveTerms}
            moduleSnapshot={moduleSnapshot}
            onTermNavigate={openManuscriptTerm}
            selectionActions={selectionActions}
            onCursorPositionChange={reportCursorPosition}
            writingContinue={writingContinue}
            consumeWritingContinue={consumeWritingContinue}
            onPositionMismatch={reportPositionMismatch}
            onSelectionChange={selection => {
              textSelectionRef.current = selection;
            }}
            editorReadOnly={editorReadOnly}
            readingDictionary={readingDictionary}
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
  const manuscriptDestination: WorkspacePanel['destination'] =
    active && !loadingDocument
      ? {
          label: '本文へ',
          // CodeMirror's focus restores the model selection; focusing its contenteditable directly can reset the DOM caret.
          focusTarget: () => (reading ? readingRef.current : editorRef.current) ?? undefined,
        }
      : undefined;
  const storyAvailable = availableContributions.some(item => item.id === 'story.inspector');
  const storySurface: StorySurface | null = storyAvailable
    ? {
        snapshot: moduleSnapshot,
        sceneOpener: scene => {
          const manuscript = typeof scene.raw.manuscript === 'string' ? scene.raw.manuscript : undefined;
          const path = manuscript ?? (documentsById.has(scene.id) ? `documents/${scene.id}.md` : undefined);
          return path ? () => handleTermNavigate(path, { keepReference: true }) : null;
        },
        onEdit: entityId => {
          setEntityRequest({ projectId, entityId });
          requestPanel({ id: 'module:story.inspector' });
        },
      }
    : null;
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
        documentEvidence={documentEvidence}
        onReturnToManuscript={manuscriptDestination ? () => workspaceCommands.current?.focusDestination('editor') : undefined}
        openNodeEvidence={openNodeEvidence}
        hub={hub}
        story={storySurface}
        termReference={
          termTarget?.projectId === projectId && termTarget.nodeId === knowledge.nodeId
            ? () => handleTermNavigate(termTarget.path, { keepReference: true })
            : null
        }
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
    {
      id: 'outline',
      title: '作品と構成',
      group: panelGroupLabels.basic,
      summary: '作品を選び、巻・章・場面の構成を編集する',
      destination: {
        label: '構成へ',
        focusTarget: () => outlineHandle.current?.focusEntry() ?? libraryHandle.current?.focusEntry(),
      },
      render: () => libraryPanel,
    },
    {
      id: 'editor',
      title: '原稿',
      group: panelGroupLabels.basic,
      summary: '本文を書く',
      destination: manuscriptDestination,
      preserveContainer: editorPortalContainer ?? undefined,
      preserveParkingRef: editorPortalParkingRef,
      scrollKey: String(manuscriptVisit),
      render: () => editor,
    },
    {
      id: 'inspector',
      title: '知識と根拠',
      group: panelGroupLabels.basic,
      summary: '人物や設定と、その根拠になる本文を調べる',
      destination: project
        ? {
            label: '知識を参照',
            focusTarget: panel => panel.querySelector<HTMLInputElement>('[data-ux-control="KNO-01.A"]') ?? undefined,
          }
        : undefined,
      render: () => knowledgePanel,
    },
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
    const selectedText = editorRef.current?.getSelection()?.text;
    return {
      unsaved: current.markdown !== current.revision.markdown,
      ...(selectedText ? { selectedText } : {}),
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
  const readManuscript: NonNullable<BrowserModuleContext['readManuscript']> = () => {
    const current = coordinator.readSession();
    const editor = editorRef.current;
    if (!current || !editor || editor.isComposing() || coordinator.isSessionBlocked()) return null;
    if (current.document.projectId !== projectIdRef.current) return null;
    const selection = editor.getSelection();
    return {
      sceneId: current.document.id,
      documentPath: `documents/${current.document.id}.md`,
      text: editor.readForNavigation(),
      selection: selection && { start: selection.from, end: selection.to },
    };
  };
  const revealManuscript: NonNullable<BrowserModuleContext['revealManuscript']> = range => {
    const matching = () => {
      const current = readManuscript();
      return current?.documentPath === range.documentPath && current.text === range.text;
    };
    if (!matching()) return false;
    setReading(false);
    // The editor can take the selection only once the layout shows it, so the manuscript is checked again then.
    requestPanel({
      id: 'editor',
      getFocusTarget: () => ({
        focus: () => {
          if (!matching() || !editorRef.current?.revealRange(range.text, range.start, range.end))
            setNotice('本文が変わったか入力中のため、該当箇所へ移動できませんでした。');
        },
      }),
    });
    return true;
  };
  const modulePanels = availableModulePanels({
    items: availableContributions,
    contributions,
    modules,
    projectId,
    snapshot: moduleSnapshot,
    memory: moduleFeature.memory,
    refresh: refreshModules,
    readCurrentEditor,
    mountProposalMarker,
    readManuscript,
    revealManuscript,
    onNativeChangeSetProposed: (proposedProjectId, changeSetId) => {
      if (projectIdRef.current === proposedProjectId && !coordinator.isSessionBlocked()) {
        proposalsNearSubject.refresh();
        setNativeReviewRequest(previous => ({ projectId: proposedProjectId, changeSetId, sequence: (previous?.sequence ?? 0) + 1 }));
      }
    },
    readDocumentTitle: path => {
      const target = localDocumentReference(path);
      return target ? target.title : target;
    },
    navigateDocument: navigateReference,
    openKnowledgeSearch: query => {
      knowledge.setQuery(query);
      knowledge.setTypeFilter('');
      knowledge.setStatusFilter('');
      requestPanel({ id: 'inspector', getFocusTarget: panel => panel.querySelector<HTMLInputElement>('input[type="search"]') ?? panel });
    },
    openSubject,
    entityRequest: entityRequest?.projectId === projectId ? entityRequest : undefined,
    selectionRevision: selectionRevision?.projectId === projectId && !sessionBlocked ? selectionRevision.request : undefined,
    consumeSelectionRevision,
    listDocuments: () => documentScopeOptions([...documentsById.values()]),
    resolveDocumentPath: async documentId => {
      if (!documentsById.has(documentId) || !moduleSnapshot) throw new Error('この作品の文書が見つかりません。');
      return api.resolveDocumentPath(projectId, documentId, moduleSnapshot);
    },
  });
  panels.push({
    id: 'vocabulary',
    title: '語彙庫',
    group: panelGroupLabels.basic,
    summary: '作品で使う表現を残して探す',
    render: () => (
      <VocabularyPanel
        key={projectId}
        idPrefix={uniqueElementId}
        projectId={project ? projectId : ''}
        manuscriptRevision={active?.revision.id ?? ''}
        vocabulary={vocabulary}
        onRegister={() => openVocabulary('', false)}
        onOpen={handleTermNavigate}
      />
    ),
  });
  panels.push(
    {
      id: 'review',
      title: persistenceLabels.proposalReview,
      group: panelGroupLabels.basic,
      summary: '変更提案を確認して承認・適用する',
      render: () => (
        <>
          {Boolean(moduleFeature.error) && (
            <div role="alert">
              <p>{moduleFeature.error}</p>
              <Button
                type="button"
                tone="outline"
                size="control"
                onClick={event => {
                  // A successful read removes this button, so focus moves to the panel that stays.
                  event.currentTarget
                    .closest<HTMLElement>('[data-workspace-panel], [data-floating-panel], [data-reference-panel]')
                    ?.focus();
                  moduleFeature.retry();
                }}
              >
                {moduleFeature.retrying ? 'モジュールを再読み込みしています…' : 'モジュールを再読み込み'}
              </Button>
            </div>
          )}
          {nativeReviewRequest?.projectId === projectId &&
            nativeReviewRequest.returnTo !== undefined &&
            nativeReviewRequest.returnTo.authorScope === authorScope &&
            !sessionBlocked && (
              <Button
                type="button"
                tone="quiet"
                size="control"
                onClick={() => {
                  const destination = nativeReviewRequest.returnTo;
                  if (
                    !destination ||
                    destination.authorScope !== authorScope ||
                    coordinator.isSessionBlocked() ||
                    projectIdRef.current !== projectId
                  )
                    return;
                  hub.open(destination.subject, undefined, destination.tab);
                  requestPanel({ id: 'inspector' });
                }}
              >
                元の対象へ戻る
              </Button>
            )}
          <Button type="button" tone="outline" size="control" disabled={!projectId} onClick={() => void workspaceCommand().request()}>
            専用画面で開く
          </Button>
          {nativeReview !== null && !workspaceOpen && !workspaceSuspended && (
            <NativeChangeSetReview
              applyBlocked={blockedReason}
              key={projectId}
              projectId={projectId}
              review={nativeReview}
              canWrite={canApprove}
              documentNames={documentNames}
              requestedChangeSetId={nativeReviewRequest?.projectId === projectId ? nativeReviewRequest.changeSetId : undefined}
              requestSequence={nativeReviewRequest?.sequence ?? 0}
              onOpenSource={(anchor, quote) => openNodeEvidence({ anchor, quote })}
              onOpenDocument={id => navigateReference(`documents/${id}.md`, { documentId: id, keepReference: true })}
            />
          )}
        </>
      ),
    },
    ...modulePanels,
  );
  // 未保存の原稿や基準版の相違は、対象近傍からの適用前にも同じ理由で止める。サーバーのCASはそのまま適用される。
  const blockedReason = (changeSet: ChangeSet): string | undefined => {
    if (!active) return undefined;
    const onOpenDocument = changeSet.operations.filter(operation =>
      operationSubjects(operation).some(target => target.kind === 'document' && target.id === active.document.id),
    );
    if (onOpenDocument.length === 0) return undefined;
    if (saveProjection.dirty || hasConflict) return '原稿に未保存の変更があります。保存してから適用してください。';
    return onOpenDocument.some(
      operation =>
        (operation.type === 'document.save' || operation.type === 'document.restore') &&
        operation.command.baseRevisionId !== active.revision.id,
    )
      ? '提案の基準版が現在の原稿と異なります。適用できません。'
      : undefined;
  };
  const workspaceOpen = changesRoute.route !== null && projectId !== '' && !sessionBlocked;
  const openWorkspace = (changeSetId: string, operation: number | null = null): true => {
    setReviewReturn(undefined);
    changesRoute.open({ changeSetId, operation });
    return true;
  };
  const resumeWorkspace = (destination: { changeSetId: string; operation: number | null }): void => {
    setReviewReturn(undefined);
    changesRoute.open(destination, false);
  };
  const workspaceSuspended = !workspaceOpen && reviewReturn !== undefined && reviewReturn.projectId === projectId && !sessionBlocked;
  /** 作業画面を保持して執筆面へ移る。下の画面の inert を先に解き、移動先がfocusを受け取れるようにする。 */
  const leaveWorkspace = (changeSetId: string, operation: number | null) => {
    const destination = { projectId, changeSetId, operation };
    flushSync(() => {
      changesRoute.dismiss();
      setReviewReturn(destination);
    });
    return destination;
  };
  /** まだ同じ移動の復帰先を保持している場合だけ、作業画面へ戻し失敗を伝える。 */
  const restoringOnFailure = async (destination: NonNullable<typeof reviewReturn>, move: () => Promise<unknown>) => {
    try {
      await move();
    } catch (error) {
      if (
        projectIdRef.current !== projectId ||
        coordinator.isSessionBlocked() ||
        reviewReturnRef.current !== destination ||
        changesRoute.isOpen()
      )
        return;
      resumeWorkspace(destination);
      throw error;
    }
  };
  /** 一覧の描画を待って、対象IDを持つ項目へfocusを移す。 */
  const focusSubject = (kind: string, id: string) => (panel: HTMLElement) => ({
    focus: () => {
      const selector = `[data-subject-kind="${kind}"][data-subject-id="${CSS.escape(id)}"]`;
      const reveal = () => {
        const element = panel.querySelector<HTMLElement>(selector);
        element?.scrollIntoView({ block: 'center' });
        element?.focus();
        return element !== null;
      };
      panel.focus();
      if (reveal()) return;
      const observer = new MutationObserver(() => {
        if (reveal()) observer.disconnect();
      });
      observer.observe(panel, { childList: true, subtree: true });
      window.setTimeout(() => observer.disconnect(), 5000);
    },
  });
  /** 命題は、結び付く知識の事実タブで対象IDの項目を示す。知識を特定できなければパネルだけを開く。 */
  const openAssertion = async (assertionId: string, proposedNodeId: unknown): Promise<void> => {
    const nodeId =
      typeof proposedNodeId === 'string'
        ? proposedNodeId
        : await api.persistenceAssertion(projectId, assertionId).then(
            read => read.assertion.proposition.nodeId,
            () => undefined,
          );
    if (projectIdRef.current !== projectId || coordinator.isSessionBlocked()) return;
    if (typeof nodeId === 'string') hub.open({ kind: 'knowledge', id: nodeId }, undefined, 'facts');
    requestPanel({ id: 'inspector', getFocusTarget: focusSubject('assertion', assertionId) });
  };
  const openOperationTarget = async (changeSet: ChangeSet, index: number): Promise<void> => {
    const operation = changeSet.operations[index];
    const target = operation && operationSubjects(operation)[0];
    if (!target || coordinator.isSessionBlocked()) return;
    const destination = leaveWorkspace(changeSet.id, index);
    if (target.kind === 'document')
      await restoringOnFailure(destination, () =>
        navigateReference(`documents/${target.id}.md`, { documentId: target.id, keepReference: true }),
      );
    else if (target.kind === 'story-artifact') {
      // Storyの記録は原稿ではないため、知識パネルの対象として示す。IDは所有するpathの記録名から得る。
      const entityId = /([^/]+?)(?:\/(?:profile|volume|chapter))?\.yaml$/u.exec(target.id)?.[1];
      if (entityId) hub.open({ kind: 'story', id: entityId });
      requestPanel({ id: 'inspector', getFocusTarget: focusSubject(target.kind, target.id) });
    } else if (target.kind === 'knowledge') openSubject({ kind: 'knowledge', id: target.id });
    else if (target.kind === 'assertion')
      await restoringOnFailure(destination, () =>
        openAssertion(target.id, operation.type === 'evidence.assertion.save' ? operation.command.proposition.nodeId : undefined),
      );
    else requestPanel({ id: 'vocabulary', getFocusTarget: focusSubject(target.kind, target.id) });
  };
  const selectInWorkspace = useCallback(
    (changeSetId: string) => {
      changesRoute.select(changeSetId);
      // 一覧パネルも、作業画面で最後に見た提案を開き直す。
      setNativeReviewRequest(previous => (previous ? { ...previous, changeSetId } : previous));
    },
    [changesRoute.select],
  );
  /** 作業画面を開く入口は同じ候補を通し、現在の作品・提案・操作を再検査する。 */
  function workspaceCommand(proposal?: ChangeSet, operation: number | null = null) {
    const capture = coordinator.capture();
    return commandGate.bind({
      id: 'REV-01.A',
      scope: { authorScope, projectId },
      args: { destination: 'workspace', changeSetId: proposal?.id ?? null, version: proposal?.version ?? null, operation },
      label: 'ChangeSet作業画面を開く',
      isCurrent: () => capture.isCurrent() && projectIdRef.current === projectId,
      blocked: () => (projectId && !sessionBlocked ? null : '作品を確認できません。'),
      request: () => openWorkspace(proposal?.id ?? '', operation),
    });
  }
  function resumeCommand(destination: { projectId: string; changeSetId: string; operation: number | null }) {
    const capture = coordinator.capture();
    return commandGate.bind({
      id: 'REV-01.A',
      scope: { authorScope, projectId },
      args: { destination: 'resume', changeSetId: destination.changeSetId, operation: destination.operation },
      label: 'ChangeSetレビューへ戻る',
      isCurrent: () => capture.isCurrent() && projectIdRef.current === destination.projectId,
      blocked: () => (sessionBlocked ? '作品を確認できません。' : null),
      request: () => {
        resumeWorkspace(destination);
        return true;
      },
    });
  }
  /** 対象カードが指定する提案と操作の候補。検索には並べず、実行時の再検査にだけ使う。 */
  function subjectWorkspaceCommands() {
    return proposalsNearSubject.changeSets.flatMap(proposal =>
      [null, ...proposal.operations.keys()].map(operation => workspaceCommand(proposal, operation)),
    );
  }
  function requestWorkspaceFor(changeSetId: string, operation: number | null): void {
    const proposal = proposalsNearSubject.changeSets.find(item => item.id === changeSetId);
    if (proposal) void workspaceCommand(proposal, operation).request();
  }
  const openReview = (changeSetId: string, invoker?: HTMLElement) => {
    flushSync(() => {
      if (changesRoute.route) changesRoute.dismiss();
      setReviewReturn(undefined);
    });
    const origin = invoker?.isConnected ? invoker.parentElement?.closest<HTMLElement>('[data-subject-kind][data-subject-id]') : undefined;
    const subject = hub.subject;
    const returnTo =
      subject && origin?.dataset.subjectKind === subject.kind && origin.dataset.subjectId === subject.id
        ? { subject, tab: hub.tab, authorScope }
        : undefined;
    setNativeReviewRequest(previous => ({
      projectId,
      changeSetId,
      sequence: (previous?.sequence ?? 0) + 1,
      ...(returnTo ? { returnTo } : {}),
    }));
    return requestPanel({ id: 'review', getFocusTarget: panel => panel });
  };
  function reviewCommand(changeSetId?: string, proposal = proposalsNearSubject.changeSets.find(item => item.id === changeSetId)) {
    const capture = coordinator.capture();
    const reason = proposal?.provenance.details.reason;
    return commandGate.bind({
      id: 'REV-01.A',
      scope: { authorScope, projectId },
      args: { changeSetId: changeSetId ?? null, version: proposal?.version ?? null },
      label: proposal ? `変更提案 ${typeof reason === 'string' && reason ? `${reason} ` : ''}${proposal.id}を確認` : '提案一覧を開く',
      isCurrent: () => capture.isCurrent() && projectIdRef.current === projectId && (!changeSetId || !!proposal),
      blocked: () => (projectId && !sessionBlocked ? null : '作品を確認できません。'),
      request: (_, context) =>
        (changeSetId ? openReview(changeSetId, context?.invoker) : requestPanel({ id: 'review', getFocusTarget: panel => panel })) ?? false,
    });
  }

  // The toolbar buttons and command search request these same candidates, so availability cannot differ between them.
  function manuscriptViewCommand(control: 'WRT-01.B' | 'WRT-02.A') {
    const capture = coordinator.capture();
    const document = active?.document;
    const history = control === 'WRT-02.A';
    return commandGate.bind({
      id: control,
      scope: { authorScope, projectId, documentId: document?.id ?? '' },
      args: { action: history ? (revisionHistory.open ? 'close' : 'open') : reading ? 'edit' : 'read' },
      label: history
        ? `${persistenceLabels.revisionHistory}を${revisionHistory.open ? '閉じる' : '開く'}`
        : reading
          ? persistenceLabels.backToEditing
          : persistenceLabels.read,
      isCurrent: () => capture.isCurrent() && projectIdRef.current === projectId && !!document,
      blocked: () => {
        if (!document || loadingDocument || sessionBlocked) return '原稿を開いてください。';
        const projection = coordinator.readProjection();
        return history && (projection.dirty || projection.conflictRevisionId !== undefined)
          ? '未保存の変更や競合を解消してから開いてください。'
          : null;
      },
      request: (_, context) => {
        if (history) revisionHistory.toggle();
        else toggleReading();
        // Search has no invoking control in the manuscript, so the result must be brought into view.
        if (context?.invoker) return true;
        // Back to editing, the reveal hands focus to the editor, not to the panel frame, and without scrolling to the
        // caret: the paragraph the author was reading stays in view.
        const editor = !history && reading ? { focus: () => editorRef.current?.focus() } : undefined;
        return requestPanel({ id: 'editor', ...(editor && { getFocusTarget: () => editor }) }) ?? false;
      },
    });
  }

  function securityCommand() {
    return commandGate.bind({
      id: 'PREF-01.A',
      scope: { authorScope },
      args: { destination: 'dialog' },
      label: '認証・セキュリティを開く',
      isCurrent: () => true,
      // The panel shows its own button only for a confirmed owner session; search follows the same condition.
      blocked: () => (securityDialog.current?.available() ? null : '所有者の認証を確認できません。'),
      request: () => securityDialog.current?.open() ?? false,
    });
  }

  function getAuthorCommands() {
    return [
      saveCommand(),
      manuscriptViewCommand('WRT-01.B'),
      manuscriptViewCommand('WRT-02.A'),
      anchorCommand(),
      assistantCommand(),
      reviseSelectionCommand(),
      reviewCommand(),
      workspaceCommand(),
      ...proposalsNearSubject.changeSets.map(item => reviewCommand(item.id, item)),
      ...(principal?.role === 'owner' ? [securityCommand()] : []),
      ...documents.filter(item => item.projectId === projectId).map(item => sceneCommand(item.id, item)),
    ];
  }
  useLayoutEffect(() => {
    currentCommands.current = () => [
      ...getAuthorCommands(),
      ...subjectWorkspaceCommands(),
      ...(reviewReturn ? [resumeCommand(reviewReturn)] : []),
    ];
    return () => {
      currentCommands.current = () => [];
    };
  });

  return (
    <SubjectProposalsProvider
      projectId={projectId}
      proposals={proposalsNearSubject}
      review={nativeReview}
      mounts={markerMounts}
      canWrite={canApprove}
      blockedReason={blockedReason}
      onOpenReview={(id, invoker) => void reviewCommand(id).request({ invoker })}
      onOpenWorkspace={requestWorkspaceFor}
    >
      <div className={workspaceRoot}>
        <div className="pg-preserved-editor-parking" hidden inert aria-hidden="true" ref={attachEditorPortalParking} />
        {editorPortalContainer ? createPortal(editor, editorPortalContainer) : null}
        {vocabularyDialog?.projectId === projectId && vocabularyDialog.documentId === active?.document.id && canRegisterExpression && (
          <VocabularySaveDialog
            vocabulary={vocabulary}
            onClose={saved => {
              if (saved) setNotice('語彙庫に保存しました。');
              setVocabularyDialog(undefined);
              if (vocabularyDialog.returnToEditor) editorRef.current?.focus({ preventScroll: true });
            }}
          />
        )}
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
        <div className={changeSetStyles.underlay} inert={workspaceOpen}>
          <DesktopShell
            onHome={goHome}
            security={{ handle: securityDialog, command: securityCommand }}
            helpHref={helpPath(undefined, { projectId, sceneId: documentId || undefined })}
            onHelp={path => void navigateAway(path)}
            onSignOut={() =>
              void protectTransition().then(allowed => {
                if (allowed) onSignOut();
              })
            }
            header={
              <>
                <h1 className={visuallyHidden}>作品ワークスペース</h1>
                {active && (
                  <>
                    <SaveStateDisclosure
                      coordinator={coordinator}
                      revisionCreatedAt={active.revision.createdAt}
                      evidenceLoading={documentEvidence.loading}
                    />
                    <ManualSaveButton coordinator={coordinator} className={actionButton} command={saveCommand} />
                    <Button
                      type="button"
                      tone="chrome"
                      size="dense"
                      data-ux-control="WRT-01.B"
                      aria-pressed={reading}
                      disabled={manuscriptViewCommand('WRT-01.B').admission().kind !== 'available'}
                      onClick={() => void manuscriptViewCommand('WRT-01.B').request()}
                    >
                      {reading ? persistenceLabels.backToEditing : persistenceLabels.read}
                    </Button>
                  </>
                )}
                <ProposalReadStatus onOpenList={() => void reviewCommand().request()} />
                {workspaceSuspended && reviewReturn !== undefined && (
                  <Button type="button" tone="chrome" size="dense" onClick={() => void resumeCommand(reviewReturn).request()}>
                    ChangeSetレビューへ戻る
                  </Button>
                )}
              </>
            }
            accountExtras={
              <>
                {moduleProfileLabel && <Badge title={PROFILE_DESCRIPTION[moduleProfileLabel]}>{moduleProfileLabel}</Badge>}
                <JobInbox sessionBlocked={sessionBlocked} />
                <ThemeControl mode={theme} placement="header" error={themeError} onChange={changeTheme} />
              </>
            }
            documentTitle={active?.document.title}
            documentContext={writingContext}
            status={
              <>
                {loading ? <p role="status">作品の状態を読み込んでいます。</p> : null}
                {active && (
                  <DriveSyncDocumentStatus
                    projectId={active.document.projectId}
                    documentId={active.document.id}
                    revisionId={active.revision.id}
                    sessionBlocked={sessionBlocked}
                  />
                )}
              </>
            }
            workspaceScope={`postgres:${authorScope}`}
            referenceScope={sessionBlocked ? undefined : projectId}
            panels={panels}
            commands={workspaceCommands}
            commandSource={{
              menu: authoringMenu,
              candidates: getAuthorCommands,
              subscribe: listener => {
                const subscription = coordinator.actor.subscribe(listener);
                return () => subscription.unsubscribe();
              },
              snapshot: coordinator.getSnapshot,
              composing: () => editorRef.current?.isComposing() ?? false,
            }}
            beforeLayoutChange={protectTransition}
          />
        </div>
        {(workspaceOpen || workspaceSuspended) && nativeReview !== null && (
          <ChangeSetWorkspace key={projectId} suspended={workspaceSuspended} onClose={changesRoute.close}>
            <NativeChangeSetReview
              projectId={projectId}
              review={nativeReview}
              canWrite={canApprove}
              documentNames={documentNames}
              requestedChangeSetId={changesRoute.route?.changeSetId || undefined}
              requestSequence={changesRoute.sequence}
              applyBlocked={blockedReason}
              workspace={{
                view: diffView,
                onViewChange: setDiffView,
                operation: changesRoute.route?.operation ?? null,
                onSelectedChange: selectInWorkspace,
                onOpenTarget: openOperationTarget,
              }}
              onOpenDocument={async id => {
                const changeSetId = nativeReview.getSnapshot().context.selectedId;
                const destination = leaveWorkspace(changeSetId, null);
                await restoringOnFailure(destination, () =>
                  navigateReference(`documents/${id}.md`, { documentId: id, keepReference: true }),
                );
              }}
              onOpenSource={async (anchor, quote, operation) => {
                const changeSetId = nativeReview.getSnapshot().context.selectedId;
                const destination = leaveWorkspace(changeSetId, operation);
                await restoringOnFailure(destination, () => navigateNodeEvidence({ anchor, quote }));
              }}
            />
          </ChangeSetWorkspace>
        )}
      </div>
    </SubjectProposalsProvider>
  );
}
