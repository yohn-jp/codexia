import { api } from '../api';
import { type AuthoringCoordinator, createAuthoringCoordinator } from '../application/authoring-coordinator';
import { type DocumentEvidenceState, emptyDocumentEvidence } from '../editor/evidence';
import { createPostgresEditorEvidenceAdapter } from '../editor/postgresEvidenceAdapter';
import type { BrowserJournal } from '../storage/journal';
import { createPersistenceSaveServices } from './persistence-save-services';
import { readWorkspaceSelectionForLocation } from './selection';

/** The one Authoring Coordinator of the Desktop workspace: its evidence type and its journal. */
export type WorkspaceAuthoringCoordinator = AuthoringCoordinator<DocumentEvidenceState, BrowserJournal>;

/** Reads and writes document evidence and saves through the typed API. Stateless; shared by the coordinator and the view. */
export const editorAdapter = createPostgresEditorEvidenceAdapter();

function storedSelection(authorScope: string) {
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
  return createAuthoringCoordinator<DocumentEvidenceState, BrowserJournal>({
    authorScope,
    initialSelection: storedSelection(authorScope),
    readDocument: (projectId, documentId, signal) => api.persistenceDocument(projectId, documentId, signal),
    initialEvidence: revision => ({ ...emptyDocumentEvidence(revision.markdown, revision.id), positionsTrusted: false }),
    createServices: context =>
      createPersistenceSaveServices<DocumentEvidenceState>({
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
