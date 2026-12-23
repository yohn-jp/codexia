import type { Project as PersistenceProject } from '@codexia/persistence-contracts';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { parseApplicationLocation } from '../application/navigation';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { createLatestRead } from './latest-read';

/**
 * The library feature. It owns the read state of the author's works: the loaded pages, whether the first page
 * has arrived, the cursor, and the loading of a page. It also reads the work a deep link names when that work
 * is not on a loaded page.
 *
 * The key of the page read is the author scope (the coordinator of this author); a returning page asks for a new read through `revalidate`;
 * the key of a single work read is the selected project. A request that the key has outdated is aborted, and
 * a result is never applied to another key. The library never selects a work: the workspace owns the
 * selection and is told when a deep link or the first page suggests one.
 */
export interface LibraryScope {
  readonly projectId: string;
  readonly sessionBlocked: boolean;
}

export interface LibraryListeners {
  /** A work to select: the deep link, or the first work of the first page when nothing is selected. */
  readonly onSuggested: (projectId: string, source: 'deep-link' | 'first-page') => void;
}

export interface Library {
  readonly projects: PersistenceProject[];
  readonly pageReady: boolean;
  readonly pageLoading: boolean;
  readonly nextCursor: string | null;
  /** Why the last read of the works failed. Owned here: no other feature's result clears or sets it. */
  readonly error: string;
  /** Why the selected work's own read failed; empty while it is loading or once the work is held. Independent of the list. */
  readonly workError: string;
  /** Reads the selected work again after its own read failed. The selection is not changed. */
  retryWork(): void;
  /** Reads the next page, or the first one when none has arrived. */
  loadMore(): void;
  /** Shows a work that a command created or imported, or replaces the one the library already holds. */
  upsert(project: PersistenceProject): void;
  /** Reads the first page again (the page returned, or the open document was revalidated). */
  revalidate(): void;
  /**
   * Starts the list over from the first page at the author's request. A work updated while later pages were
   * being loaded moves ahead of the cursor, so only a read from the top finds it again.
   */
  refresh(): void;
  /** Reads one work again (after a ChangeSet was applied). Resolves when it settled; rejects with the reason. */
  reload(projectId: string): Promise<void>;
}

export function useProjectLibrary(coordinator: WorkspaceAuthoringCoordinator, scope: LibraryScope, listeners: LibraryListeners): Library {
  const { projectId, sessionBlocked } = scope;
  const [projects, setProjects] = useState<PersistenceProject[]>([]);
  const [pageReady, setPageReady] = useState(false);
  const [pageLoading, setPageLoading] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState('');
  // The failure of the selected work's own read. A list read that succeeds does not clear it.
  const [failedWork, setFailedWork] = useState<{ projectId: string; message: string } | null>(null);
  const [workAttempt, setWorkAttempt] = useState(0);
  const pageControllerRef = useRef<AbortController | null>(null);
  // Which read of a work's record may still be adopted. A page read, a newer reload, a change of the selected work,
  // a lost session or an unmount ends the older ones.
  const [recordReads] = useState(createLatestRead);

  // The workspace's latest suggestion handler, read when a result arrives (after the render that started the read).
  const suggest = useRef(listeners.onSuggested);
  const selected = useRef(projectId);
  useLayoutEffect(() => {
    suggest.current = listeners.onSuggested;
    selected.current = projectId;
  });

  // Reads the first page. The mount, a returning page, a revalidation request and a refresh all come here; a newer
  // read abandons the older, and the effect below abandons the read that the session or the scope outlives.
  const readFirstPage = useCallback(
    (followDeepLink: boolean) => {
      const controller = new AbortController();
      pageControllerRef.current?.abort();
      pageControllerRef.current = controller;
      // The address is read when the page is read, not on every render. A deep link needs no page to choose its work.
      const deepLinkProjectId = followDeepLink ? parseApplicationLocation(window.location.href)?.resource?.projectId : undefined;
      if (deepLinkProjectId) {
        setPageLoading(false);
        suggest.current(deepLinkProjectId, 'deep-link');
        setError('');
        return;
      }
      recordReads.begin();
      setPageLoading(true);
      void api
        .persistenceProjectPage(200, undefined, controller.signal)
        .then(page => {
          if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
          setProjects(current => {
            // The selected work may lie beyond the first page: it stays held while further pages remain.
            const held = page.nextCursor ? current.find(item => item.id === selected.current) : undefined;
            return held && !page.projects.some(item => item.id === held.id) ? [...page.projects, held] : page.projects;
          });
          setPageReady(true);
          setNextCursor(page.nextCursor);
          const first = page.projects[0]?.id;
          if (first) suggest.current(first, 'first-page');
          setError('');
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '作品一覧を読み込めませんでした。');
        })
        .finally(() => {
          if (!controller.signal.aborted) setPageLoading(false);
        });
    },
    [coordinator, recordReads],
  );

  const startFirstPage = useEffectEvent(readFirstPage);
  useEffect(() => {
    if (sessionBlocked) return;
    startFirstPage(true);
    return () => {
      pageControllerRef.current?.abort();
      pageControllerRef.current = null;
    };
  }, [sessionBlocked]);

  const revalidate = useCallback(() => {
    if (!coordinator.isSessionBlocked()) readFirstPage(true);
  }, [coordinator, readFirstPage]);

  const refresh = useCallback(() => {
    if (!coordinator.isSessionBlocked()) readFirstPage(false);
  }, [coordinator, readFirstPage]);

  const known = projects.some(candidate => candidate.id === projectId);
  // The selected work may not be on a loaded page (a deep link): it is read by its own key.
  useEffect(
    () => () => recordReads.invalidate(),
    // The selected work and the session are the key of a record read.
    [projectId, sessionBlocked, recordReads],
  );
  useEffect(() => {
    if (sessionBlocked || !projectId) return;
    setFailedWork(null);
    if (known) return;
    const controller = new AbortController();
    void api
      .persistenceProject(projectId, controller.signal)
      .then(({ project }) => {
        if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
        setProjects(current =>
          current.some(item => item.id === project.id)
            ? current.map(item => (item.id === project.id ? project : item))
            : [project, ...current],
        );
        setFailedWork(null);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setFailedWork({
            projectId,
            message: `指定された作品 (${projectId}) を読み込めませんでした。${cause instanceof Error ? cause.message : '作品を取得できませんでした。'}`,
          });
      });
    return () => controller.abort();
  }, [coordinator, projectId, known, sessionBlocked, workAttempt]);
  const retryWork = useCallback(() => setWorkAttempt(attempt => attempt + 1), []);

  const loadMore = useCallback(() => {
    if (pageLoading || (pageReady && !nextCursor)) return;
    const cursor = pageReady ? (nextCursor ?? undefined) : undefined;
    pageControllerRef.current?.abort();
    const controller = new AbortController();
    pageControllerRef.current = controller;
    recordReads.begin();
    setPageLoading(true);
    void api
      .persistenceProjectPage(200, cursor, controller.signal)
      .then(page => {
        if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
        setProjects(current => {
          const byId = new Map(current.map(project => [project.id, project]));
          for (const project of page.projects) byId.set(project.id, project);
          return [...byId.values()];
        });
        setPageReady(true);
        setNextCursor(page.nextCursor);
        const first = page.projects[0]?.id;
        if (first) listeners.onSuggested(first, 'first-page');
        setError('');
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '作品一覧を読み込めませんでした。');
      })
      .finally(() => {
        if (pageControllerRef.current === controller) pageControllerRef.current = null;
        if (!controller.signal.aborted) setPageLoading(false);
      });
  }, [coordinator, listeners, nextCursor, pageLoading, pageReady, recordReads]);

  const upsert = useCallback((project: PersistenceProject) => {
    setProjects(current =>
      current.some(item => item.id === project.id) ? current.map(item => (item.id === project.id ? project : item)) : [project, ...current],
    );
  }, []);

  const reload = useCallback(
    async (target: string): Promise<void> => {
      const ticket = recordReads.begin();
      try {
        const { project } = await api.persistenceProject(target);
        if (!ticket.isCurrent() || coordinator.isSessionBlocked()) return;
        setProjects(current => current.map(item => (item.id === target ? project : item)));
      } catch (cause) {
        if (ticket.isCurrent() && !coordinator.isSessionBlocked()) throw cause;
      }
    },
    [coordinator, recordReads],
  );

  const workError = failedWork?.projectId === projectId ? failedWork.message : '';
  return {
    projects,
    pageReady,
    pageLoading,
    nextCursor,
    error: [error, workError].filter(Boolean).join(' '),
    workError,
    retryWork,
    loadMore,
    upsert,
    reload,
    revalidate,
    refresh,
  };
}
