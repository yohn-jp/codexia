import type { DocumentRevision, Document as PersistenceDocument } from '@codexia/persistence-contracts';
import type { PersistenceDraftEntry, PersistenceDraftTextChanges } from '../storage/journal.js';
import type { PersistenceSessionRebase } from './persistence-save-machine.js';

/**
 * The open document as the editor session knows it: its identity, base Revision,
 * text and edit generation. Whether the text is unsent, protected, saving or in
 * conflict is the save machine's decision and is read from its projection; it is
 * deliberately not repeated here.
 */
export interface ActiveDocument<TEvidence = unknown> {
  document: PersistenceDocument;
  revision: DocumentRevision;
  baseRevisionId: string;
  baseMarkdown: string;
  markdown: string;
  textChanges?: PersistenceDraftTextChanges;
  generation: number;
  /**
   * The body of the head Revision the machine's conflict points at, kept for the
   * comparison view. Whether a conflict exists is the machine's fact alone.
   */
  remoteHead: DocumentRevision | null;
  evidence: TEvidence;
  evidenceLoadKey: number;
}

export interface PendingSaveState {
  baseRevisionId: string;
  baseMarkdown: string;
  markdown: string;
  generation: number;
  idempotencyKey: string;
}

export interface SaveSuccessStateInput<TEvidence = unknown> {
  current: ActiveDocument<TEvidence> | null;
  pending: PendingSaveState;
  acknowledgedDocument: PersistenceDocument;
  acknowledgedRevision: DocumentRevision;
  replayWasSuperseded: boolean;
  journalAcknowledged: boolean;
  remainingDraft: PersistenceDraftEntry | undefined;
}

export type SaveSuccessState<TEvidence = unknown> =
  /** The receipt is reconciled with the journal. The session is rebased and the machine learns the rebase. */
  | { kind: 'apply'; active: ActiveDocument<TEvidence>; rebase: PersistenceSessionRebase; conflictRevisionId?: string }
  /** The receipt exists but could not be reconciled with the journal. The text is kept as it is. */
  | { kind: 'unreconciled'; active: ActiveDocument<TEvidence>; conflictRevisionId?: string }
  | { kind: 'no-current' };

/** Purely decides the editor session after the durable save protocol completes. */
export function resolvePersistenceSaveSuccess<TEvidence>(input: SaveSuccessStateInput<TEvidence>): SaveSuccessState<TEvidence> {
  const { current, pending, acknowledgedDocument, acknowledgedRevision, replayWasSuperseded, journalAcknowledged, remainingDraft } = input;
  if (!current) return { kind: 'no-current' };

  if (!journalAcknowledged) {
    return replayWasSuperseded
      ? {
          kind: 'unreconciled',
          active: { ...current, document: acknowledgedDocument, revision: acknowledgedRevision, remoteHead: acknowledgedRevision },
          conflictRevisionId: acknowledgedRevision.id,
        }
      : { kind: 'unreconciled', active: current };
  }

  const hasNewerText = current.generation > pending.generation || current.markdown !== pending.markdown;

  if (replayWasSuperseded) {
    if (!hasNewerText) {
      return {
        kind: 'apply',
        active: {
          ...current,
          document: acknowledgedDocument,
          revision: acknowledgedRevision,
          baseRevisionId: acknowledgedRevision.id,
          baseMarkdown: acknowledgedRevision.markdown,
          markdown: acknowledgedRevision.markdown,
          textChanges: undefined,
          remoteHead: null,
        },
        rebase: { generation: current.generation, dirty: false, protection: remainingDraft ? 'other-tab' : 'protected' },
      };
    }
    // A superseded replay clears the operation without rebasing the remaining journal record.
    const ownDraft =
      remainingDraft &&
      remainingDraft.generation === current.generation &&
      remainingDraft.markdown === current.markdown &&
      remainingDraft.baseRevisionId === current.baseRevisionId &&
      remainingDraft.baseMarkdown === current.baseMarkdown;
    return {
      kind: 'apply',
      active: { ...current, document: acknowledgedDocument, revision: acknowledgedRevision, remoteHead: acknowledgedRevision },
      rebase: {
        generation: current.generation,
        dirty: true,
        protection: ownDraft ? 'protected' : remainingDraft ? 'other-tab' : 'pending',
      },
      conflictRevisionId: acknowledgedRevision.id,
    };
  }

  const ownNewerDraft =
    hasNewerText &&
    remainingDraft !== undefined &&
    remainingDraft.generation === current.generation + 1 &&
    remainingDraft.markdown === current.markdown &&
    remainingDraft.baseRevisionId === acknowledgedRevision.id &&
    remainingDraft.baseMarkdown === pending.markdown;
  if (remainingDraft && !ownNewerDraft) {
    return {
      kind: 'apply',
      active: {
        ...current,
        document: acknowledgedDocument,
        revision: acknowledgedRevision,
        baseRevisionId: acknowledgedRevision.id,
        baseMarkdown: pending.markdown,
        textChanges: undefined,
        remoteHead: null,
      },
      rebase: { generation: current.generation, dirty: hasNewerText, protection: 'other-tab' },
    };
  }
  const generation = hasNewerText ? current.generation + 1 : current.generation;
  return {
    kind: 'apply',
    active: {
      ...current,
      document: acknowledgedDocument,
      revision: acknowledgedRevision,
      baseRevisionId: acknowledgedRevision.id,
      baseMarkdown: pending.markdown,
      textChanges:
        hasNewerText && current.textChanges?.afterSaveKey === pending.idempotencyKey ? { changes: current.textChanges.changes } : undefined,
      generation,
      remoteHead: null,
    },
    rebase: { generation, dirty: hasNewerText, protection: hasNewerText ? 'pending' : 'protected' },
  };
}

/** Keeps the observed head Revision for comparison. Whether it is a conflict is decided by the machine. */
export function withRemoteHead<TEvidence>(current: ActiveDocument<TEvidence>, head: DocumentRevision | null): ActiveDocument<TEvidence> {
  return { ...current, remoteHead: head };
}
