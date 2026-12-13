import type { EvidenceId, KnowledgeNodeId, RevisionId } from '@codexia/persistence-contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type PersistenceAnchorView } from '../api';
import { markEvidenceNeedsReview } from '../editor/evidence';
import type { readWorkspaceEvidence, WorkspaceAuthoringCoordinator } from './authoring-composition';
import { type EvidenceRevisionIdentity, sameEvidenceRevision, savedEvidenceFor, type WorkspaceEvidence } from './saved-evidence';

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
  readonly savedAnchors: readonly PersistenceAnchorView[];
  /** The last read of the open document failed. */
  readonly issue: EvidenceLoadIssue | null;
  /** Reads the evidence of the open revision again. Resolves when that read has settled. */
  reload(scope?: { projectId: string }): Promise<void>;
  /** The inspector needs saved rows; ordinary editor-only saves do not reread them. */
  ensureRevision(identity: EvidenceRevisionIdentity): Promise<void>;
  /** A changed node is embedded in the saved rows only while it is mentioned by the open document. */
  reloadAfterNodeConfirmation(projectId: string, nodeId: string): Promise<void>;
  retry(): void;
  /** Saves a confirmed Text Anchor for the range of the saved open Revision, then reads the evidence again. */
  createAnchor(range: { from: number; to: number }): Promise<CreateAnchorResult>;
  /** Saves the mention of a Knowledge node on an anchor of the open document, then reads the evidence again. */
  linkMention(anchorId: string, nodeId: string, status: 'proposed' | 'confirmed'): Promise<LinkMentionResult>;
  /** The coordinator applied a document: abandon the read of the previous one and show the new one as pending. */
  documentOpened(identity: DocumentIdentity & { revisionId: string }, sameDocument: boolean): void;
}

const noSavedAnchors: readonly PersistenceAnchorView[] = [];

export function useDocumentEvidence(
  coordinator: WorkspaceAuthoringCoordinator,
  open: (EvidenceRevisionIdentity & { saved: WorkspaceEvidence['saved'] }) | null,
  sessionBlocked: boolean,
  read: typeof readWorkspaceEvidence,
): DocumentEvidence {
  const [pending, setPending] = useState<(DocumentIdentity & { revisionId: string }) | null>(null);
  const [failure, setFailure] = useState<EvidenceLoadIssue | null>(null);
  const sequenceRef = useRef(0);
  const refreshAfterBlock = useRef(false);
  const requestRef = useRef<(EvidenceRevisionIdentity & { controller: AbortController }) | null>(null);

  const abandon = useCallback(() => {
    sequenceRef.current += 1;
    requestRef.current?.controller.abort();
    requestRef.current = null;
  }, []);

  const run = useCallback(
    async (
      onlyMissing = false,
      expected?: { projectId: string; documentId?: string; revisionId?: string; mentionedNodeId?: string },
    ): Promise<void> => {
      const session = coordinator.readSession();
      if (!session || coordinator.isSessionBlocked()) {
        abandon();
        setPending(null);
        return;
      }
      if (
        expected &&
        (expected.projectId !== session.document.projectId ||
          (expected.documentId && expected.documentId !== session.document.id) ||
          (expected.revisionId && expected.revisionId !== session.revision.id))
      )
        return;
      const identity = {
        projectId: session.document.projectId,
        documentId: session.document.id,
        revisionId: session.revision.id,
        markdown: session.revision.markdown,
      };
      const saved = savedEvidenceFor(session);
      const inFlight = sameEvidenceRevision(requestRef.current, identity);
      if (onlyMissing && (saved || inFlight)) return;
      if (
        expected?.mentionedNodeId &&
        saved &&
        !inFlight &&
        !saved.anchors.some(item => item.mentions.some(({ link }) => link.nodeId === expected.mentionedNodeId))
      )
        return;
      abandon();
      const sequence = sequenceRef.current;
      const controller = new AbortController();
      requestRef.current = { ...identity, controller };
      const isCurrent = () => !controller.signal.aborted && sequence === sequenceRef.current && !coordinator.isSessionBlocked();
      // The session may have moved to another head while the read was in flight; then the read starts again for it.
      const latestIfSameDocument = () => {
        const latest = coordinator.readSession();
        return latest && latest.document.projectId === identity.projectId && latest.document.id === identity.documentId ? latest : null;
      };
      setPending({ projectId: identity.projectId, documentId: identity.documentId, revisionId: identity.revisionId });
      try {
        const evidence = await read(identity, controller.signal);
        if (!isCurrent()) return;
        const latest = latestIfSameDocument();
        if (!latest) return;
        if (latest.revision.id !== identity.revisionId) return run();
        coordinator.attachEvidence(identity, unsettled =>
          unsettled ? { ...evidence, editor: markEvidenceNeedsReview(evidence.editor) } : evidence,
        );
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
        if (requestRef.current?.controller === controller) requestRef.current = null;
      }
    },
    [coordinator, abandon, read],
  );

  const openProjectId = open?.projectId;
  const openDocumentId = open?.documentId;
  useEffect(() => {
    if (!openDocumentId || sessionBlocked) {
      if (sessionBlocked) refreshAfterBlock.current = true;
      abandon();
      setPending(null);
      return;
    }
    const forceRefresh = refreshAfterBlock.current;
    refreshAfterBlock.current = false;
    void run(!forceRefresh);
  }, [run, abandon, openProjectId, openDocumentId, sessionBlocked]);
  useEffect(() => abandon, [abandon, coordinator]);

  const reload = useCallback((scope?: { projectId: string }) => run(false, scope), [run]);
  const ensureRevision = useCallback((identity: EvidenceRevisionIdentity) => run(true, identity), [run]);
  const reloadAfterNodeConfirmation = useCallback(
    (projectId: string, nodeId: string) => run(false, { projectId, mentionedNodeId: nodeId }),
    [run],
  );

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
        await run(false, { projectId: current.document.projectId, documentId: current.document.id });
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
        await run(false, { projectId: current.document.projectId, documentId: current.document.id });
        return { kind: 'linked' };
      } catch (error) {
        return { kind: 'failed', error };
      }
    },
    [coordinator, run],
  );

  const loading = Boolean(open && sameEvidenceRevision(pending, open));
  const issue = open && sameEvidenceRevision(failure, open) ? failure : null;
  const savedAnchors =
    !loading && !issue && !sessionBlocked && !refreshAfterBlock.current ? (open?.saved?.anchors ?? noSavedAnchors) : noSavedAnchors;
  return {
    loading,
    savedAnchors,
    issue,
    reload,
    ensureRevision,
    reloadAfterNodeConfirmation,
    retry,
    createAnchor,
    linkMention,
    documentOpened,
  };
}
