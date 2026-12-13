import type { PersistenceAnchorView } from '../api';
import type { ActiveDocument } from '../application/persistence-save-state';
import type { DocumentEvidenceState } from '../editor/evidence';

export interface EvidenceRevisionIdentity {
  readonly projectId: string;
  readonly documentId: string;
  readonly revisionId: string;
}

export interface WorkspaceEvidence {
  /** Follows local edits; never provides the versions used by saved-revision commands. */
  editor: DocumentEvidenceState;
  /** Only the verified server rows for this saved revision. */
  saved: (EvidenceRevisionIdentity & { readonly anchors: readonly PersistenceAnchorView[] }) | null;
}

export function sameEvidenceRevision(left: EvidenceRevisionIdentity | null, right: EvidenceRevisionIdentity): boolean {
  return left?.projectId === right.projectId && left.documentId === right.documentId && left.revisionId === right.revisionId;
}

export function savedEvidenceFor({ document, revision, evidence }: ActiveDocument<WorkspaceEvidence>): WorkspaceEvidence['saved'] {
  return sameEvidenceRevision(evidence.saved, { projectId: document.projectId, documentId: document.id, revisionId: revision.id })
    ? evidence.saved
    : null;
}
