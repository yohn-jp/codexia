import type { Project as PersistenceProject } from '@codexia/persistence-contracts';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { api } from '../api';
import { parseApplicationLocation } from '../application/navigation';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { createLatestRead } from './latest-read';

/**
 * The library feature. It owns the read state of the author's works: the loaded pages, whether the first page
 * has arrived, the cursor, and the loading of a page. It also reads the work a deep link names when that work
 * is not on a loaded page.
 *
 * The key of the page read is the author scope (the coordinator of this author) and the freshness of the page;
 * the key of a single work read is the selected project. A request that the key has outdated is aborted, and
 * a result is never applied to another key. The library never selects a work: the workspace owns the
 * selection and is told when a deep link or the first page suggests one.
 */
export interface LibraryScope {
  readonly projectId: string;
  readonly sessionBlocked: boolean;
  /** Advances when the page returns or the open document is revalidated. */
  readonly freshness: number;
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
  /** Reads the next page, or the first one when none has arrived. */
  loadMore(): void;
  /** Shows a work that a command created or imported, or replaces the one the library already holds. */
  upsert(project: PersistenceProject): void;
  /** Reads one work again (after a ChangeSet was applied). Resolves when it settled; rejects with the reason. */
  reload(projectId: string): Promise<void>;
}

export function useProjectLibrary(coordinator: WorkspaceAuthoringCoordinator, scope: LibraryScope, listeners: LibraryListeners): Library {
  const { projectId, sessionBlocked, freshness } = scope;
  const [projects, setProjects] = useState<PersistenceProject[]>([]);
  const [pageReady, setPageReady] = useState(false);
  const [pageLoading, setPageLoading] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const pageControllerRef = useRef<AbortController | null>(null);
  // Which read of a work's record may still be adopted. A page read, a newer reload, a change of the selected work,
  // a lost session or an unmount ends the older ones.
  const [recordReads] = useState(createLatestRead);

  const onSuggested = useEffectEvent(listeners.onSuggested);

  // The first page follows the freshness of the page; a deep link needs no page to choose its work.
  useEffect(() => {
    if (sessionBlocked) return;
    const controller = new AbortController();
    pageControllerRef.current?.abort();
    pageControllerRef.current = controller;
    // The address is read when the page is read, not on every render. A deep link needs no page to choose its work.
    const deepLinkProjectId = parseApplicationLocation(window.location.href)?.resource?.projectId;
    if (deepLinkProjectId) {
      setPageLoading(false);
      onSuggested(deepLinkProjectId, 'deep-link');
      setError('');
      return () => {
        pageControllerRef.current?.abort();
        pageControllerRef.current = null;
      };
    }
    recordReads.begin();
    setPageLoading(true);
    void api
      .persistenceProjectPage(200, undefined, controller.signal)
      .then(page => {
        if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
        setProjects(page.projects);
        setPageReady(true);
        setNextCursor(page.nextCursor);
        const first = page.projects[0]?.id;
        if (first) onSuggested(first, 'first-page');
        setError('');
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '作品一覧を読み込めませんでした。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setPageLoading(false);
      });
    return () => {
      pageControllerRef.current?.abort();
      pageControllerRef.current = null;
    };
  }, [coordinator, freshness, sessionBlocked, recordReads]);

  const known = projects.some(candidate => candidate.id === projectId);
  // The selected work may not be on a loaded page (a deep link): it is read by its own key.
  useEffect(
    () => () => recordReads.invalidate(),
    // The selected work, the session and the freshness of the page are the key of a record read.
    [projectId, sessionBlocked, freshness, recordReads],
  );
  useEffect(() => {
    if (sessionBlocked || !projectId || known) return;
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
        setError('');
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(
            `指定された作品 (${projectId}) を読み込めませんでした。${cause instanceof Error ? cause.message : '作品を取得できませんでした。'}`,
          );
      });
    return () => controller.abort();
  }, [coordinator, projectId, known, sessionBlocked]);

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

  return { projects, pageReady, pageLoading, nextCursor, error, loadMore, upsert, reload };
}
