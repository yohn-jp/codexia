/**
 * Types of the persistence save machine (XST-007, XST-008). The public subset is re-exported by
 * `../persistence-save-machine.ts`; the rest is private to this directory and the machine's setup.
 */

export interface PersistenceSaveIdentity {
  projectId: string;
  documentId: string;
}

/** Why the machine holds an error for the current document. A kind, never wording. */
export type PersistenceSaveErrorKind =
  | 'journal-write-failed'
  | 'journal-quota-exceeded'
  | 'other-tab'
  | 'save-failed'
  | 'receipt-unreconciled'
  | 'conflict'
  | 'conflict-journal-failed'
  | 'conflict-head-unconfirmed'
  | 'remote-revision-moved'
  | 'session-blocked';

export type PersistenceNavigationBlockReason =
  | 'ime-composing'
  | 'editor-unavailable'
  | 'other-tab'
  | 'journal-failed'
  | 'journal-quota-exceeded'
  | 'scratch-failed'
  | 'edited-during-protection'
  | 'superseded';

export type PersistenceExclusiveKind = 'restore' | 'legacy-import';

/** What the editor session reports about its own journal state after it replaced the document text. */
export type SessionProtection = 'protected' | 'pending' | 'other-tab';

export interface PersistenceSessionRebase {
  generation: number;
  dirty: boolean;
  protection: SessionProtection;
}

export interface PersistenceSaveOperation {
  identity: PersistenceSaveIdentity;
  operationId: string;
  generation: number;
  reconcileReplay: boolean;
}

/**
 * Whether the session this operation belongs to is the one open now. An operation outlives its session: its
 * completion is always reconciled for its own document, but it is applied to, and reported for, the open session
 * only while that session is still based on the same Revision.
 */
export type PersistenceOperationSession = 'open' | 'elsewhere';

export type PersistenceSaveFailure = 'save-failed' | 'receipt-unreconciled' | 'session-blocked';

export type PersistenceSaveServiceResult =
  | {
      kind: 'confirmed';
      session: PersistenceOperationSession;
      /** Present only when the open session was rebased. */
      rebase?: PersistenceSessionRebase;
      /** The receipt is confirmed but the head moved past it while newer local text exists. */
      conflictRevisionId?: string;
    }
  | { kind: 'conflict'; session: PersistenceOperationSession; revisionId: string | null; failure?: 'journal' }
  | { kind: 'rejected'; session: PersistenceOperationSession }
  | { kind: 'unknown'; session: PersistenceOperationSession; failure: PersistenceSaveFailure; conflictRevisionId?: string };

export type PersistenceNavigationProtectionResult =
  /** `journalWritten` is true only when this protection actually wrote the draft. A clean text writes nothing. */
  | { result: 'protected'; journalWritten: boolean }
  | {
      result: 'other-tab' | 'journal-failed' | 'journal-quota-exceeded' | 'scratch-failed' | 'edited-during-protection' | 'ime-composing';
    };

/** What a service asks the machine just before it sends a request that has not been sent yet. */
export interface PersistenceSaveWriteControl {
  mayWrite(): boolean;
}

export interface PersistenceSaveMachineServices {
  createOperationId(): string;
  protectDraft(
    input: { identity: PersistenceSaveIdentity; generation: number; dirty: boolean; explicitSaveRequired: boolean },
    signal: AbortSignal,
  ): Promise<'protected' | 'other-tab'>;
  saveOperation(
    input: PersistenceSaveOperation,
    signal: AbortSignal,
    control: PersistenceSaveWriteControl,
  ): Promise<PersistenceSaveServiceResult>;
  protectNavigation(
    input: {
      requestId: string;
      identity: PersistenceSaveIdentity | null;
      generation: number;
      dirty: boolean;
      explicitSaveRequired: boolean;
    },
    signal: AbortSignal,
  ): Promise<PersistenceNavigationProtectionResult>;
}

export interface PersistenceSaveMachineOptions {
  /** Waits for typing to pause before an automatic save. */
  autosaveDelayMs?: number;
}

export type RecoveryKind = 'clean' | 'draft' | 'pending-save';

export interface NavigationRequest {
  requestId: string;
  intent: number | null;
  identity: PersistenceSaveIdentity | null;
  generation: number;
}

export interface PersistenceSaveMachineContext {
  identity: PersistenceSaveIdentity | null;
  /** The editor session's edit generation. Observed, never advanced here. */
  generation: number;
  /** Whether the editor text differs from what PostgreSQL holds. Observed. */
  dirty: boolean;
  /** After a conflict was resolved by keeping the draft, only a manual save may write it. */
  explicitSaveRequired: boolean;
  sessionBlocked: boolean;
  /** The generation whose text is known to be in the journal, for the current document. */
  protectedGeneration: number | null;
  /** The single conflict fact. `revisionId` is null while the head could not be confirmed. */
  conflict: { revisionId: string | null } | null;
  /** The started save operation. It outlives a document switch while it is in flight. */
  operation: PersistenceSaveOperation | null;
  /** An operation recovered for the current document, waiting for the in-flight one to finish. */
  recovered: PersistenceSaveOperation | null;
  /**
   * The last answered operation and edit generation. Generations can restart when the document is read again.
   * Automatic save needs a newer edit; the same text is never re-sent on its own.
   */
  settledOperation: { operationId: string; generation: number } | null;
  error: PersistenceSaveErrorKind | null;
  protecting: { identity: PersistenceSaveIdentity | null; generation: number } | null;
  exclusive: { kind: PersistenceExclusiveKind; identity: PersistenceSaveIdentity } | null;
  navigation: NavigationRequest | null;
  navigationBlock: PersistenceNavigationBlockReason | null;
  /** The newest selection intent seen. An older request can never be granted. */
  latestIntent: number;
}

export type PersistenceSaveMachineEvent =
  | {
      type: 'RECOVERY.READY';
      identity: PersistenceSaveIdentity;
      recovery: RecoveryKind;
      generation: number;
      draftProtected?: boolean;
      explicitSaveRequired?: boolean;
      /** The stored draft's base is no longer PostgreSQL's head. */
      conflictRevisionId?: string;
      operationId?: string;
      operationGeneration?: number;
    }
  | { type: 'DOCUMENT.CLOSED' }
  | { type: 'DRAFT.CHANGED'; identity: PersistenceSaveIdentity; generation: number; dirty: boolean }
  | {
      type: 'SESSION.REPLACED';
      identity: PersistenceSaveIdentity;
      generation: number;
      dirty: boolean;
      protection: SessionProtection;
      explicitSaveRequired?: boolean;
    }
  | { type: 'SESSION.BLOCKED' }
  | { type: 'SESSION.RESUMED' }
  | { type: 'PROTECTION.RETRY'; identity: PersistenceSaveIdentity }
  | { type: 'SAVE.MANUAL'; identity: PersistenceSaveIdentity }
  | { type: 'SAVE.RETRY'; identity: PersistenceSaveIdentity }
  | { type: 'SAVE.CONFLICT.OBSERVED'; identity: PersistenceSaveIdentity; revisionId: string | null }
  | { type: 'SAVE.CONFLICT.RESOLVED'; identity: PersistenceSaveIdentity }
  | { type: 'NAVIGATION.REQUESTED'; requestId: string; intent?: number; editor?: 'ready' | 'composing' | 'unavailable' }
  /** The caller is about to act on a grant. The editor is observed again, and the machine says whether the grant still holds. */
  | { type: 'NAVIGATION.CONSUME'; requestId: string; editor: 'ready' | 'composing' | 'unavailable' }
  | { type: 'REMOTE.HEAD.OBSERVED'; identity: PersistenceSaveIdentity; revisionId: string }
  | { type: 'EXCLUSIVE.REQUESTED'; kind: PersistenceExclusiveKind; identity: PersistenceSaveIdentity }
  | { type: 'EXCLUSIVE.RELEASED'; kind: PersistenceExclusiveKind }
  // Internal: raised after a top-level handler has written the shared context.
  | { type: 'OBSERVED.DOCUMENT' }
  | { type: 'OBSERVED.EDIT' }
  | { type: 'OBSERVED.JOURNAL_FAILED'; quota: boolean }
  | { type: 'OBSERVED.OTHER_TAB' };

export type SaveOutcome =
  | {
      kind: 'confirmed';
      operation: PersistenceSaveOperation;
      session: PersistenceOperationSession;
      rebase?: PersistenceSessionRebase;
      conflictRevisionId?: string;
    }
  | {
      kind: 'conflict';
      operation: PersistenceSaveOperation;
      session: PersistenceOperationSession;
      revisionId: string | null;
      failure?: 'journal';
    }
  | { kind: 'rejected'; operation: PersistenceSaveOperation; session: PersistenceOperationSession }
  | {
      kind: 'unknown';
      operation: PersistenceSaveOperation;
      session: PersistenceOperationSession;
      failure: PersistenceSaveFailure;
      conflictRevisionId?: string;
    };

export type NavigationOutcome = { requestId: string } & PersistenceNavigationProtectionResult;
