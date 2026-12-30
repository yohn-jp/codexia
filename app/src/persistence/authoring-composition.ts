import type { RevisionId } from '@codexia/persistence-contracts';
import { api } from '../api';
import { ApiError } from '../api-error';
import { setApiAuthenticationLossReceiver } from '../api-transport';
import { type AuthoringCoordinator, createAuthoringCoordinator } from '../application/authoring-coordinator';
import { acquireDocumentWriter } from '../browser/documentWriter';
import { emptyDocumentEvidence, initializeDocumentEvidence } from '../editor/evidence';
import type { BrowserJournal } from '../storage/journal';
import { createPostgresEditorEvidenceAdapter } from '../storage/postgresEvidenceAdapter';
import { createPersistenceSaveServices } from './persistence-save-services';
import type { EvidenceRevisionIdentity, WorkspaceEvidence } from './saved-evidence';
import { readWorkspaceSelectionForLocation } from './selection';

/** The one Authoring Coordinator of the Desktop workspace: its evidence type and its journal. */
export type WorkspaceAuthoringCoordinator = AuthoringCoordinator<WorkspaceEvidence, BrowserJournal>;

/** Reads and writes document evidence and saves through the typed API. Stateless; shared by the coordinator and the view. */
const editorAdapter = createPostgresEditorEvidenceAdapter();

export async function readWorkspaceEvidence(
  identity: EvidenceRevisionIdentity & { markdown: string },
  signal: AbortSignal,
): Promise<WorkspaceEvidence> {
  const { snapshot, savedAnchors } = await editorAdapter.read(identity, signal);
  const { projectId, documentId, revisionId, markdown } = identity;
  return {
    editor: initializeDocumentEvidence(markdown, revisionId, snapshot),
    saved: savedAnchors === null ? null : { projectId, documentId, revisionId, anchors: savedAnchors },
  };
}

/** The work and document the address names, completed by what this author last had open. */
export function storedSelection(authorScope: string) {
  try {
    return readWorkspaceSelectionForLocation(window.localStorage, authorScope, 'desktop', window.location.href);
  } catch {
    return null;
  }
}

/**
 * Composition Root wiring: binds the coordinator to the typed API, the save protocol and the recovery journal.
 * Called once per author scope. The coordinator is disposed with the scope; it is never rebuilt on render.
 */
export function createWorkspaceAuthoringCoordinator(authorScope: string): WorkspaceAuthoringCoordinator {
  return createAuthoringCoordinator<WorkspaceEvidence, BrowserJournal>({
    authorScope,
    acquireDocumentWriter,
    initialSelection: storedSelection(authorScope),
    readDocument: (projectId, documentId, signal) => api.persistenceDocument(projectId, documentId, signal),
    initialEvidence: revision => ({
      editor: { ...emptyDocumentEvidence(revision.markdown, revision.id), positionsTrusted: false },
      saved: null,
    }),
    readEvidence: revision =>
      readWorkspaceEvidence(
        { projectId: revision.projectId, documentId: revision.documentId, revisionId: revision.id, markdown: revision.markdown },
        new AbortController().signal,
      ),
    restoreRevision: (projectId, documentId, operation) =>
      api.restorePersistenceDocument(projectId, documentId, {
        baseRevisionId: operation.baseRevisionId as RevisionId,
        sourceRevisionId: operation.sourceRevisionId as RevisionId,
        idempotencyKey: operation.idempotencyKey,
      }),
    classifyFailure: error =>
      error instanceof TypeError || (error instanceof ApiError && error.status >= 500)
        ? 'unknown'
        : error instanceof ApiError && error.status === 409
          ? 'conflict'
          : 'other',
    createServices: context =>
      createPersistenceSaveServices<WorkspaceEvidence>({
        authorScope,
        journal: context.journal,
        session: context.session,
        pendingSaves: context.pendingSaves,
        save: editorAdapter.save,
        readDocument: (projectId, documentId, signal) => api.persistenceDocument(projectId, documentId, signal),
        editorCondition: context.editorCondition,
        protectScratch: context.protectScratch,
        createId: () => crypto.randomUUID(),
      }),
  });
}

/**
 * The single receiving point for session invalidation. When the typed API transport observes an authentication
 * loss, the receiver stops the mounted coordinator's writing at once (journal data and started operations are kept)
 * and asks the Composition Root to reconfirm the session. Whether the same author resumes or another author appears
 * is decided by that reconfirmation, not here. Returns the function that removes the receiver.
 */
export function receiveSessionInvalidation(input: {
  /** The mounted coordinator, or null when no workspace is mounted. */
  coordinator(): { isSessionBlocked(): boolean } | null;
  /** True while the Composition Root itself is probing the session; its own 401 is not a new loss. */
  reconfirming(): boolean;
  block(): void;
  reconfirm(): void;
}): () => void {
  setApiAuthenticationLossReceiver(() => {
    // While the session is already blocked, the author's retry (or the reconfirmation in flight) decides what happens
    // next; requests that still fail meanwhile must not start another reconfirmation of their own.
    const coordinator = input.coordinator();
    if (input.reconfirming() || !coordinator || coordinator.isSessionBlocked()) return;
    input.block();
    input.reconfirm();
  });
  return () => setApiAuthenticationLossReceiver(null);
}
