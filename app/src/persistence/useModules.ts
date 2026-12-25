import { type ModuleStatus, type SnapshotId, snapshotKey, type UiContribution } from '@codexia/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EditorSnapshotRead } from '../api';
import { api } from '../api';
import type { EditorTermSpan } from '../editor/terms';
import type { BrowserJournal, JournalProposal } from '../storage/journal';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';

/**
 * The module feature. It owns the read state of the modules of the open project: their status, their UI
 * contributions, the editor snapshot the modules were read against, and the proposals of this author.
 *
 * The key of the read is `authorScope`, `projectId`, the open document and its confirmed revision; a
 * revalidation (`revalidate`, called when the page returns or the document is revalidated) names a new read. A change
 * of the key abandons the read that is still waiting; a result is shown only for the key it was read for, so a
 * project that was left cannot show the modules of the previous one. Abandoning a read does not undo anything.
 */
export interface ModuleFeatureKey {
  readonly projectId: string;
  readonly authorScope: string;
  readonly documentId: string | undefined;
  readonly revisionId: string | undefined;
  readonly sessionBlocked: boolean;
}

export interface ModuleFeature {
  readonly modules: ModuleStatus[];
  readonly contributions: UiContribution[];
  /** The editor snapshot the modules were read against. */
  readonly read: EditorSnapshotRead | null;
  readonly snapshot: SnapshotId | null;
  readonly proposals: JournalProposal[];
  /** In-memory values panels keep for this project and author; replaced when either changes or the session is lost. */
  readonly memory: Map<string, unknown>;
  readonly error: string;
  /** A retry of the failed read is waiting; `error` stays until it settles. */
  readonly retrying: boolean;
  /** Reads everything again after a failed read. */
  retry(): void;
  /** Reads everything again, including the module catalog. A read that is still waiting is replaced. */
  refresh(): Promise<void>;
  /** The page returned or the open document was revalidated: reads again and withholds the older snapshot until then. */
  revalidate(): void;
  /** The term spans the enabled editor-adornment modules report for `text`, against the snapshot the modules were read at. */
  resolveTerms(text: string, signal: AbortSignal): Promise<readonly EditorTermSpan[]>;
}

interface ModuleRead {
  readonly projectId: string;
  readonly authorScope: string;
  /** The document and head the snapshot was read for. */
  readonly documentId: string | undefined;
  readonly revisionId: string | undefined;
  /** The freshness of the page the read was started for. */
  readonly freshness: number;
  readonly modules: ModuleStatus[];
  readonly contributions: UiContribution[];
  readonly read: EditorSnapshotRead;
  readonly proposals: JournalProposal[];
}

const NO_MODULES: ModuleStatus[] = [];
const NO_CONTRIBUTIONS: UiContribution[] = [];
const NO_PROPOSALS: JournalProposal[] = [];

export function useModules(
  coordinator: WorkspaceAuthoringCoordinator,
  journal: BrowserJournal | null,
  key: ModuleFeatureKey,
): ModuleFeature {
  const { projectId, authorScope, documentId, revisionId, sessionBlocked } = key;
  // The identity of the revalidation a snapshot was read for. A revalidation advances it, so the snapshot of the
  // earlier one is not offered until the read that follows. It names a read; it is not a request to read.
  const [freshness, setFreshness] = useState(0);
  const [loaded, setLoaded] = useState<ModuleRead | null>(null);
  const [errorState, setErrorState] = useState<{ projectId: string; message: string; retrying?: boolean } | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  // Statuses and contributions do not follow the open document. They are kept for the project, author and
  // freshness they were read for, so that opening or saving a document reads only what depends on it.
  const catalogRef = useRef<{ key: string; statuses: ModuleStatus[]; catalog: UiContribution[] } | null>(null);
  const memoryKey = JSON.stringify([projectId, authorScope, sessionBlocked]);
  const [held, setHeld] = useState(() => ({ key: memoryKey, memory: new Map<string, unknown>() }));
  if (held.key !== memoryKey) setHeld({ key: memoryKey, memory: new Map() });
  // The project this feature is bound to now. A refresh requested by a panel of another project is ignored, so it
  // cannot abandon the read that belongs to the open one.
  const liveRef = useRef({ projectId, freshness });
  useEffect(() => {
    liveRef.current = { projectId, freshness };
  });

  const readFor = useCallback(
    async (startedFor: number, reuseCatalog: boolean): Promise<void> => {
      if (liveRef.current.projectId !== projectId) return;
      controllerRef.current?.abort();
      controllerRef.current = null;
      if (!projectId) {
        setLoaded(null);
        setErrorState(null);
        return;
      }
      if (coordinator.isSessionBlocked()) return;
      const controller = new AbortController();
      controllerRef.current = controller;
      const isCurrent = () => !controller.signal.aborted && !coordinator.isSessionBlocked();
      const session = coordinator.readSession();
      const openDocumentId = session?.document.projectId === projectId ? session.document.id : undefined;
      const openRevisionId = openDocumentId ? session?.revision.id : undefined;
      const catalogKey = JSON.stringify([projectId, authorScope, startedFor]);
      const kept = reuseCatalog && catalogRef.current?.key === catalogKey ? catalogRef.current : null;
      try {
        const [statuses, catalog, read, remote] = await Promise.all([
          kept ? kept.statuses : api.modules(projectId, controller.signal),
          kept ? kept.catalog : api.contributions(projectId, controller.signal),
          api.moduleSnapshot(projectId, openDocumentId, controller.signal),
          api.proposalStatuses(projectId, controller.signal),
        ]);
        if (!isCurrent()) return;
        catalogRef.current = { key: catalogKey, statuses, catalog };
        if (read.snapshot.projectId !== projectId) throw new Error('作品のRevisionが一致しません。');
        let proposals: JournalProposal[] = [];
        const currentJournal = coordinator.journal();
        if (currentJournal) {
          for (const status of remote.proposals) await currentJournal.putProposal(projectId, authorScope, status.proposal, status);
          proposals = await currentJournal.getProposals(projectId, authorScope);
          if (!isCurrent()) return;
        }
        setLoaded({
          projectId,
          authorScope,
          documentId: openDocumentId,
          revisionId: openRevisionId,
          freshness: startedFor,
          modules: statuses,
          contributions: catalog,
          read,
          proposals,
        });
        setErrorState(null);
      } catch (error) {
        if (!isCurrent()) return;
        setErrorState({ projectId, message: error instanceof Error ? error.message : 'モジュールを読み込めませんでした。' });
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
      }
    },
    [coordinator, projectId, authorScope],
  );
  const refresh = useCallback((): Promise<void> => readFor(liveRef.current.freshness, false), [readFor]);
  const retry = useCallback((): void => {
    setErrorState(current => current && { ...current, retrying: true });
    void refresh();
  }, [refresh]);
  /** The page returned or the open document was revalidated: what was read before is replaced by a new read. */
  const revalidate = useCallback((): void => {
    const next = liveRef.current.freshness + 1;
    liveRef.current = { projectId: liveRef.current.projectId, freshness: next };
    setFreshness(next);
    if (!coordinator.isSessionBlocked()) void readFor(next, false);
  }, [coordinator, readFor]);

  // A lost session ends what was read under it: after the same author resumes nothing of it is offered again,
  // and the read that follows the resume provides the modules, the snapshot and the proposals.
  useEffect(() => {
    if (!sessionBlocked) return;
    catalogRef.current = null;
    setLoaded(null);
    setErrorState(null);
  }, [sessionBlocked]);

  // The read follows its key. Leaving the key, or unmounting, abandons the read that is still waiting.
  // `journal`, `documentId`, `revisionId` and `sessionBlocked` are the parts of the key that
  // do not appear in `readFor` but decide when the modules are read again.
  useEffect(() => {
    if (sessionBlocked) return;
    void readFor(liveRef.current.freshness, true);
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [readFor, journal, documentId, revisionId, sessionBlocked]);

  // What is read per project and author (statuses, contributions, proposals) is shown for that project and author
  // only, and not while the session is lost. The snapshot is bound to the document, the head and the freshness it was read for: for
  // another document, head or revalidation it is not offered, and the panels wait for the read that follows the change.
  const current = loaded && !sessionBlocked && loaded.projectId === projectId && loaded.authorScope === authorScope ? loaded : null;
  const snapshotFits =
    current && current.documentId === documentId && current.revisionId === revisionId && current.freshness === freshness ? current : null;
  const snapshot = snapshotFits?.read.snapshot ?? null;
  const modules = current?.modules ?? NO_MODULES;
  const contributions = current?.contributions ?? NO_CONTRIBUTIONS;
  const resolveTerms = useCallback(
    async (text: string, signal: AbortSignal): Promise<readonly EditorTermSpan[]> => {
      if (!snapshot || signal.aborted) return [];
      const enabled = new Set(
        modules.filter(item => item.availability === 'enabled-idle' || item.availability === 'active').map(item => item.id),
      );
      const adornments = contributions.filter(item => item.kind === 'editor-adornment' && enabled.has(item.module));
      const results = await Promise.allSettled(adornments.map(item => api.action(projectId, item.action, { text }, signal, snapshot)));
      if (signal.aborted) return [];
      return results.flatMap(result =>
        result.status === 'fulfilled' &&
        result.value.ok &&
        snapshotKey(result.value.snapshot) === snapshotKey(snapshot) &&
        Array.isArray((result.value.data as { spans?: unknown })?.spans)
          ? (result.value.data as { spans: EditorTermSpan[] }).spans
          : [],
      );
    },
    [snapshot, modules, contributions, projectId],
  );
  return {
    modules,
    contributions,
    read: snapshotFits?.read ?? null,
    snapshot,
    proposals: current?.proposals ?? NO_PROPOSALS,
    memory: held.memory,
    error: !sessionBlocked && errorState?.projectId === projectId ? errorState.message : '',
    retrying: errorState?.projectId === projectId && errorState.retrying === true,
    retry,
    refresh,
    revalidate,
    resolveTerms,
  };
}
