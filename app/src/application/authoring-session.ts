import type { DocumentRevision, Document as PersistenceDocument } from '@codexia/persistence-contracts';
import type { TextChange } from '../editor/evidence';
import type { PersistenceDraftEntry } from '../storage/journal';
import type { AuthoringDocumentRead, AuthoringSaveActor, TypedEditorProjectionMode } from './authoring-coordinator-contracts';
import { composeDraftChanges, type PendingSave, recoveredTextChanges } from './draft-changes';
import type { PersistenceSaveIdentity, PersistenceSaveProjection, SessionProtection } from './persistence-save-machine';
import type { ActiveDocument } from './persistence-save-state';
import { withRemoteHead } from './persistence-save-state';

export function assertDocumentHead(read: AuthoringDocumentRead, projectId: string, documentId: string): void {
  const { document, revision } = read;
  if (
    document.id !== documentId ||
    document.projectId !== projectId ||
    revision?.documentId !== documentId ||
    revision.projectId !== projectId ||
    revision.id !== document.headRevisionId
  )
    throw new Error('読み込んだ文書の識別子が一致しません。');
}

export function sameDocument(value: ActiveDocument<unknown> | null, projectId: string, documentId: string): boolean {
  return Boolean(value && value.document.projectId === projectId && value.document.id === documentId);
}

export function pendingSaveKey(identity: { projectId: string; documentId: string }): string {
  return JSON.stringify([identity.projectId, identity.documentId]);
}

/** A recovered operation is trusted only when every part of it is well formed and consistent with its draft. */
export function recoverablePendingSave(
  draft: PersistenceDraftEntry | undefined,
  identity: { projectId: string; documentId: string },
): PendingSave | undefined {
  const recovered = draft?.pendingSave;
  if (!draft || !recovered || typeof recovered !== 'object') return undefined;
  const valid =
    typeof recovered.baseRevisionId === 'string' &&
    recovered.baseRevisionId === draft.baseRevisionId &&
    typeof recovered.baseMarkdown === 'string' &&
    recovered.baseMarkdown === draft.baseMarkdown &&
    typeof recovered.markdown === 'string' &&
    Number.isSafeInteger(recovered.generation) &&
    recovered.generation >= 1 &&
    recovered.generation <= draft.generation &&
    Array.isArray(recovered.changes) &&
    recovered.changes.every(change =>
      Boolean(
        change &&
          typeof change === 'object' &&
          Number.isSafeInteger(change.from) &&
          Number.isSafeInteger(change.to) &&
          change.from >= 0 &&
          change.to >= change.from &&
          typeof change.insert === 'string',
      ),
    ) &&
    typeof recovered.idempotencyKey === 'string' &&
    recovered.idempotencyKey.length > 0 &&
    typeof recovered.clientId === 'string' &&
    recovered.clientId.length > 0;
  return valid ? { ...recovered, projectId: identity.projectId, documentId: identity.documentId } : undefined;
}

export interface OpenedSession<TEvidence> {
  active: ActiveDocument<TEvidence>;
  pending: PendingSave | undefined;
  recovery: 'clean' | 'draft' | 'pending-save' | 'stale-draft';
  /** What the machine is told when the session is applied. */
  ready: {
    recovery: 'clean' | 'draft' | 'pending-save';
    generation: number;
    draftProtected: boolean;
    explicitSaveRequired: boolean;
    conflictRevisionId?: string;
    operationId?: string;
    operationGeneration?: number;
  };
}

/**
 * Pure: the editor session a document read and its recovery record make. The recovery record is the author's
 * unsent work; the head is what PostgreSQL has. Whether they conflict is observed here and decided by the machine.
 */
export function deriveOpenedSession<TEvidence>(
  read: AuthoringDocumentRead,
  revision: DocumentRevision,
  draft: PersistenceDraftEntry | undefined,
  evidence: TEvidence,
): OpenedSession<TEvidence> {
  const identity = { projectId: revision.projectId, documentId: revision.documentId };
  const staleDraft = Boolean(draft && (draft.baseRevisionId !== revision.id || draft.baseMarkdown !== revision.markdown));
  const pending = recoverablePendingSave(draft, identity);
  const markdown = draft?.markdown ?? revision.markdown;
  const baseMarkdown = draft?.baseMarkdown ?? revision.markdown;
  const baseRevisionId = draft?.baseRevisionId ?? revision.id;
  const dirty = markdown !== baseMarkdown || (staleDraft && markdown !== revision.markdown);
  const textChanges = recoveredTextChanges(draft?.textChanges, baseMarkdown, markdown, pending);
  const generation = dirty ? Math.max(1, draft?.generation ?? 0) : (draft?.generation ?? 0);
  const conflicting = staleDraft && !pending;
  const kind = pending ? 'pending-save' : dirty ? 'draft' : 'clean';
  return {
    pending,
    recovery: pending ? 'pending-save' : conflicting ? 'stale-draft' : dirty ? 'draft' : 'clean',
    ready: {
      recovery: kind,
      generation,
      draftProtected: !dirty || Boolean(draft),
      explicitSaveRequired: dirty && draft?.requiresExplicitSave === true,
      ...(conflicting ? { conflictRevisionId: revision.id } : {}),
      ...(pending ? { operationId: pending.idempotencyKey, operationGeneration: pending.generation } : {}),
    },
    active: {
      document: read.document,
      revision,
      baseRevisionId,
      baseMarkdown,
      markdown,
      textChanges,
      generation,
      remoteHead: conflicting ? revision : null,
      evidence,
      evidenceLoadKey: 1,
    },
  };
}

export function createSessionCommands<TEvidence>(dependencies: {
  readSession(): ActiveDocument<TEvidence> | null;
  writeSession(next: ActiveDocument<TEvidence> | null, mode?: TypedEditorProjectionMode): void;
  canWriteDocument(): boolean;
  pendingSaves: Map<string, PendingSave>;
  machine: AuthoringSaveActor;
  readProjection(): PersistenceSaveProjection;
}) {
  const { readSession, writeSession, canWriteDocument, pendingSaves, machine, readProjection } = dependencies;

  function editorChanged(markdown: string, changes: TextChange[]): void {
    const current = readSession();
    if (!current || !canWriteDocument() || markdown === current.markdown) return;
    const pending = pendingSaves.get(pendingSaveKey({ projectId: current.document.projectId, documentId: current.document.id }));
    const dirty = markdown !== current.baseMarkdown || Boolean(pending && markdown !== pending.markdown);
    const generation = current.generation + 1;
    writeSession({ ...current, markdown, textChanges: composeDraftChanges(current, pending, markdown, changes), generation }, 'deferred');
    machine.send({
      type: 'DRAFT.CHANGED',
      identity: { projectId: current.document.projectId, documentId: current.document.id },
      generation,
      dirty,
    });
  }

  function refreshDocument(document: PersistenceDocument): boolean {
    const current = readSession();
    if (!current || current.document.id !== document.id || current.document.projectId !== document.projectId) return false;
    if (current.document === document) return true;
    writeSession({ ...current, document });
    return true;
  }

  function holdRemoteHead(head: DocumentRevision, document?: PersistenceDocument): boolean {
    const current = readSession();
    if (!current) return false;
    writeSession(withRemoteHead(document ? { ...current, document } : current, head));
    return true;
  }

  function observeConflict(identity: PersistenceSaveIdentity, head: DocumentRevision): boolean {
    machine.send({ type: 'SAVE.CONFLICT.OBSERVED', identity, revisionId: head.id });
    return holdRemoteHead(head);
  }

  function sameOpenRevision(identity: { projectId: string; documentId: string; revisionId: string }): ActiveDocument<TEvidence> | null {
    const current = readSession();
    return current && sameDocument(current, identity.projectId, identity.documentId) && current.revision.id === identity.revisionId
      ? current
      : null;
  }

  function attachEvidence(
    identity: { projectId: string; documentId: string; revisionId: string },
    evidence: (unsettled: boolean) => TEvidence,
  ): boolean {
    const current = sameOpenRevision(identity);
    if (!current) return false;
    const projection = readProjection();
    writeSession({
      ...current,
      evidence: evidence(projection.dirty || projection.conflictRevisionId !== undefined),
      evidenceLoadKey: current.evidenceLoadKey + 1,
    });
    return true;
  }

  function replaceEvidence(documentId: string, evidence: TEvidence): boolean {
    const current = readSession();
    if (!current || current.document.id !== documentId) return false;
    writeSession({ ...current, evidence }, 'deferred');
    return true;
  }

  function hasUnsettledText(): boolean {
    const projection = readProjection();
    return projection.dirty || projection.conflictRevisionId !== undefined;
  }

  function replaceText(markdown: string, state: { dirty: boolean; protection: SessionProtection }): number | null {
    const current = readSession();
    if (!current || !canWriteDocument()) return null;
    const generation = current.generation + 1;
    writeSession({ ...current, markdown, textChanges: undefined, generation });
    machine.send({
      type: 'SESSION.REPLACED',
      identity: { projectId: current.document.projectId, documentId: current.document.id },
      generation,
      dirty: state.dirty,
      protection: state.protection,
    });
    return generation;
  }

  function revertText(markdown: string, replacedGeneration: number): boolean {
    const current = readSession();
    if (!current || current.generation !== replacedGeneration) return false;
    return replaceText(markdown, { dirty: false, protection: 'pending' }) !== null;
  }

  function applyRevision(next: {
    document: PersistenceDocument;
    revision: DocumentRevision;
    evidence: TEvidence;
    resolveConflict: boolean;
  }): boolean {
    const current = readSession();
    if (!current) return false;
    const identity = { projectId: current.document.projectId, documentId: current.document.id };
    const generation = current.generation + 1;
    writeSession({
      ...current,
      document: next.document,
      revision: next.revision,
      baseRevisionId: next.revision.id,
      baseMarkdown: next.revision.markdown,
      markdown: next.revision.markdown,
      textChanges: undefined,
      generation,
      remoteHead: null,
      evidence: next.evidence,
      evidenceLoadKey: current.evidenceLoadKey + 1,
    });
    if (next.resolveConflict) machine.send({ type: 'SAVE.CONFLICT.RESOLVED', identity });
    machine.send({ type: 'SESSION.REPLACED', identity, generation, dirty: false, protection: 'protected' });
    return true;
  }

  function adoptRecoveredDraft(): boolean {
    const current = readSession();
    const remote = current?.remoteHead;
    if (!current || !remote || !canWriteDocument()) return false;
    if (readProjection().conflictRevisionId !== remote.id) return false;
    const identity = { projectId: current.document.projectId, documentId: current.document.id };
    pendingSaves.delete(pendingSaveKey(identity));
    const generation = current.generation + 1;
    machine.send({ type: 'SAVE.CONFLICT.RESOLVED', identity });
    writeSession({
      ...current,
      revision: remote,
      baseRevisionId: remote.id,
      baseMarkdown: remote.markdown,
      textChanges: undefined,
      generation,
      remoteHead: null,
      evidenceLoadKey: current.evidenceLoadKey + 1,
    });
    const dirty = current.markdown !== remote.markdown;
    machine.send({ type: 'SESSION.REPLACED', identity, generation, dirty, protection: 'pending', explicitSaveRequired: dirty });
    return true;
  }

  function requestExclusive(kind: 'restore' | 'legacy-import', identity: PersistenceSaveIdentity): boolean {
    machine.send({ type: 'EXCLUSIVE.REQUESTED', kind, identity });
    return readProjection().exclusive === kind;
  }

  function releaseExclusive(kind: 'restore' | 'legacy-import'): void {
    machine.send({ type: 'EXCLUSIVE.RELEASED', kind });
  }

  return {
    editorChanged,
    refreshDocument,
    holdRemoteHead,
    observeConflict,
    sameOpenRevision,
    attachEvidence,
    replaceEvidence,
    hasUnsettledText,
    replaceText,
    revertText,
    applyRevision,
    adoptRecoveredDraft,
    requestExclusive,
    releaseExclusive,
  };
}
