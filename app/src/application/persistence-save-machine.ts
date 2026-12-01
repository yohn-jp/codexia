import { and, assign, fromPromise, not, raise, type SnapshotFrom, setup, stateIn } from 'xstate';

/**
 * Executable WRT-01 / REC-01 coordination (XST-007, XST-008).
 *
 * This machine is the only owner of every save, recovery, conflict and
 * transition decision. React and the editor session send observations as events
 * (an identity, the editor's own edit generation, whether the text differs from
 * its base) and read the state back through `selectPersistenceSaveProjection`.
 * IndexedDB and PostgreSQL remain the authorities; the context holds only the
 * identities and observed values a decision needs. It never holds manuscript
 * text, a confirmed Revision or display wording.
 *
 * Shared facts are written once, by the top-level handlers, and the regions
 * react to the resulting context. The regions therefore never keep a second copy
 * of a fact or repeat the same decision.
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

type RecoveryKind = 'clean' | 'draft' | 'pending-save';

interface NavigationRequest {
  requestId: string;
  intent: number | null;
  identity: PersistenceSaveIdentity | null;
  generation: number;
}

interface PersistenceSaveMachineContext {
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
   * The newest generation a started operation has already answered for (confirmed, conflicted or failed).
   * Automatic save needs a newer edit; the same text is never re-sent on its own.
   */
  settledGeneration: number | null;
  error: PersistenceSaveErrorKind | null;
  protecting: { identity: PersistenceSaveIdentity | null; generation: number } | null;
  exclusive: { kind: PersistenceExclusiveKind; identity: PersistenceSaveIdentity } | null;
  navigation: NavigationRequest | null;
  navigationBlock: PersistenceNavigationBlockReason | null;
  /** The newest selection intent seen. An older request can never be granted. */
  latestIntent: number;
}

type PersistenceSaveMachineEvent =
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

type SaveOutcome =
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
  | {
      kind: 'unknown';
      operation: PersistenceSaveOperation;
      session: PersistenceOperationSession;
      failure: PersistenceSaveFailure;
      conflictRevisionId?: string;
    };

type NavigationOutcome = { requestId: string } & PersistenceNavigationProtectionResult;

function sameIdentity(left: PersistenceSaveIdentity | null | undefined, right: PersistenceSaveIdentity | null | undefined): boolean {
  return Boolean(left && right && left.projectId === right.projectId && left.documentId === right.documentId);
}

function conflictStatus(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'status' in error &&
      ((error as { status?: unknown }).status === 409 || (error as { status?: unknown }).status === 412),
  );
}

/** A browser storage quota failure is a different instruction for the author than any other journal failure. */
export function isStorageQuotaFailure(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if ((current as { name?: unknown }).name === 'QuotaExceededError') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function isAbort(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
}

/** The same document is open and its session is still the one the operation belongs to. */
function outcomeAppliesToOpenSession(
  context: PersistenceSaveMachineContext,
  output: { operation: PersistenceSaveOperation; session: PersistenceOperationSession },
): boolean {
  return output.session === 'open' && sameIdentity(context.identity, output.operation.identity);
}

function sameOperation(left: PersistenceSaveOperation | null, right: PersistenceSaveOperation): boolean {
  return Boolean(
    left && sameIdentity(left.identity, right.identity) && left.operationId === right.operationId && left.generation === right.generation,
  );
}

function journalProtectsCurrentGeneration(context: PersistenceSaveMachineContext): boolean {
  return context.identity !== null && context.protectedGeneration === context.generation;
}

function hasOperationForCurrentDocument(context: PersistenceSaveMachineContext): boolean {
  return Boolean(context.operation && sameIdentity(context.operation.identity, context.identity));
}

function canWrite(context: PersistenceSaveMachineContext): boolean {
  return context.identity !== null && !context.sessionBlocked && context.exclusive === null && journalProtectsCurrentGeneration(context);
}

/** A document the machine may write automatically: unsent text, protected, no conflict, no pending explicit decision. */
function eligibleForAutomaticSave(context: PersistenceSaveMachineContext): boolean {
  return (
    canWrite(context) &&
    context.dirty &&
    context.conflict === null &&
    !context.explicitSaveRequired &&
    (context.settledGeneration === null || context.generation > context.settledGeneration)
  );
}

function applyRebase(rebase: PersistenceSessionRebase, context: PersistenceSaveMachineContext) {
  return {
    generation: rebase.generation,
    dirty: rebase.dirty,
    protectedGeneration: rebase.protection === 'protected' ? rebase.generation : null,
    // An explicit-save decision made while the operation was in flight still stands for the remaining text.
    explicitSaveRequired: rebase.dirty ? context.explicitSaveRequired : false,
  };
}

/**
 * Creates the save machine. `services` are the journal, save protocol, API and
 * editor-session ports; they are bound once here and never replaced.
 */
export function createPersistenceSaveMachine(services: PersistenceSaveMachineServices, options: PersistenceSaveMachineOptions = {}) {
  const autosaveDelayMs = options.autosaveDelayMs ?? 900;
  // A handle for requests that are already running. It follows the machine's `sessionBlocked`, so a service that has
  // bound its operation but not yet sent it can still be stopped, like an AbortController is a handle for a request.
  const writeControl = { blocked: false, mayWrite: () => !writeControl.blocked };
  return setup({
    types: {
      context: {} as PersistenceSaveMachineContext,
      events: {} as PersistenceSaveMachineEvent,
    },
    delays: { AUTOSAVE: autosaveDelayMs },
    actors: {
      protectDraft: fromPromise(
        async ({
          input,
          signal,
        }: {
          input: { identity: PersistenceSaveIdentity; generation: number; dirty: boolean; explicitSaveRequired: boolean };
          signal: AbortSignal;
        }) => services.protectDraft(input, signal),
      ),
      saveOperation: fromPromise(
        async ({ input, signal }: { input: PersistenceSaveOperation; signal: AbortSignal }): Promise<SaveOutcome> => {
          try {
            const result = await services.saveOperation(input, signal, writeControl);
            return { ...result, operation: input };
          } catch (error) {
            if (conflictStatus(error)) return { kind: 'conflict', operation: input, session: 'open', revisionId: null };
            return { kind: 'unknown', operation: input, session: 'open', failure: 'save-failed' };
          }
        },
      ),
      protectNavigation: fromPromise(
        async ({
          input,
          signal,
        }: {
          input: {
            requestId: string;
            identity: PersistenceSaveIdentity | null;
            generation: number;
            dirty: boolean;
            explicitSaveRequired: boolean;
          };
          signal: AbortSignal;
        }): Promise<NavigationOutcome> => {
          try {
            return { requestId: input.requestId, ...(await services.protectNavigation(input, signal)) };
          } catch (error) {
            return { requestId: input.requestId, result: isStorageQuotaFailure(error) ? 'journal-quota-exceeded' : 'journal-failed' };
          }
        },
      ),
    },
    guards: {
      forCurrentDocument: ({ context, event }) =>
        'identity' in event && sameIdentity(context.identity, event.identity as PersistenceSaveIdentity),
      needsProtection: ({ context }) => context.identity !== null && context.protectedGeneration !== context.generation,
      protectedNow: ({ context }) => journalProtectsCurrentGeneration(context),
      protectionStale: ({ context }) =>
        !context.protecting ||
        context.protecting.generation !== context.generation ||
        !sameIdentity(context.protecting.identity, context.identity),
      abortedAndStale: ({ context, event }) =>
        isAbort((event as { error?: unknown }).error) &&
        (!context.protecting ||
          context.protecting.generation !== context.generation ||
          !sameIdentity(context.protecting.identity, context.identity)),
      protectedOtherTab: ({ event }) => (event as { output?: unknown }).output === 'other-tab',
      hasConflict: ({ context }) => context.conflict !== null,
      noConflict: ({ context }) => context.conflict === null,
      resumeRecovered: ({ context }) =>
        context.recovered !== null &&
        sameIdentity(context.recovered.identity, context.identity) &&
        context.conflict === null &&
        !context.sessionBlocked &&
        context.exclusive === null &&
        journalProtectsCurrentGeneration(context),
      eligibleForAutomaticSave: ({ context }) => eligibleForAutomaticSave(context),
      /** An edit after a failed save re-arms the same operation, not a new one. */
      newerEditAfterFailure: ({ context }) =>
        eligibleForAutomaticSave(context) &&
        hasOperationForCurrentDocument(context) &&
        context.settledGeneration !== null &&
        context.generation > context.settledGeneration,
      canSaveManually: ({ context, event }) =>
        event.type === 'SAVE.MANUAL' &&
        sameIdentity(context.identity, event.identity) &&
        canWrite(context) &&
        (context.dirty || hasOperationForCurrentDocument(context)) &&
        // An unconfirmed conflict head is re-attempted by an explicit save. A confirmed one needs a comparison first.
        (context.conflict === null || context.conflict.revisionId === null),
      canRetry: ({ context, event }) =>
        event.type === 'SAVE.RETRY' &&
        sameIdentity(context.identity, event.identity) &&
        !context.sessionBlocked &&
        context.exclusive === null &&
        context.conflict === null &&
        hasOperationForCurrentDocument(context),
      exclusiveAllowedByContext: ({ context, event }) =>
        event.type === 'EXCLUSIVE.REQUESTED' &&
        sameIdentity(context.identity, event.identity) &&
        context.exclusive === null &&
        canWrite(context) &&
        !context.dirty &&
        context.conflict === null &&
        context.operation === null &&
        context.recovered === null,
      serverIsSaving: stateIn({ server: 'saving' }),
      canRetryProtection: ({ context, event }) =>
        event.type === 'PROTECTION.RETRY' && sameIdentity(context.identity, event.identity) && !context.sessionBlocked,
      duplicateNavigationRequest: ({ context, event }) =>
        event.type === 'NAVIGATION.REQUESTED' && event.requestId === context.navigation?.requestId,
      nextIntentIsStale: ({ context, event }) =>
        event.type === 'NAVIGATION.REQUESTED' && event.intent !== undefined && event.intent < context.latestIntent,
      consumeMatches: ({ context, event }) => event.type === 'NAVIGATION.CONSUME' && context.navigation?.requestId === event.requestId,
      consumeEditorNotReady: ({ event }) => event.type === 'NAVIGATION.CONSUME' && event.editor !== 'ready',
      navigationEditorNotReady: ({ event }) =>
        event.type === 'NAVIGATION.REQUESTED' && event.editor !== undefined && event.editor !== 'ready',
      /** A head that moved while the open document has unsent text and no operation of its own to reconcile is a conflict. */
      remoteHeadMovedUnderDraft: ({ context, event }) =>
        event.type === 'REMOTE.HEAD.OBSERVED' &&
        sameIdentity(context.identity, event.identity) &&
        context.dirty &&
        context.conflict === null &&
        context.exclusive === null &&
        !hasOperationForCurrentDocument(context),
      // The protection is a grant only for the identity and generation that were current when it was requested.
      navigationCovered: ({ context, event }) => {
        const output = (event as unknown as { output: NavigationOutcome }).output;
        const request = context.navigation;
        if (output.result !== 'protected' || request === null || request.requestId !== output.requestId) return false;
        if (request.generation !== context.generation) return false;
        return request.identity === null ? context.identity === null : sameIdentity(request.identity, context.identity);
      },
      navigationJournalFailed: ({ event }) => {
        const result = (event as unknown as { output: NavigationOutcome }).output.result;
        return result === 'journal-failed' || result === 'journal-quota-exceeded';
      },
      navigationOtherTab: ({ event }) => (event as unknown as { output: NavigationOutcome }).output.result === 'other-tab',
      // Outcomes of the save operation, judged against the context at the time they arrive.
      outcomeUnmatched: ({ context, event }) =>
        !sameOperation(context.operation, (event as unknown as { output: SaveOutcome }).output.operation),
      outcomeForOpenDocument: ({ context, event }) =>
        outcomeAppliesToOpenSession(context, (event as unknown as { output: SaveOutcome }).output),
      isConfirmed: ({ event }) => (event as unknown as { output: SaveOutcome }).output.kind === 'confirmed',
      isConflict: ({ event }) => (event as unknown as { output: SaveOutcome }).output.kind === 'conflict',
      isUnknown: ({ event }) => (event as unknown as { output: SaveOutcome }).output.kind === 'unknown',
      unknownForOpenDocument: ({ context, event }) => {
        const output = (event as unknown as { output: SaveOutcome }).output;
        return output.kind === 'unknown' && outcomeAppliesToOpenSession(context, output);
      },
    },
    actions: {
      acceptRecovery: assign(({ context, event }) => {
        if (event.type !== 'RECOVERY.READY') return {};
        const clean = event.recovery === 'clean';
        const protectedNow = clean || event.draftProtected === true;
        const sameDocument = sameIdentity(context.identity, event.identity);
        const reported = event.recovery === 'pending-save' && event.operationId ? event.operationId : null;
        // An operation is identified by its ID, not by which document is open. One already started, recovered, or
        // settled for this document is never registered a second time, however often it is reported.
        const sameAsOperation = reported !== null && context.operation?.operationId === reported;
        const sameAsRecovered = reported !== null && context.recovered?.operationId === reported;
        const settledForDocument =
          sameDocument &&
          context.settledGeneration !== null &&
          (event.operationGeneration ?? event.generation) <= context.settledGeneration;
        const recovered: PersistenceSaveOperation | null =
          reported === null
            ? null
            : sameAsRecovered
              ? context.recovered
              : sameAsOperation || settledForDocument
                ? null
                : {
                    identity: event.identity,
                    operationId: reported,
                    generation: event.operationGeneration ?? event.generation,
                    reconcileReplay: true,
                  };
        return {
          identity: event.identity,
          generation: event.generation,
          dirty: !clean,
          explicitSaveRequired: !clean && event.explicitSaveRequired === true,
          protectedGeneration: protectedNow ? event.generation : null,
          conflict: event.conflictRevisionId !== undefined ? { revisionId: event.conflictRevisionId } : null,
          recovered,
          settledGeneration: sameDocument ? context.settledGeneration : null,
          error: null,
        };
      }),
      closeDocument: assign(() => ({
        identity: null,
        generation: 0,
        dirty: false,
        explicitSaveRequired: false,
        protectedGeneration: null,
        conflict: null,
        recovered: null,
        settledGeneration: null,
        error: null,
        protecting: null,
      })),
      acceptEdit: assign(({ context, event }) =>
        event.type === 'DRAFT.CHANGED'
          ? {
              generation: event.generation,
              dirty: event.dirty,
              explicitSaveRequired: event.dirty ? context.explicitSaveRequired : false,
              // A newer edit can never reuse a protection that covered an older generation.
              protectedGeneration: context.protectedGeneration === event.generation ? context.protectedGeneration : null,
              error: context.error === 'other-tab' ? context.error : null,
            }
          : {},
      ),
      acceptReplacement: assign(({ event }) =>
        event.type === 'SESSION.REPLACED'
          ? {
              generation: event.generation,
              dirty: event.dirty,
              explicitSaveRequired: event.dirty && event.explicitSaveRequired === true,
              protectedGeneration: event.protection === 'protected' ? event.generation : null,
              error: event.protection === 'other-tab' ? ('other-tab' as const) : null,
            }
          : {},
      ),
      blockSession: assign(() => {
        writeControl.blocked = true;
        return { sessionBlocked: true };
      }),
      resumeSession: assign(() => {
        writeControl.blocked = false;
        return { sessionBlocked: false };
      }),
      observeConflict: assign(({ context, event }) =>
        event.type === 'SAVE.CONFLICT.OBSERVED' && sameIdentity(context.identity, event.identity)
          ? {
              conflict: { revisionId: event.revisionId ?? context.conflict?.revisionId ?? null },
              error: event.revisionId === null ? ('conflict-head-unconfirmed' as const) : ('conflict' as const),
            }
          : {},
      ),
      observeRemoteHead: assign(({ event }) =>
        event.type === 'REMOTE.HEAD.OBSERVED'
          ? { conflict: { revisionId: event.revisionId }, error: 'remote-revision-moved' as const }
          : {},
      ),
      resolveConflict: assign(({ context, event }) =>
        event.type === 'SAVE.CONFLICT.RESOLVED' && sameIdentity(context.identity, event.identity)
          ? {
              conflict: null,
              error: null,
              operation: sameIdentity(context.operation?.identity, context.identity) ? null : context.operation,
            }
          : {},
      ),
      resolveConflictKeepingOperation: assign(({ context, event }) =>
        event.type === 'SAVE.CONFLICT.RESOLVED' && sameIdentity(context.identity, event.identity) ? { conflict: null, error: null } : {},
      ),
      beginExclusive: assign(({ event }) =>
        event.type === 'EXCLUSIVE.REQUESTED' ? { exclusive: { kind: event.kind, identity: event.identity } } : {},
      ),
      releaseExclusive: assign(({ context, event }) =>
        event.type === 'EXCLUSIVE.RELEASED' && context.exclusive?.kind === event.kind ? { exclusive: null } : {},
      ),
      dropOperationOfAnotherDocument: assign(({ context }) => ({
        operation: sameIdentity(context.operation?.identity, context.identity) ? context.operation : null,
      })),
      beginAutomaticOperation: assign(({ context }) => ({
        operation: hasOperationForCurrentDocument(context)
          ? { ...(context.operation as PersistenceSaveOperation), reconcileReplay: true }
          : {
              identity: context.identity as PersistenceSaveIdentity,
              operationId: services.createOperationId(),
              generation: context.generation,
              reconcileReplay: false,
            },
        error: null,
      })),
      beginManualOperation: assign(({ context }) => ({
        operation: hasOperationForCurrentDocument(context)
          ? { ...(context.operation as PersistenceSaveOperation), reconcileReplay: true }
          : {
              identity: context.identity as PersistenceSaveIdentity,
              operationId: services.createOperationId(),
              generation: context.generation,
              reconcileReplay: false,
            },
        // An unconfirmed conflict head is replaced by whatever this explicit save learns.
        conflict: null,
        error: null,
      })),
      beginRetry: assign(({ context }) => ({
        operation: { ...(context.operation as PersistenceSaveOperation), reconcileReplay: true },
        error: null,
      })),
      beginRecoveredOperation: assign(({ context }) => ({
        operation: context.recovered,
        recovered: null,
        error: null,
      })),
      settleConfirmed: assign(({ context, event }) => {
        const output = (event as unknown as { output: SaveOutcome }).output;
        if (output.kind !== 'confirmed') return {};
        const open = outcomeAppliesToOpenSession(context, output);
        return {
          operation: null,
          ...(open ? { settledGeneration: output.operation.generation } : {}),
          ...(open && output.rebase ? applyRebase(output.rebase, context) : {}),
          ...(open && output.conflictRevisionId
            ? { conflict: { revisionId: output.conflictRevisionId }, error: 'remote-revision-moved' as const }
            : {}),
          ...(open && !output.conflictRevisionId
            ? { error: output.rebase?.protection === 'other-tab' ? ('other-tab' as const) : null }
            : {}),
        };
      }),
      settleConflict: assign(({ context, event }) => {
        const output = (event as unknown as { output: SaveOutcome }).output;
        if (output.kind !== 'conflict') return {};
        const open = outcomeAppliesToOpenSession(context, output);
        return {
          operation: null,
          ...(open
            ? {
                settledGeneration: output.operation.generation,
                conflict: { revisionId: output.revisionId },
                error:
                  output.failure === 'journal'
                    ? ('conflict-journal-failed' as const)
                    : output.revisionId === null
                      ? ('conflict-head-unconfirmed' as const)
                      : ('conflict' as const),
              }
            : {}),
        };
      }),
      settleUnknown: assign(({ context, event }) => {
        const output = (event as unknown as { output: SaveOutcome }).output;
        if (output.kind !== 'unknown') return {};
        const open = outcomeAppliesToOpenSession(context, output);
        // The operation stays for the open document so it can be re-checked under the same ID.
        // For another document the journal keeps it and a reopen recovers it.
        if (!open) return { operation: null };
        return {
          error: output.failure,
          settledGeneration: context.generation,
          ...(output.conflictRevisionId ? { conflict: { revisionId: output.conflictRevisionId } } : {}),
        };
      }),
      markProtected: assign(({ context }) => ({
        protectedGeneration: context.protecting ? context.protecting.generation : context.protectedGeneration,
        protecting: null,
        error:
          context.error === 'journal-write-failed' || context.error === 'journal-quota-exceeded' || context.error === 'other-tab'
            ? null
            : context.error,
      })),
      markJournalFailed: assign(({ event }) => ({
        error: (event.type === 'OBSERVED.JOURNAL_FAILED' && event.quota
          ? 'journal-quota-exceeded'
          : 'journal-write-failed') as PersistenceSaveErrorKind,
        protecting: null,
      })),
      markJournalFailedFromError: assign(({ event }) => ({
        error: (isStorageQuotaFailure((event as { error?: unknown }).error)
          ? 'journal-quota-exceeded'
          : 'journal-write-failed') as PersistenceSaveErrorKind,
        protecting: null,
      })),
      markOtherTab: assign({ protectedGeneration: null, error: 'other-tab' as const, protecting: null }),
      recordProtecting: assign(({ context }) => ({ protecting: { identity: context.identity, generation: context.generation } })),
      recordNavigation: assign(({ context, event }) =>
        event.type === 'NAVIGATION.REQUESTED'
          ? {
              navigation: {
                requestId: event.requestId,
                intent: event.intent ?? null,
                identity: context.identity,
                generation: context.generation,
              },
              navigationBlock: null,
              latestIntent: Math.max(context.latestIntent, event.intent ?? 0),
            }
          : {},
      ),
      blockNavigationEditor: assign(({ event }) => ({
        navigationBlock: ((event.type === 'NAVIGATION.REQUESTED' || event.type === 'NAVIGATION.CONSUME') && event.editor === 'unavailable'
          ? 'editor-unavailable'
          : 'ime-composing') as PersistenceNavigationBlockReason,
      })),
      blockNavigationEdited: assign({ navigationBlock: 'edited-during-protection' as const }),
      blockNavigationFromOutcome: assign(({ event }) => {
        const output = (event as unknown as { output: NavigationOutcome }).output;
        return {
          navigationBlock: (output.result === 'protected' ? 'edited-during-protection' : output.result) as PersistenceNavigationBlockReason,
        };
      }),
      // Only a draft this request actually wrote is a journal fact. Leaving a clean text proves nothing about the
      // journal, and a save, receipt or conflict error is not the journal's to clear.
      markNavigationProtected: assign(({ context, event }) => {
        const output = (event as unknown as { output: NavigationOutcome }).output;
        if (output.result !== 'protected' || !output.journalWritten || !context.identity || !context.navigation) return {};
        const journalError =
          context.error === 'journal-write-failed' || context.error === 'journal-quota-exceeded' || context.error === 'other-tab';
        return { protectedGeneration: context.navigation.generation, ...(journalError ? { error: null } : {}) };
      }),
      raiseDocumentObserved: raise({ type: 'OBSERVED.DOCUMENT' }),
      raiseEditObserved: raise({ type: 'OBSERVED.EDIT' }),
      raiseJournalFailed: raise(({ event }) => ({
        type: 'OBSERVED.JOURNAL_FAILED' as const,
        quota: (event as unknown as { output: NavigationOutcome }).output.result === 'journal-quota-exceeded',
      })),
      raiseOtherTab: raise({ type: 'OBSERVED.OTHER_TAB' }),
    },
  }).createMachine({
    id: 'persistenceSave',
    type: 'parallel',
    context: {
      identity: null,
      generation: 0,
      dirty: false,
      explicitSaveRequired: false,
      sessionBlocked: false,
      protectedGeneration: null,
      conflict: null,
      operation: null,
      recovered: null,
      settledGeneration: null,
      error: null,
      protecting: null,
      exclusive: null,
      navigation: null,
      navigationBlock: null,
      latestIntent: 0,
    },
    on: {
      'RECOVERY.READY': { actions: ['acceptRecovery', 'raiseDocumentObserved'] },
      'DOCUMENT.CLOSED': { actions: ['closeDocument', 'raiseDocumentObserved'] },
      // Edits and session replacements for any document but the open one are late reports and are ignored.
      'DRAFT.CHANGED': { guard: 'forCurrentDocument', actions: ['acceptEdit', 'raiseEditObserved'] },
      'SESSION.REPLACED': { guard: 'forCurrentDocument', actions: ['acceptReplacement', 'raiseEditObserved'] },
      'SESSION.BLOCKED': { actions: 'blockSession' },
      'SESSION.RESUMED': { actions: 'resumeSession' },
      'SAVE.CONFLICT.OBSERVED': { guard: 'forCurrentDocument', actions: 'observeConflict' },
      'REMOTE.HEAD.OBSERVED': { guard: and(['remoteHeadMovedUnderDraft', not('serverIsSaving')]), actions: 'observeRemoteHead' },
      'SAVE.CONFLICT.RESOLVED': [
        // A started operation is never dropped while it is in flight; its receipt is still due.
        { guard: and(['forCurrentDocument', not('serverIsSaving')]), actions: 'resolveConflict' },
        { guard: 'forCurrentDocument', actions: 'resolveConflictKeepingOperation' },
      ],
      'EXCLUSIVE.REQUESTED': { guard: and(['exclusiveAllowedByContext', not('serverIsSaving')]), actions: 'beginExclusive' },
      'EXCLUSIVE.RELEASED': { actions: 'releaseExclusive' },
    },
    states: {
      journal: {
        initial: 'protected',
        on: {
          // No `reenter` here: a re-entering transition on a region would restart every sibling region and abort a save in flight.
          'OBSERVED.DOCUMENT': { target: '.protected' },
          'OBSERVED.JOURNAL_FAILED': { target: '.failed', actions: 'markJournalFailed' },
          'OBSERVED.OTHER_TAB': { target: '.other-tab', actions: 'markOtherTab' },
        },
        states: {
          protected: {
            always: { guard: 'needsProtection', target: 'protecting' },
            on: { 'OBSERVED.EDIT': { guard: 'needsProtection', target: 'protecting' } },
          },
          protecting: {
            entry: 'recordProtecting',
            always: { guard: 'protectedNow', target: 'protected' },
            invoke: {
              src: 'protectDraft',
              input: ({ context }) => ({
                identity: context.identity as PersistenceSaveIdentity,
                generation: context.generation,
                dirty: context.dirty,
                explicitSaveRequired: context.explicitSaveRequired,
              }),
              onDone: [
                { guard: 'protectedOtherTab', target: 'other-tab', actions: 'markOtherTab' },
                { target: 'protected', actions: 'markProtected' },
              ],
              onError: [
                { guard: 'abortedAndStale', target: 'protecting', reenter: true },
                { target: 'failed', actions: 'markJournalFailedFromError' },
              ],
            },
            on: {
              'OBSERVED.EDIT': { guard: 'protectionStale', target: 'protecting', reenter: true },
            },
          },
          failed: {
            always: { guard: 'protectedNow', target: 'protected' },
            on: {
              'OBSERVED.EDIT': { guard: 'needsProtection', target: 'protecting' },
              'PROTECTION.RETRY': { guard: 'canRetryProtection', target: 'protecting', reenter: true },
            },
          },
          // An edit stays in the editor; the stored recovery record of the other tab is never overwritten.
          'other-tab': {
            always: { guard: 'protectedNow', target: 'protected' },
            on: { 'OBSERVED.EDIT': {} },
          },
        },
      },
      server: {
        initial: 'idle',
        on: {
          'OBSERVED.DOCUMENT': { target: '.idle', actions: 'dropOperationOfAnotherDocument' },
        },
        states: {
          idle: {
            always: [
              { guard: 'hasConflict', target: 'conflict' },
              { guard: 'resumeRecovered', target: 'saving', actions: 'beginRecoveredOperation' },
              { guard: 'eligibleForAutomaticSave', target: 'waiting' },
            ],
            on: {
              'SAVE.MANUAL': { guard: 'canSaveManually', target: 'saving', actions: 'beginManualOperation' },
            },
          },
          waiting: {
            always: [
              { guard: 'hasConflict', target: 'conflict' },
              { guard: not('eligibleForAutomaticSave'), target: 'idle' },
            ],
            // Another edit starts the wait over; it can never save an older generation.
            on: {
              'OBSERVED.EDIT': { target: 'waiting', reenter: true },
              'SAVE.MANUAL': { guard: 'canSaveManually', target: 'saving', actions: 'beginManualOperation' },
            },
            after: {
              AUTOSAVE: { guard: 'eligibleForAutomaticSave', target: 'saving', actions: 'beginAutomaticOperation' },
            },
          },
          saving: {
            invoke: {
              src: 'saveOperation',
              input: ({ context }) => context.operation as PersistenceSaveOperation,
              onDone: [
                { guard: 'outcomeUnmatched', target: 'idle' },
                { guard: 'isConfirmed', target: 'idle', actions: 'settleConfirmed' },
                { guard: 'isConflict', target: 'idle', actions: 'settleConflict' },
                { guard: 'unknownForOpenDocument', target: 'unknown', actions: 'settleUnknown' },
                { target: 'idle', actions: 'settleUnknown' },
              ],
            },
            // The started operation outlives a document switch; the switch is applied once it settles.
            on: { 'OBSERVED.DOCUMENT': {} },
          },
          unknown: {
            on: {
              'SAVE.RETRY': { guard: 'canRetry', target: 'saving', actions: 'beginRetry' },
              'SAVE.MANUAL': { guard: 'canSaveManually', target: 'saving', actions: 'beginManualOperation' },
            },
            always: [
              { guard: 'hasConflict', target: 'conflict' },
              { guard: 'newerEditAfterFailure', target: 'waiting' },
            ],
          },
          conflict: {
            always: { guard: 'noConflict', target: 'idle' },
            on: {
              'SAVE.MANUAL': { guard: 'canSaveManually', target: 'saving', actions: 'beginManualOperation' },
            },
          },
        },
      },
      navigation: {
        initial: 'idle',
        on: {
          'NAVIGATION.REQUESTED': [
            // A request delivered twice is one request.
            { guard: 'duplicateNavigationRequest', actions: [] },
            // An older selection never overrides the state of a newer one; its caller reads `superseded`.
            { guard: 'nextIntentIsStale', actions: [] },
            { guard: 'navigationEditorNotReady', target: '.blocked', actions: ['recordNavigation', 'blockNavigationEditor'] },
            { target: '.protecting', actions: 'recordNavigation' },
          ],
          'OBSERVED.DOCUMENT': { target: '.idle' },
        },
        states: {
          idle: {},
          protecting: {
            invoke: {
              src: 'protectNavigation',
              input: ({ context }) => ({
                requestId: (context.navigation as NavigationRequest).requestId,
                identity: context.identity,
                generation: context.generation,
                dirty: context.dirty,
                explicitSaveRequired: context.explicitSaveRequired,
              }),
              onDone: [
                { guard: 'navigationCovered', target: 'allowed', actions: 'markNavigationProtected' },
                { guard: 'navigationJournalFailed', target: 'blocked', actions: ['blockNavigationFromOutcome', 'raiseJournalFailed'] },
                { guard: 'navigationOtherTab', target: 'blocked', actions: ['blockNavigationFromOutcome', 'raiseOtherTab'] },
                { target: 'blocked', actions: 'blockNavigationFromOutcome' },
              ],
            },
            on: {
              // An edit after the request makes the protection stale; the grant is never reused.
              'OBSERVED.EDIT': { target: 'blocked', actions: 'blockNavigationEdited' },
              // A newer request replaces this one. It restarts only this region, so the older protection is aborted.
              'NAVIGATION.REQUESTED': [
                { guard: 'duplicateNavigationRequest', actions: [] },
                { guard: 'nextIntentIsStale', actions: [] },
                { guard: 'navigationEditorNotReady', target: 'blocked', actions: ['recordNavigation', 'blockNavigationEditor'] },
                { target: 'protecting', reenter: true, actions: 'recordNavigation' },
              ],
            },
          },
          allowed: {
            on: {
              'OBSERVED.EDIT': { target: 'idle' },
              // Acting on a grant re-observes the editor. Unfinished composition ends the grant; a clean observation
              // leaves it as it was. A grant of another request is untouched (its caller reads `superseded`).
              'NAVIGATION.CONSUME': {
                guard: and(['consumeMatches', 'consumeEditorNotReady']),
                target: 'blocked',
                actions: 'blockNavigationEditor',
              },
            },
          },
          blocked: {},
        },
      },
    },
  });
}

export type PersistenceSaveMachine = ReturnType<typeof createPersistenceSaveMachine>;
export type PersistenceSaveSnapshot = SnapshotFrom<PersistenceSaveMachine>;

export type PersistenceSaveStatus = 'idle' | 'saving' | 'saved' | 'failed';
export type PersistenceProtection = 'protected' | 'pending' | 'failed' | 'other-tab';

/** What the display layer may read. It is derived from the machine and holds nothing of its own. */
export interface PersistenceSaveProjection {
  identity: PersistenceSaveIdentity | null;
  dirty: boolean;
  save: PersistenceSaveStatus;
  protection: PersistenceProtection;
  /** `undefined` when there is no conflict; `null` while the conflicting head could not be confirmed. */
  conflictRevisionId: string | null | undefined;
  error: PersistenceSaveErrorKind | null;
  explicitSaveRequired: boolean;
  /** A started save operation of the open document whose receipt is not yet reconciled. */
  operationPending: boolean;
  exclusive: PersistenceExclusiveKind | null;
  /** The machine's own answer to "would a manual save be accepted now". */
  canSaveManually: boolean;
  /** Nothing is unsent, in flight, undecided or in conflict, so the text may be replaced from PostgreSQL. */
  settled: boolean;
}

const projections = new WeakMap<object, PersistenceSaveProjection>();

export function selectPersistenceSaveProjection(snapshot: PersistenceSaveSnapshot): PersistenceSaveProjection {
  const cached = projections.get(snapshot);
  if (cached) return cached;
  const { context } = snapshot;
  const operationOfOpenDocument = sameIdentity(context.operation?.identity, context.identity);
  const saving = snapshot.matches({ server: 'saving' }) && operationOfOpenDocument;
  const protection: PersistenceProtection = snapshot.matches({ journal: 'failed' })
    ? 'failed'
    : snapshot.matches({ journal: 'other-tab' })
      ? 'other-tab'
      : snapshot.matches({ journal: 'protected' }) && !(context.identity && context.protectedGeneration !== context.generation)
        ? 'protected'
        : 'pending';
  const failed = context.error !== null || snapshot.matches({ server: 'unknown' }) || snapshot.matches({ server: 'conflict' });
  const projection: PersistenceSaveProjection = {
    identity: context.identity,
    dirty: context.dirty,
    save: saving ? 'saving' : failed ? 'failed' : context.dirty ? 'idle' : 'saved',
    protection,
    conflictRevisionId: context.conflict ? context.conflict.revisionId : undefined,
    error: context.error,
    explicitSaveRequired: context.explicitSaveRequired,
    operationPending: operationOfOpenDocument,
    exclusive: context.exclusive && sameIdentity(context.exclusive.identity, context.identity) ? context.exclusive.kind : null,
    canSaveManually: context.identity ? snapshot.can({ type: 'SAVE.MANUAL', identity: context.identity }) : false,
    settled:
      context.identity !== null &&
      !context.dirty &&
      context.conflict === null &&
      context.operation === null &&
      context.recovered === null &&
      context.exclusive === null &&
      !snapshot.matches({ server: 'saving' }) &&
      protection === 'protected' &&
      context.error === null,
  };
  projections.set(snapshot, projection);
  return projection;
}

export function persistenceSaveProjectionEqual(left: PersistenceSaveProjection, right: PersistenceSaveProjection): boolean {
  return (
    (left.identity === null ? right.identity === null : sameIdentity(left.identity, right.identity)) &&
    left.dirty === right.dirty &&
    left.save === right.save &&
    left.protection === right.protection &&
    left.conflictRevisionId === right.conflictRevisionId &&
    left.error === right.error &&
    left.explicitSaveRequired === right.explicitSaveRequired &&
    left.operationPending === right.operationPending &&
    left.exclusive === right.exclusive &&
    left.canSaveManually === right.canSaveManually &&
    left.settled === right.settled
  );
}

export type PersistenceNavigationResult =
  | { state: 'pending' }
  | { state: 'allowed' }
  | { state: 'blocked'; reason: PersistenceNavigationBlockReason };

/**
 * The result of one navigation request, read from the machine's final state.
 * A request that is no longer the machine's current one is `superseded`.
 */
export function selectPersistenceNavigationResult(snapshot: PersistenceSaveSnapshot, requestId: string): PersistenceNavigationResult {
  const { context } = snapshot;
  if (context.navigation?.requestId !== requestId) return { state: 'blocked', reason: 'superseded' };
  if (snapshot.matches({ navigation: 'protecting' })) return { state: 'pending' };
  if (snapshot.matches({ navigation: 'allowed' })) return { state: 'allowed' };
  if (snapshot.matches({ navigation: 'blocked' })) return { state: 'blocked', reason: context.navigationBlock ?? 'superseded' };
  return { state: 'blocked', reason: 'superseded' };
}
