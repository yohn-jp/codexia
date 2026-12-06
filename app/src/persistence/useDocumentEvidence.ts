import type { EvidenceId, KnowledgeNodeId, RevisionId } from '@codexia/persistence-contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { initializeDocumentEvidence, markEvidenceNeedsReview } from '../editor/evidence';
import { editorAdapter, type WorkspaceAuthoringCoordinator } from './authoring-composition';

/**
 * The Text Anchor read of the open document. It owns the pending and failure state of reading the evidence of
 * the open revision. The result is handed to the coordinator (`attachEvidence`), which owns the evidence the
 * editor shows; this feature only decides when to read it, and when a result is still the one that was asked for.
 *
 * The key of the read is the open document. A read is current only while the coordinator's session still holds
 * the document and revision it was started for. When the head moved while a read was in flight, the read is
 * replaced by one for the new revision. There is one read at a time; a newer one abandons the older one.
 */
export interface EvidenceLoadIssue {
  readonly projectId: string;
  readonly documentId: string;
  readonly revisionId: string;
  readonly message: string;
  readonly retrying: boolean;
}

interface DocumentIdentity {
  readonly projectId: string;
  readonly documentId: string;
}

export type CreateAnchorResult =
  | { kind: 'created'; anchorId: string; quote: string }
  /** The text is not the saved Revision: an anchor is made only against a Revision the server holds. */
  | { kind: 'unsaved' }
  | { kind: 'no-document' }
  | { kind: 'failed'; error: unknown };

export type LinkMentionResult = { kind: 'linked' } | { kind: 'no-document' } | { kind: 'failed'; error: unknown };

export interface DocumentEvidence {
  /** The evidence of the open document is being read. */
  readonly loading: boolean;
  /** The last read of the open document failed. */
  readonly issue: EvidenceLoadIssue | null;
  /** Reads the evidence of the open revision again. Resolves when that read has settled. */
  reload(): Promise<void>;
  retry(): void;
  /** Saves a confirmed Text Anchor for the range of the saved open Revision, then reads the evidence again. */
  createAnchor(range: { from: number; to: number }): Promise<CreateAnchorResult>;
  /** Saves the mention of a Knowledge node on an anchor of the open document, then reads the evidence again. */
  linkMention(anchorId: string, nodeId: string, status: 'proposed' | 'confirmed'): Promise<LinkMentionResult>;
  /** The coordinator applied a document: abandon the read of the previous one and show the new one as pending. */
  documentOpened(identity: DocumentIdentity & { revisionId: string }, sameDocument: boolean): void;
}

export function useDocumentEvidence(
  coordinator: WorkspaceAuthoringCoordinator,
  open: DocumentIdentity | null,
  sessionBlocked: boolean,
): DocumentEvidence {
  const [pending, setPending] = useState<(DocumentIdentity & { revisionId: string }) | null>(null);
  const [failure, setFailure] = useState<EvidenceLoadIssue | null>(null);
  const sequenceRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const abandon = useCallback(() => {
    sequenceRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const run = useCallback(async (): Promise<void> => {
    abandon();
    const session = coordinator.readSession();
    if (!session || coordinator.isSessionBlocked()) {
      setPending(null);
      return;
    }
    const sequence = sequenceRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    const identity = {
      projectId: session.document.projectId,
      documentId: session.document.id,
      revisionId: session.revision.id,
      markdown: session.revision.markdown,
    };
    const isCurrent = () => !controller.signal.aborted && sequence === sequenceRef.current && !coordinator.isSessionBlocked();
    // The session may have moved to another head while the read was in flight; then the read starts again for it.
    const latestIfSameDocument = () => {
      const latest = coordinator.readSession();
      return latest && latest.document.projectId === identity.projectId && latest.document.id === identity.documentId ? latest : null;
    };
    setPending({ projectId: identity.projectId, documentId: identity.documentId, revisionId: identity.revisionId });
    try {
      const snapshot = await editorAdapter.read(identity, controller.signal);
      if (!isCurrent()) return;
      const latest = latestIfSameDocument();
      if (!latest) return;
      if (latest.revision.id !== identity.revisionId) return run();
      const evidence = initializeDocumentEvidence(identity.markdown, identity.revisionId, snapshot);
      coordinator.attachEvidence(identity, unsettled => (unsettled ? markEvidenceNeedsReview(evidence) : evidence));
      setPending(null);
      setFailure(null);
    } catch (cause) {
      if (!isCurrent()) return;
      const latest = latestIfSameDocument();
      if (!latest) return;
      if (latest.revision.id !== identity.revisionId) return run();
      setPending(null);
      setFailure({
        projectId: identity.projectId,
        documentId: identity.documentId,
        revisionId: identity.revisionId,
        message: cause instanceof Error ? cause.message : '根拠を読み込めませんでした。',
        retrying: false,
      });
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }, [coordinator, abandon]);

  const openProjectId = open?.projectId;
  const openDocumentId = open?.documentId;
  // The read follows the open document. Leaving it, losing the session or unmounting abandons the read.
  useEffect(() => {
    if (!openDocumentId || sessionBlocked) {
      abandon();
      setPending(null);
      return;
    }
    void run();
    return abandon;
  }, [run, abandon, openProjectId, openDocumentId, sessionBlocked]);

  const retry = useCallback(() => {
    const issue = failure;
    const session = coordinator.readSession();
    if (
      !issue ||
      !session ||
      issue.retrying ||
      coordinator.isSessionBlocked() ||
      session.document.projectId !== issue.projectId ||
      session.document.id !== issue.documentId
    )
      return;
    setFailure({ ...issue, revisionId: session.revision.id, retrying: true });
    void run();
  }, [coordinator, failure, run]);

  const documentOpened = useCallback(
    (identity: DocumentIdentity & { revisionId: string }, sameDocument: boolean) => {
      abandon();
      setFailure(null);
      setPending(identity);
      // A same-document refresh does not change the key of the read, so the key's effect would not run.
      if (sameDocument) void run();
    },
    [abandon, run],
  );

  const createAnchor = useCallback(
    async (range: { from: number; to: number }): Promise<CreateAnchorResult> => {
      const current = coordinator.readSession();
      if (!current) return { kind: 'no-document' };
      // Whether the text is saved is the machine's fact.
      const view = coordinator.readProjection();
      if (view.dirty || view.conflictRevisionId !== undefined || view.save !== 'saved') return { kind: 'unsaved' };
      try {
        const created = await api.createPersistenceAnchor(current.document.projectId, current.document.id, {
          id: crypto.randomUUID() as EvidenceId,
          revisionId: current.revision.id as RevisionId,
          fromUtf16: range.from,
          toUtf16: range.to,
          status: 'confirmed',
        });
        await run();
        return { kind: 'created', anchorId: created.anchor.id, quote: created.quote };
      } catch (error) {
        return { kind: 'failed', error };
      }
    },
    [coordinator, run],
  );

  const linkMention = useCallback(
    async (anchorId: string, nodeId: string, status: 'proposed' | 'confirmed'): Promise<LinkMentionResult> => {
      const current = coordinator.readSession();
      if (!current) return { kind: 'no-document' };
      try {
        await api.savePersistenceMention(current.document.projectId, current.document.id, anchorId, {
          nodeId: nodeId as KnowledgeNodeId,
          status,
        });
        await run();
        return { kind: 'linked' };
      } catch (error) {
        return { kind: 'failed', error };
      }
    },
    [coordinator, run],
  );

  const loading = Boolean(open && pending && pending.projectId === open.projectId && pending.documentId === open.documentId);
  const issue = open && failure?.projectId === open.projectId && failure.documentId === open.documentId ? failure : null;
  return { loading, issue, reload: run, retry, createAnchor, linkMention, documentOpened };
}
