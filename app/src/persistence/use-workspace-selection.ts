import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef } from 'react';
import { parseApplicationLocation, parseDesktopView } from '../application/navigation';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { navigationBlockMessage } from './saveMessages';
import { type WorkspaceSelection, workspaceSelectionPath, writeWorkspaceSelection } from './selection';

function persistSelectionSafely(authorScope: string, selection: WorkspaceSelection): void {
  try {
    writeWorkspaceSelection(window.localStorage, authorScope, selection);
  } catch {
    /* Route and journal state do not depend on preferences. */
  }
}

interface WorkspaceSelectionOptions {
  mode: 'desktop';
  authorScope: string;
  coordinator: WorkspaceAuthoringCoordinator;
  projectId: string;
  setProjectId: Dispatch<SetStateAction<string>>;
  documentId: string;
  setDocumentId: Dispatch<SetStateAction<string>>;
  textSelectionRef: { current: { from: number; to: number; text: string } | null };
  setExplicitRouteDocumentId: Dispatch<SetStateAction<string>>;
  beginSelection: () => number;
  selectDocument: (documentId: string, position?: undefined, replaceRoute?: boolean) => Promise<boolean>;
  setPageError: (message: string) => void;
  setReading: Dispatch<SetStateAction<boolean>>;
  refreshOutline: () => void;
  resetOutline: () => void;
  /** The guard allowed the address to leave this work; `workPath` returns to it. */
  onLeaveWork: (workPath: string) => void;
}

/** Owns the workspace's URL/history bridge and the confirmed project selection. */
export function useWorkspaceSelection({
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
  refreshOutline,
  resetOutline,
  onLeaveWork,
}: WorkspaceSelectionOptions) {
  const confirmedEntryKey = useRef(window.navigation?.currentEntry?.key);

  const restoreConfirmedEntry = useCallback(() => {
    const navigation = window.navigation;
    const key = confirmedEntryKey.current;
    if (!navigation || !key || key === navigation.currentEntry?.key) return;
    const { committed, finished } = navigation.traverseTo(key);
    void Promise.all([committed, finished]).catch(() => {
      // A newer navigation can supersede restoration. Do not rewrite its history entry.
    });
  }, []);

  const updateRouteSelection = useCallback(
    (selection: WorkspaceSelection | null, replace: boolean) => {
      const nextPath = workspaceSelectionPath(mode, selection, window.location.search);
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextPath !== currentPath) window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', nextPath);
      confirmedEntryKey.current = window.navigation?.currentEntry?.key;
    },
    [mode],
  );

  /** The single place where a confirmed selection reaches the stored selection and the route. */
  const reflectSelection = useCallback(
    (next: WorkspaceSelection, replaceRoute: boolean) => {
      persistSelectionSafely(authorScope, next);
      updateRouteSelection(next, replaceRoute);
    },
    [authorScope, updateRouteSelection],
  );

  /** A selection the view decides is confirmed to the coordinator, then reflected. */
  const commitSelection = useCallback(
    (next: WorkspaceSelection, replaceRoute: boolean) => {
      coordinator.confirmSelection(next);
      reflectSelection(next, replaceRoute);
    },
    [coordinator, reflectSelection],
  );

  const selectProject = useCallback(
    async (nextProjectId: string): Promise<void> => {
      if (nextProjectId === projectId) return;
      const intent = beginSelection();
      const next = { projectId: nextProjectId, documentId: '' };
      const result = await coordinator.transitionTo({ intent, selection: next });
      if (result.blocked) {
        const message = navigationBlockMessage(result.blocked);
        if (message) setPageError(message);
      }
      if (!result.transitioned) return;
      reflectSelection(next, false);
      textSelectionRef.current = null;
      setDocumentId('');
      setProjectId(nextProjectId);
      resetOutline();
      setReading(false);
    },
    [
      beginSelection,
      coordinator,
      projectId,
      reflectSelection,
      resetOutline,
      setDocumentId,
      setPageError,
      setProjectId,
      setReading,
      textSelectionRef,
    ],
  );

  /** Protects the manuscript, closes it and hands the screen to the address the caller puts in place. */
  const leaveWork = useCallback(async (): Promise<boolean> => {
    const intent = beginSelection();
    const result = await coordinator.transitionTo({ intent, selection: null });
    if (result.blocked) {
      const message = navigationBlockMessage(result.blocked);
      if (message) setPageError(message);
    }
    return result.transitioned && coordinator.isSelectionCurrent(intent);
  }, [beginSelection, coordinator, setPageError]);

  const workPath = workspaceSelectionPath(mode, projectId ? { projectId, documentId } : null);

  const navigateAway = useCallback(
    async (path: string): Promise<void> => {
      if (!(await leaveWork())) return;
      window.history.pushState(null, '', path);
      onLeaveWork(workPath);
    },
    [leaveWork, onLeaveWork, workPath],
  );

  useEffect(() => {
    const onPopState = () => {
      if (parseDesktopView(window.location.href).view !== 'work') {
        void leaveWork().then(left => {
          if (left) onLeaveWork(workPath);
          else restoreConfirmedEntry();
        });
        return;
      }
      const route = parseApplicationLocation(window.location.href);
      const target =
        route?.mode === mode && route.resource?.projectId
          ? { projectId: route.resource.projectId, documentId: route.resource.sceneId ?? '' }
          : null;
      const nextProjectId = target?.projectId ?? '';
      const nextDocumentId = target?.documentId ?? '';
      if (nextProjectId === projectId && nextDocumentId && nextDocumentId !== documentId) {
        // History navigation must retain the active editor until the target read
        // succeeds, just like an outline selection. Do not push a history entry.
        const pending = selectDocument(nextDocumentId, undefined, true);
        const intent = coordinator.currentSelectionIntent();
        void pending.then(opened => {
          if (intent !== coordinator.currentSelectionIntent()) return;
          if (opened) {
            setExplicitRouteDocumentId(nextDocumentId);
            refreshOutline();
          } else restoreConfirmedEntry();
        });
        return;
      }
      const intent = beginSelection();
      if (nextProjectId === projectId && nextDocumentId === documentId) {
        confirmedEntryKey.current = window.navigation?.currentEntry?.key;
        return;
      }
      void (async () => {
        const result = await coordinator.transitionTo({ intent, selection: target });
        if (!coordinator.isSelectionCurrent(intent)) return;
        if (!result.transitioned) {
          const message = result.blocked ? navigationBlockMessage(result.blocked) : '';
          if (message) setPageError(message);
          restoreConfirmedEntry();
          return;
        }
        confirmedEntryKey.current = window.navigation?.currentEntry?.key;
        setExplicitRouteDocumentId(nextDocumentId);
        refreshOutline();
        if (target) persistSelectionSafely(authorScope, target);
        textSelectionRef.current = null;
        setReading(false);
        setProjectId(nextProjectId);
        setDocumentId(nextDocumentId);
      })();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [
    authorScope,
    beginSelection,
    coordinator,
    documentId,
    mode,
    projectId,
    refreshOutline,
    restoreConfirmedEntry,
    selectDocument,
    setDocumentId,
    setExplicitRouteDocumentId,
    setPageError,
    setProjectId,
    setReading,
    textSelectionRef,
    leaveWork,
    onLeaveWork,
    workPath,
  ]);

  return { reflectSelection, commitSelection, selectProject, navigateAway };
}
