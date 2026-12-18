import { type RefObject, useCallback, useEffect, useEffectEvent, useRef } from 'react';
import type { BrowserJournal } from '../storage/journal';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import { navigationBlockMessage } from './saveMessages';

interface DocumentSyncScope {
  projectId: string;
  documentId: string;
  projectIdRef: RefObject<string>;
  projectKnown: boolean;
  sessionBlocked: boolean;
  journal: BrowserJournal | null;
  explicitRouteDocumentUnavailable: boolean;
  setPageError: (message: string) => void;
}

/** Owns the lifetime of the view's read. The coordinator decides whether a result can replace the session. */
export function useDocumentSync(coordinator: WorkspaceAuthoringCoordinator, scope: DocumentSyncScope) {
  const { projectId, documentId, projectIdRef, projectKnown, sessionBlocked, journal, explicitRouteDocumentUnavailable, setPageError } =
    scope;
  const headSyncable =
    !sessionBlocked && Boolean(journal) && projectKnown && Boolean(projectId) && Boolean(documentId) && !explicitRouteDocumentUnavailable;
  const headControllerRef = useRef<AbortController | null>(null);
  const syncActiveDocument = useCallback((): void => {
    headControllerRef.current?.abort();
    headControllerRef.current = null;
    if (!headSyncable) return;
    const controller = new AbortController();
    headControllerRef.current = controller;
    void coordinator
      .syncDocument({ projectId, documentId }, { isProjectCurrent: () => projectIdRef.current === projectId, signal: controller.signal })
      .then(result => {
        if (result.kind === 'failed') setPageError(result.error instanceof Error ? result.error.message : '文書を開けませんでした。');
        else if (result.kind === 'dropped' && 'blocked' in result && result.blocked) {
          const message = navigationBlockMessage(result.blocked);
          if (message) setPageError(message);
        }
      });
  }, [coordinator, documentId, headSyncable, projectId, projectIdRef, setPageError]);
  const syncOnKeyChange = useEffectEvent(syncActiveDocument);
  useEffect(() => {
    if (!headSyncable) return;
    syncOnKeyChange();
    return () => {
      headControllerRef.current?.abort();
      headControllerRef.current = null;
    };
  }, [coordinator, documentId, explicitRouteDocumentUnavailable, journal, projectId, projectKnown, sessionBlocked, headSyncable]);

  return syncActiveDocument;
}
