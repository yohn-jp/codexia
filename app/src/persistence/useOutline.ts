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

export interface OutlineRead {
  readonly documents: PersistenceDocument[];
  /** Adopts the list if this read is still the newest of its project. Returns whether it was adopted. */
  commit(): boolean;
}

export interface Outline {
  readonly documents: PersistenceDocument[];
  /** The project whose list `documents` is; empty while the list is being read or could not be read. */
  readonly readyProject: string;
  readonly error: string;
  readonly loading: boolean;
  /** Reads the list again after a change in the project (an applied ChangeSet, a new note). */
  refresh(): void;
  /**
   * Reads a project's documents for a workflow that changed them. There is one read at a time: a newer read
   * (this one, or the outline's own) abandons the older, and only the newest result is adopted. With
   * `apply: false` the result is held until `commit()`, for a workflow that must protect the open manuscript
   * first; `commit()` adopts it only while it is still the newest read. Resolves with the read, or null when it
   * failed (after showing `failurePrefix` and the reason) or was replaced.
   */
  read(projectId: string, options: { failurePrefix: string; apply: boolean }): Promise<OutlineRead | null>;
  /** The list could not be shown after a change that was committed. `keepReady` leaves the adopted list in place. */
  fail(projectId: string, message: string, keepReady?: boolean): void;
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
  // The newest read of the list. It stays after that read settled, so its result can still be adopted later.
  const newestRef = useRef<AbortController | null>(null);
  // A change of the project ends every result that was still on its way for the previous one.
  const projectEpochRef = useRef(0);

  const onStart = useEffectEvent(listeners.onStart);
  const onLoaded = useEffectEvent(listeners.onLoaded);

  // Every read of the list goes through here. A newer read abandons the older; a result is adopted only while it
  // is the newest, the session is live and the project has not changed since it started.
  const run = useCallback(
    (target: string, failurePrefix: string | null, apply: boolean): Promise<OutlineRead | null> => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      newestRef.current = controller;
      const epoch = projectEpochRef.current;
      const isNewest = () =>
        newestRef.current === controller &&
        !controller.signal.aborted &&
        projectEpochRef.current === epoch &&
        !coordinator.isSessionBlocked();
      setLoading(true);
      return api
        .persistenceDocuments(target, undefined, controller.signal)
        .then(result => {
          if (!isNewest()) return null;
          const adopt = (): boolean => {
            if (!isNewest()) return false;
            setDocuments(result.documents);
            setReadyProject(target);
            setError('');
            return true;
          };
          if (apply && adopt()) onLoaded(target, result.documents);
          return { documents: result.documents, commit: apply ? () => isNewest() : adopt };
        })
        .catch((cause: unknown) => {
          if (isNewest()) {
            setReadyProject('');
            setError(`${failurePrefix ?? ''}${cause instanceof Error ? cause.message : '作品の内容を読み込めませんでした。'}`);
          }
          return null;
        })
        .finally(() => {
          // The newest read ends the loading state; an older one that was replaced leaves it to its replacement.
          if (controllerRef.current === controller) {
            controllerRef.current = null;
            setLoading(false);
          }
        });
    },
    [coordinator],
  );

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
    const changed = loadedProjectRef.current !== projectId;
    onStart(projectId, changed);
    if (changed) {
      loadedProjectRef.current = projectId;
      setDocuments([]);
    }
    void run(projectId, null, true);
  }, [projectId, run]);

  // The list follows its key. Leaving it, losing the session or unmounting abandons the read.
  useEffect(() => {
    if (sessionBlocked) return;
    start();
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
      // A read that settled but was not adopted yet is not adopted after the key changed or the session was lost.
      newestRef.current = null;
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

  const read = useCallback(
    (target: string, options: { failurePrefix: string; apply: boolean }) => {
      if (target !== projectId || coordinator.isSessionBlocked()) return Promise.resolve(null);
      return run(target, options.failurePrefix, options.apply);
    },
    [coordinator, projectId, run],
  );

  const fail = useCallback(
    (target: string, message: string, keepReady = false) => {
      if (target !== projectId || coordinator.isSessionBlocked()) return;
      if (!keepReady) setReadyProject('');
      setError(message);
    },
    [projectId, coordinator],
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
    read,
    fail,
    clearError,
    view: { query, setQuery, zoomRoot, setZoomRoot, focusedId, setFocusedId, collapsedIds, setCollapsedIds, reset },
  };
}
