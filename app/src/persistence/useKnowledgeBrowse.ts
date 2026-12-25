import { codePointLimitMessage } from '@codexia/contracts';
import type { KnowledgeNode } from '@codexia/persistence-contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';

const KNOWLEDGE_TYPES_WITH_LABELS = ['person', 'place', 'event', 'setting', 'term'];

/** `q` limit of `persistence_nodes_get`; a longer filter is reported instead of being sent. */
export const KNOWLEDGE_QUERY_MAX_LENGTH = 128;

/** Owns both pages of one project/filter read; a replacement read abandons its pending page too. */
export function useKnowledgeBrowse(coordinator: WorkspaceAuthoringCoordinator, projectId: string, sessionBlocked: boolean) {
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [list, setList] = useState<{ nodes: KnowledgeNode[]; nextCursor: string | null; complete: boolean }>({
    nodes: [],
    nextCursor: null,
    complete: false,
  });
  const [listLoading, setListLoading] = useState(false);
  const [pageLoading, setPageLoading] = useState(false);
  const [listError, setListError] = useState('');

  const browseRef = useRef<{ controller: AbortController; timer: number | null } | null>(null);
  const pageControllerRef = useRef<AbortController | null>(null);

  const stopBrowse = useCallback(() => {
    const running = browseRef.current;
    if (running) {
      if (running.timer !== null) window.clearTimeout(running.timer);
      running.controller.abort();
    }
    browseRef.current = null;
    pageControllerRef.current?.abort();
    pageControllerRef.current = null;
  }, []);

  const runBrowse = useCallback(
    (targetProject: string, filters: { q: string; type: string; status: string }, delayMs: number) => {
      stopBrowse();
      setPageLoading(false);
      setList({ nodes: [], nextCursor: null, complete: false });
      setListError('');
      if (!targetProject) {
        setListLoading(false);
        return;
      }
      const excess = codePointLimitMessage(filters.q, KNOWLEDGE_QUERY_MAX_LENGTH);
      if (excess) {
        setListLoading(false);
        setListError(`検索語は${excess}`);
        return;
      }
      setListLoading(true);
      const controller = new AbortController();
      const run = () => {
        void api
          .persistenceKnowledgePage(targetProject, filters, controller.signal)
          .then(result => {
            if (controller.signal.aborted || coordinator.isSessionBlocked()) return;
            setList({ nodes: result.nodes, nextCursor: result.nextCursor, complete: result.nextCursor === null });
            setListError('');
          })
          .catch((cause: unknown) => {
            if (!controller.signal.aborted) setListError(cause instanceof Error ? cause.message : '知識一覧を読み込めませんでした。');
          })
          .finally(() => {
            if (!controller.signal.aborted) setListLoading(false);
          });
      };
      const entry: { controller: AbortController; timer: number | null } = { controller, timer: null };
      browseRef.current = entry;
      if (delayMs > 0)
        entry.timer = window.setTimeout(() => {
          entry.timer = null;
          run();
        }, delayMs);
      else run();
    },
    [coordinator, stopBrowse],
  );
  // Write completions refresh the active browse key, not the filters their own render captured.
  const liveRef = useRef({ projectId, q: '', type: '', status: '' });
  useEffect(() => {
    liveRef.current = { projectId, q: query, type: typeFilter, status: statusFilter };
  });
  const restartBrowse = useCallback(() => {
    const live = liveRef.current;
    runBrowse(live.projectId, { q: live.q, type: live.type, status: live.status }, 0);
  }, [runBrowse]);

  // The list follows its key: the project and the filters.
  useEffect(() => {
    if (sessionBlocked) return;
    runBrowse(projectId, { q: query, type: typeFilter, status: statusFilter }, 200);
    return stopBrowse;
  }, [runBrowse, projectId, query, typeFilter, statusFilter, stopBrowse, sessionBlocked]);

  const loadMore = useCallback(() => {
    const cursor = list.nextCursor;
    if (!projectId || !cursor || pageLoading || !browseRef.current) return;
    const browse = browseRef.current;
    const controller = new AbortController();
    pageControllerRef.current = controller;
    // A new list read, a filter change or a project change abandons this page as well.
    const isCurrent = () => !controller.signal.aborted && browseRef.current === browse && !coordinator.isSessionBlocked();
    setPageLoading(true);
    void api
      .persistenceKnowledgePage(projectId, { q: query, type: typeFilter, status: statusFilter, cursor }, controller.signal)
      .then(result => {
        if (!isCurrent()) return;
        setList(current => ({
          nodes: [...current.nodes, ...result.nodes],
          nextCursor: result.nextCursor,
          complete: result.nextCursor === null,
        }));
        setListError('');
      })
      .catch((cause: unknown) => {
        if (isCurrent()) setListError(cause instanceof Error ? cause.message : '知識一覧を読み込めませんでした。');
      })
      .finally(() => {
        if (pageControllerRef.current === controller) pageControllerRef.current = null;
        if (isCurrent()) setPageLoading(false);
      });
  }, [coordinator, projectId, list.nextCursor, pageLoading, query, typeFilter, statusFilter]);

  useEffect(
    () => () => {
      setList({ nodes: [], nextCursor: null, complete: false });
    },
    [projectId],
  );

  const extraTypes = useMemo(
    () => [...new Set(list.nodes.map(node => node.type))].filter(candidate => !KNOWLEDGE_TYPES_WITH_LABELS.includes(candidate)).sort(),
    [list.nodes],
  );

  return {
    browse: {
      nodes: list.nodes,
      query,
      typeFilter,
      statusFilter,
      setQuery,
      setTypeFilter,
      setStatusFilter,
      nextCursor: list.nextCursor,
      complete: list.complete,
      listLoading,
      pageLoading,
      listError,
      loadMore,
      extraTypes,
    },
    restartBrowse,
  };
}
