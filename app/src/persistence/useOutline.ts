import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { type Dispatch, type SetStateAction, useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { api } from '../api';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';

/**
 * The Outline feature. It owns the document list of the open project (what the outline shows and what the
 * structure commands and the Knowledge inspector read), whether that list is ready, why it could not be read,
 * and how the author looks at it (search text, zoom root, focused row, collapsed rows).
 *
 * The key of the read is `projectId` and the freshness of the page. Leaving the key abandons the read that is
 * still waiting and forgets the list of the previous project. The workspace owns the selection of a document and
 * is told when a list arrived (`onLoaded`) so that it can choose what to open; the Outline never opens one.
 * The one read of a project's documents is `fetch`; the structure workflows of the workspace use it instead of
 * issuing their own, and commit what they read through `commit` or `fail`.
 */
export interface OutlineScope {
  readonly projectId: string;
  readonly sessionBlocked: boolean;
  /** Advances when the page returns or the open document is revalidated. */
  readonly freshness: number;
  /** The selected document, whose ancestors are expanded when the list or the selection changes. */
  readonly selectedDocumentId: string;
}

export interface OutlineListeners {
  /** A read for `projectId` is about to start. `changed` is true when the project differs from the last read. */
  readonly onStart: (projectId: string, changed: boolean) => void;
  /** The list of the open project arrived. */
  readonly onLoaded: (projectId: string, documents: PersistenceDocument[]) => void;
}

export interface Outline {
  readonly documents: PersistenceDocument[];
  /** The project whose list `documents` is; empty while the list is being read or could not be read. */
  readonly readyProject: string;
  readonly error: string;
  readonly loading: boolean;
  /** Reads the list again after a change in the project (an applied ChangeSet, a new note). */
  refresh(): void;
  /** The one read of a project's documents. Resolves with the list and applies nothing. */
  fetch(projectId: string): Promise<PersistenceDocument[]>;
  /** Shows a list that `fetch` returned, if the outline is still on that project. */
  commit(projectId: string, documents: PersistenceDocument[]): void;
  /** The list could not be read after a change that was committed: the outline is not ready. */
  fail(projectId: string, message: string, keepReady?: boolean): void;
  /** `fetch` and `commit`, or `fail` with `failurePrefix` and the reason. Resolves with the list, or null. */
  readAfterChange(projectId: string, failurePrefix: string): Promise<PersistenceDocument[] | null>;
  /** Clears the message of the last read. */
  clearError(): void;
  readonly view: {
    readonly query: string;
    readonly setQuery: (value: string) => void;
    readonly zoomRoot: string | null;
    readonly setZoomRoot: (value: string | null) => void;
    readonly focusedId: string;
    readonly setFocusedId: (value: string) => void;
    readonly collapsedIds: Set<string>;
    readonly setCollapsedIds: Dispatch<SetStateAction<Set<string>>>;
    /** Forgets the search, the zoom and the focus (a project switch). */
    reset(): void;
  };
}

export function useOutline(coordinator: WorkspaceAuthoringCoordinator, scope: OutlineScope, listeners: OutlineListeners): Outline {
  const { projectId, sessionBlocked, freshness, selectedDocumentId } = scope;
  const [documents, setDocuments] = useState<PersistenceDocument[]>([]);
  const [readyProject, setReadyProject] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const [zoomRoot, setZoomRoot] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState('');
  const loadedProjectRef = useRef<string | null>(null);
  const lastExpandedRef = useRef('');
  const controllerRef = useRef<AbortController | null>(null);
  // A change of the project ends every result that was still on its way for the previous one.
  const projectEpochRef = useRef(0);

  const onStart = useEffectEvent(listeners.onStart);
  const onLoaded = useEffectEvent(listeners.onLoaded);

  const start = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setReadyProject('');
    setError('');
    if (!projectId) {
      setDocuments([]);
      loadedProjectRef.current = null;
      setLoading(false);
      onStart('', true);
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    const changed = loadedProjectRef.current !== projectId;
    onStart(projectId, changed);
    if (changed) {
      loadedProjectRef.current = projectId;
      setDocuments([]);
    }
    void api
      .persistenceDocuments(projectId, undefined, controller.signal)
      .then(result => {
        if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
        setDocuments(result.documents);
        setReadyProject(projectId);
        onLoaded(projectId, result.documents);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '作品の内容を読み込めませんでした。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  }, [coordinator, projectId]);

  // The list follows its key. Leaving it, losing the session or unmounting abandons the read.
  useEffect(() => {
    if (sessionBlocked) return;
    start();
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [start, freshness, sessionBlocked]);

  useEffect(
    () => () => {
      projectEpochRef.current += 1;
    },
    [projectId],
  );

  const refresh = useCallback(() => {
    if (!coordinator.isSessionBlocked()) start();
  }, [coordinator, start]);

  const fetchDocuments = useCallback(async (target: string) => (await api.persistenceDocuments(target)).documents, []);

  const commit = useCallback(
    (target: string, next: PersistenceDocument[]) => {
      if (target !== projectId) return;
      setDocuments(next);
      setReadyProject(target);
      setError('');
    },
    [projectId],
  );

  const fail = useCallback(
    (target: string, message: string, keepReady = false) => {
      if (target !== projectId) return;
      if (!keepReady) setReadyProject('');
      setError(message);
    },
    [projectId],
  );

  const readAfterChange = useCallback(
    async (target: string, failurePrefix: string): Promise<PersistenceDocument[] | null> => {
      const epoch = projectEpochRef.current;
      try {
        const next = await fetchDocuments(target);
        if (projectEpochRef.current !== epoch) return null;
        commit(target, next);
        return next;
      } catch (cause) {
        if (projectEpochRef.current === epoch) fail(target, `${failurePrefix}${cause instanceof Error ? cause.message : ''}`);
        return null;
      }
    },
    [commit, fail, fetchDocuments],
  );

  // The ancestors of the selected document are expanded once per selection and tree shape, so that opening a
  // document from elsewhere (a link, the route) shows it in the outline.
  useEffect(() => {
    if (!selectedDocumentId || !projectId) {
      lastExpandedRef.current = '';
      return;
    }
    const byId = new Map<string, PersistenceDocument>(
      documents.filter(document => document.projectId === projectId).map(document => [document.id, document]),
    );
    const selected = byId.get(selectedDocumentId);
    if (!selected) return; // A route can select a document before the list arrives.
    const ancestors: string[] = [];
    const visited = new Set<string>([selectedDocumentId]);
    let parent = selected.parentId ? byId.get(selected.parentId) : undefined;
    while (parent && !visited.has(parent.id)) {
      ancestors.push(parent.id);
      visited.add(parent.id);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    const signature = JSON.stringify([projectId, selectedDocumentId, ancestors]);
    if (lastExpandedRef.current === signature) return;
    lastExpandedRef.current = signature;
    setCollapsedIds(current => {
      if (!ancestors.some(id => current.has(id))) return current;
      const next = new Set(current);
      for (const id of ancestors) next.delete(id);
      return next;
    });
  }, [documents, selectedDocumentId, projectId]);

  const reset = useCallback(() => {
    setQuery('');
    setZoomRoot(null);
    setFocusedId('');
  }, []);
  const clearError = useCallback(() => setError(''), []);

  return {
    documents,
    readyProject,
    error,
    loading,
    refresh,
    fetch: fetchDocuments,
    commit,
    fail,
    readAfterChange,
    clearError,
    view: { query, setQuery, zoomRoot, setZoomRoot, focusedId, setFocusedId, collapsedIds, setCollapsedIds, reset },
  };
}
