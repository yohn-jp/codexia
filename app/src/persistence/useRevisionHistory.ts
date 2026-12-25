import type { DocumentRevisionSummary } from '@codexia/persistence-contracts';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../api';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';

/**
 * The Revision history feature. It owns the read state of the history pages of the open document: whether the
 * list is shown, the loaded pages, the cursor, and the loading and error of the page request. Nothing else
 * reads or writes it; the workspace only sends `toggle`, `loadMore` and `reset`.
 *
 * The key of the read is `projectId` and the open document session of the coordinator. A change of the project,
 * of the document or of the head revision discards the pages that were requested for the old key, and aborts the
 * request that is still waiting. Aborting abandons the wait; it does not undo anything on the server.
 */
export interface RevisionHistory {
  readonly open: boolean;
  readonly revisions: readonly DocumentRevisionSummary[];
  readonly cursor: string | null;
  readonly loading: boolean;
  readonly error: string;
  /** Opens the first page of the open document's history, or closes the list. */
  toggle(): void;
  loadMore(): void;
  /** Reads the first page again after a failed read. */
  retry(): void;
  /** Closes the list and forgets every page. Pending requests are abandoned. */
  reset(): void;
}

export function useRevisionHistory(
  coordinator: WorkspaceAuthoringCoordinator,
  projectId: string,
  sessionBlocked: boolean,
): RevisionHistory {
  const [open, setOpen] = useState(false);
  const [revisions, setRevisions] = useState<DocumentRevisionSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Identifies the request that owns the page state. A newer request, `reset` and a key change end it.
  const sequenceRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  // The head the shown (or requested) pages belong to.
  const pagedHeadRef = useRef('');
  const headRevisionId = useSyncExternalStore(coordinator.subscribe, () => coordinator.readSession()?.revision.id);

  const abandon = useCallback(() => {
    sequenceRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const clear = useCallback(() => {
    setOpen(false);
    setRevisions([]);
    setCursor(null);
    setLoading(false);
    setError('');
  }, []);

  const reset = useCallback(() => {
    abandon();
    clear();
  }, [abandon, clear]);

  // The history of one project is not the history of another, and a page read under a lost session is not shown
  // after the same author resumes. Leaving a key, losing the session or unmounting ends its requests and the list.
  useEffect(
    () => () => {
      abandon();
      clear();
    },
    [projectId, sessionBlocked, abandon, clear],
  );

  const loadPage = useCallback(
    async (before: string | undefined, replace: boolean): Promise<void> => {
      const requested = coordinator.readSession();
      if (!requested || !projectId || coordinator.isSessionBlocked() || requested.document.projectId !== projectId) return;
      const requestedDocumentId = requested.document.id;
      const requestedRevisionId = requested.revision.id;
      pagedHeadRef.current = requestedRevisionId;
      const documentSession = coordinator.capture();
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      const sequence = ++sequenceRef.current;
      const ownsState = () => sequence === sequenceRef.current && !controller.signal.aborted;
      const sameDocument = () => {
        const latest = coordinator.readSession();
        return (
          ownsState() &&
          !coordinator.isSessionBlocked() &&
          documentSession.isCurrent() &&
          latest?.document.projectId === projectId &&
          latest.document.id === requestedDocumentId
        );
      };
      const isCurrent = () => sameDocument() && coordinator.readSession()?.revision.id === requestedRevisionId;
      setLoading(true);
      setError('');
      try {
        const page = await api.persistenceRevisions(projectId, requestedDocumentId, 50, before, controller.signal);
        if (!isCurrent()) return;
        setRevisions(current => {
          if (replace) return [...page.revisions];
          const seen = new Set(current.map(revision => revision.id));
          return [...current, ...page.revisions.filter(revision => !seen.has(revision.id))];
        });
        setCursor(page.nextBefore);
      } catch (cause) {
        if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Revision履歴を読み込めませんでした。');
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
        // A page that is no longer shown must not leave the list waiting for it.
        if (ownsState()) setLoading(false);
      }
    },
    [coordinator, projectId],
  );

  // A save moves the head while the list is open: the pages of the old head are replaced by the first page.
  useEffect(() => {
    if (!open || !headRevisionId || headRevisionId === pagedHeadRef.current) return;
    setRevisions([]);
    setCursor(null);
    setError('');
    void loadPage(undefined, true);
  }, [headRevisionId, open, loadPage]);

  const toggle = useCallback(() => {
    if (open) {
      reset();
      return;
    }
    const requested = coordinator.readSession();
    if (!projectId || !requested || requested.document.projectId !== projectId) return;
    setOpen(true);
    setRevisions([]);
    setCursor(null);
    setError('');
    void loadPage(undefined, true);
  }, [coordinator, loadPage, open, projectId, reset]);

  const loadMore = useCallback(() => {
    if (!cursor || loading) return;
    void loadPage(cursor, false);
  }, [cursor, loadPage, loading]);

  const retry = useCallback(() => void loadPage(undefined, true), [loadPage]);

  return { open, revisions, cursor, loading, error, toggle, loadMore, retry, reset };
}
