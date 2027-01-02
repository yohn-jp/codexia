import { type RefObject, useCallback, useRef, useState } from 'react';
import type { AuthoringEvent } from '../application/authoring-coordinator';
import type { ManuscriptCaret, ManuscriptInputHandle, ManuscriptPosition } from '../editor/ManuscriptInput';
import { loadWritingResume } from '../resume/continueCandidates';
import { useRecentActivityResume } from '../resume/useRecentActivityResume';
import type { WorkspacePanelRequest } from '../workspace/contracts';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { navigationBlockMessage } from './saveMessages';

export type ContinuePosition = ({ kind: 'writing' } & ManuscriptPosition) | { kind: 'reading' };

export interface ContinueRequest {
  projectId: string;
  documentId: string;
  intent: number;
  position: ContinuePosition;
}

interface ManuscriptNavigationScope {
  projectId: string;
  documentId: string;
  projectIdRef: RefObject<string>;
  editorRef: RefObject<ManuscriptInputHandle | null>;
  setPageError: (message: string) => void;
  onPositionMismatch: () => void;
  setEvidenceJump: (value: undefined) => void;
  requestPanel: (request: WorkspacePanelRequest) => void;
}

// The same selection can survive a session replacement, even with identical text and Revision.
function capturePositionRequest(coordinator: WorkspaceAuthoringCoordinator, intent: number) {
  const session = coordinator.capture();
  return () => session.isCurrent() && coordinator.isSelectionCurrent(intent);
}

/** Binds the reading view and the editor position to the coordinator's current selection intent. */
export function useManuscriptNavigation(coordinator: WorkspaceAuthoringCoordinator, scope: ManuscriptNavigationScope) {
  const { projectId, documentId, projectIdRef, editorRef, setPageError, onPositionMismatch, setEvidenceJump, requestPanel } = scope;
  const { authorScope } = coordinator;
  const [reading, setReading] = useState(false);
  const [readingDirection, setReadingDirection] = useState<'horizontal' | 'vertical'>('horizontal');
  const readingRef = useRef<HTMLElement>(null);
  const editorPositionVersionRef = useRef(0);
  // Only an unopened target waits in the ref. Transfer it once to the target session so a subsequent
  // document refresh cannot bind a pending writing position to a new session.
  const continueRequestRef = useRef<ContinueRequest | undefined>(undefined);
  const [writingContinue, setWritingContinue] = useState<ContinueRequest & { isCurrent: () => boolean }>();
  const [pendingContinue, setPendingContinue] = useState<number>();
  const resume = useRecentActivityResume({
    binding: projectId
      ? { projectId, authorScope, projectScopeKey: projectId, documentId, viewTarget: reading ? 'reading' : 'writing' }
      : null,
    enabled: Boolean(projectId),
  });
  const applyContinueRequest = useCallback((request: ContinueRequest, isCurrent: () => boolean): void => {
    setReading(request.position.kind === 'reading');
    if (request.position.kind === 'writing') setWritingContinue({ ...request, isCurrent });
  }, []);

  function documentOpened(event: Extract<AuthoringEvent, { type: 'document-opened' }>) {
    const { projectId: openedProjectId, documentId: openedDocumentId } = event;
    const intent = event.intent ?? coordinator.currentSelectionIntent();
    const isCurrent = capturePositionRequest(coordinator, intent);
    const openedSession = coordinator.readSession();
    const openedGeneration = openedSession?.generation;
    const openedRevisionId = openedSession?.revision.id;
    const openedMarkdown = openedSession?.markdown;
    const positionVersion = editorPositionVersionRef.current;
    const requested = continueRequestRef.current;
    // Only the explicit open can bind the request. A later refresh has no selection intent of its own.
    if (requested?.projectId === openedProjectId && requested.documentId === openedDocumentId && requested.intent === event.intent) {
      continueRequestRef.current = undefined;
      applyContinueRequest(requested, isCurrent);
    } else {
      if (event.intent !== undefined) setReading(false);
      // A refreshed revision does not open a new editor. Its existing selection takes precedence over the saved resume.
      // If the text changed, ManuscriptInput's replacement already resets the old selection and history.
      if (event.sameDocument) return;
      const resumePosition = loadWritingResume(authorScope, openedProjectId);
      const restoreResume = resumePosition?.sceneId === openedDocumentId;
      requestAnimationFrame(() => {
        const open = coordinator.readSession();
        if (
          isCurrent() &&
          open?.document.projectId === openedProjectId &&
          open.document.id === openedDocumentId &&
          open.generation === openedGeneration &&
          open.revision.id === openedRevisionId &&
          open.markdown === openedMarkdown &&
          editorPositionVersionRef.current === positionVersion
        ) {
          const editor = editorRef.current;
          if (!editor || editor.isComposing()) return;
          if (restoreResume && resumePosition) {
            if (!editor.restorePosition(resumePosition)) {
              onPositionMismatch();
              // A position from another text cannot be reused. Reveal the new document from its own beginning.
              editor.revealCaret();
            }
          } else {
            // The editor panel body remains mounted across document changes. Reveal its new caret so the body
            // does not keep showing the previous document's scroll offset.
            editor.revealCaret();
          }
        }
      });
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
    [coordinator, setPageError],
  );

  function toggleReading(): void {
    // The offset is read from what the reader shows when the author asks, so the document, Revision and text it was
    // rendered from are taken with it. The transition check can let a newer version arrive before the editor shows.
    const source = reading ? coordinator.getSessionProjection() : null;
    const reader = readingRef.current;
    const offset = source && reader && visibleReadingOffset(reader, readingDirection);
    const invoker = source && window.document.activeElement;
    const intent = coordinator.currentSelectionIntent();
    const isCurrent = capturePositionRequest(coordinator, intent);
    void protectTransition(isCurrent, intent).then(allowed => {
      // A later selection owns the view. The grant is consumed only when the editor can still be left.
      if (!allowed || !isCurrent() || !coordinator.confirmTransition()) return;
      setReading(!reading);
      if (!source) return;
      requestAnimationFrame(() => {
        const current = coordinator.readSession();
        if (
          readingRef.current ||
          !isCurrent() ||
          current?.document.id !== source.document.id ||
          current.document.projectId !== source.document.projectId
        )
          return;
        // The author asked to edit again, so the editor takes the focus that the request left behind, but no other's.
        const focused = window.document.activeElement;
        if (focused === invoker || focused === window.document.body) editorRef.current?.focus();
        if (
          current.revision.id !== source.revision.id ||
          current.markdown !== source.markdown ||
          offset === null ||
          !editorRef.current?.revealReadingOffset(source.markdown, offset)
        ) {
          setPageError('読んでいた段落を編集画面に表示できませんでした。');
        }
      });
    });
  }

  const beginSelection = useCallback(() => {
    const intent = coordinator.beginSelection();
    continueRequestRef.current = undefined;
    setWritingContinue(undefined);
    setPendingContinue(undefined);
    setEvidenceJump(undefined);
    return intent;
  }, [coordinator, setEvidenceJump]);

  const selectDocument = useCallback(
    async (nextId: string, position?: ContinuePosition, replaceRoute = false, keepReference = false): Promise<boolean> => {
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
          const request = { projectId, documentId: nextId, intent: protectedIntent, position };
          if (alreadyOpen) {
            // No document-opened event follows. Bind before yielding to a possible reauthentication.
            applyContinueRequest(request, capturePositionRequest(coordinator, protectedIntent));
          } else {
            continueRequestRef.current = request;
            setPendingContinue(protectedIntent);
          }
        },
        onSettled: settledIntent => setPendingContinue(current => (current === settledIntent ? undefined : current)),
      });
      if (result.blocked) {
        const message = navigationBlockMessage(result.blocked);
        if (message) setPageError(message);
      }
      if (result.error !== undefined) setPageError(result.error instanceof Error ? result.error.message : '文書を開けませんでした。');
      if (!result.opened && continueRequestRef.current?.intent === intent) continueRequestRef.current = undefined;
      if (result.opened && position && result.current) requestPanel({ id: 'editor', keepReference });
      return result.opened && result.current;
    },
    [applyContinueRequest, beginSelection, coordinator, documentId, projectId, projectIdRef, requestPanel, setPageError],
  );

  const consumeWritingContinue = useCallback(
    (position: ManuscriptPosition) => {
      const request = writingContinue;
      if (!request || request.position !== position) return false;
      setWritingContinue(pending => (pending === request ? undefined : pending));
      const editor = editorRef.current;
      if (!editor || editor.isComposing()) return false;
      const current = coordinator.readSession();
      return request.isCurrent() && current?.document.id === request.documentId && current.document.projectId === request.projectId;
    },
    [coordinator, editorRef, writingContinue],
  );

  const reportCursorPosition = (reportedDocumentId: string, read: () => ManuscriptCaret): void => {
    if (coordinator.readSession()?.document.id === reportedDocumentId) editorPositionVersionRef.current += 1;
    resume.onWritingPosition(reportedDocumentId, read);
  };

  return {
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
    writingContinue,
    consumeWritingContinue,
    hideEditor: pendingContinue !== undefined && pendingContinue === coordinator.currentSelectionIntent(),
  };
}

/** Find the first visible paragraph in flow order, preferring the end when the reader has reached it. */
function visibleReadingOffset(reader: HTMLElement, direction: 'horizontal' | 'vertical'): number | null {
  const panel = reader.closest('.st-workspace-panel-body,.st-workspace-float-content');
  const bounds = panel?.getBoundingClientRect();
  if (!bounds) return null;
  const left = Math.max(0, bounds.left);
  const right = Math.min(window.innerWidth, bounds.right);
  const toolbar = panel?.querySelector('.pg-editor-actions');
  const top = Math.max(0, bounds.top, toolbar?.getBoundingClientRect().bottom ?? 0);
  const bottom = Math.min(window.innerHeight, bounds.bottom);
  if (left >= right || top >= bottom) return null;

  const lines = reader.getElementsByClassName('ruby-line');
  const visible = (line: Element | undefined) => {
    const rect = line?.getBoundingClientRect();
    return rect && rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom;
  };
  let low = 0;
  let high = lines.length - 1;
  if (!visible(lines[0]) && visible(lines[high])) low = high;
  // Avoid measuring every paragraph of a long manuscript.
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const rect = lines[mid].getBoundingClientRect();
    if (direction === 'vertical' ? rect.left >= right : rect.bottom <= top) low = mid + 1;
    else high = mid;
  }
  const line = lines[low];
  if (!visible(line)) return null;
  const start = line.getAttribute('data-source-start');
  return start === null ? null : Number(start);
}
