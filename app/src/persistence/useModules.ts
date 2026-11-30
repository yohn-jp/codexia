import type { ModuleStatus, SnapshotId, UiContribution } from '@codexia/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EditorSnapshotRead } from '../api';
import { api } from '../api';
import type { BrowserJournal, JournalProposal } from '../storage/journal';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';

/**
 * The module feature. It owns the read state of the modules of the open project: their status, their UI
 * contributions, the editor snapshot the modules were read against, and the proposals of this author.
 *
 * The key of the read is `authorScope`, `projectId`, the open document and its confirmed revision, and a
 * `freshness` token that the workspace advances when the page returns or the document is revalidated. A change
 * of the key abandons the read that is still waiting; a result is shown only for the key it was read for, so a
 * project that was left cannot show the modules of the previous one. Abandoning a read does not undo anything.
 */
export interface ModuleFeatureKey {
  readonly projectId: string;
  readonly authorScope: string;
  readonly documentId: string | undefined;
  readonly revisionId: string | undefined;
  /** Advances when the page returns or the open document is revalidated. */
  readonly freshness: number;
  readonly sessionBlocked: boolean;
}

export interface ModuleFeature {
  readonly modules: ModuleStatus[];
  readonly contributions: UiContribution[];
  /** The editor snapshot the modules were read against. */
  readonly read: EditorSnapshotRead | null;
  readonly snapshot: SnapshotId | null;
  readonly proposals: JournalProposal[];
  readonly error: string;
  /** Reads the modules again. A read that is still waiting is replaced. */
  refresh(): Promise<void>;
}

interface ModuleRead {
  readonly projectId: string;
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
  const { projectId, authorScope, documentId, revisionId, freshness, sessionBlocked } = key;
  const [loaded, setLoaded] = useState<ModuleRead | null>(null);
  const [errorState, setErrorState] = useState<{ projectId: string; message: string } | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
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
    const document = coordinator.readSession()?.document;
    const openDocumentId = document?.projectId === projectId ? document.id : undefined;
    try {
      const [statuses, catalog, read, remote] = await Promise.all([
        api.modules(projectId, controller.signal),
        api.contributions(projectId, controller.signal),
        api.moduleSnapshot(projectId, openDocumentId, controller.signal),
        api.proposalStatuses(projectId, controller.signal),
      ]);
      if (!isCurrent()) return;
      if (read.snapshot.projectId !== projectId) throw new Error('作品のRevisionが一致しません。');
      let proposals: JournalProposal[] = [];
      const currentJournal = coordinator.journal();
      if (currentJournal) {
        for (const status of remote.proposals) await currentJournal.putProposal(projectId, authorScope, status.proposal, status);
        proposals = await currentJournal.getProposals(projectId, authorScope);
        if (!isCurrent()) return;
      }
      setLoaded({ projectId, modules: statuses, contributions: catalog, read, proposals });
      setErrorState(null);
    } catch (error) {
      if (!isCurrent()) return;
      setErrorState({ projectId, message: error instanceof Error ? error.message : 'モジュールを読み込めませんでした。' });
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }, [coordinator, projectId, authorScope]);

  // The read follows its key. Leaving the key, or unmounting, abandons the read that is still waiting.
  // `journal`, `documentId`, `revisionId`, `freshness` and `sessionBlocked` are the parts of the key that
  // do not appear in `refresh` but decide when the modules are read again.
  useEffect(() => {
    if (sessionBlocked) return;
    void refresh();
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [refresh, journal, documentId, revisionId, freshness, sessionBlocked]);

  const current = loaded?.projectId === projectId ? loaded : null;
  return {
    modules: current?.modules ?? NO_MODULES,
    contributions: current?.contributions ?? NO_CONTRIBUTIONS,
    read: current?.read ?? null,
    snapshot: current?.read.snapshot ?? null,
    proposals: current?.proposals ?? NO_PROPOSALS,
    error: errorState?.projectId === projectId ? errorState.message : '',
    refresh,
  };
}
