import {
  actorErrorOf,
  applyRebase,
  isStorageQuotaFailure,
  navigationOutcomeOf,
  operationToStart,
  outcomeAppliesToOpenSession,
  sameIdentity,
  saveOutcomeOf,
} from './predicates';
import type {
  NavigationRequest,
  PersistenceNavigationBlockReason,
  PersistenceSaveErrorKind,
  PersistenceSaveMachineContext,
  PersistenceSaveMachineEvent,
  PersistenceSaveOperation,
} from './types';

interface ActionArgs {
  context: PersistenceSaveMachineContext;
  event: PersistenceSaveMachineEvent;
}

type ContextUpdate = Partial<PersistenceSaveMachineContext>;

/**
 * The context updates of the save machine. Each one is the body of an `assign`; the machine's `setup` wraps them, so
 * the update is typed by `PersistenceSaveMachineContext` and a misspelled field is a compile error. Updates that act
 * on a document's own identity are written once here and referenced by the transition tables.
 */

export function acceptRecovery({ context, event }: ActionArgs): ContextUpdate {
  if (event.type !== 'RECOVERY.READY') return {};
  const clean = event.recovery === 'clean';
  const protectedNow = clean || event.draftProtected === true;
  const sameDocument = sameIdentity(context.identity, event.identity);
  const reported = event.recovery === 'pending-save' && event.operationId ? event.operationId : null;
  // An operation is identified by its ID, not by which document is open. One already started, recovered, or
  // settled for this document is never registered a second time, however often it is reported.
  const sameAsOperation = reported !== null && context.operation?.operationId === reported;
  const sameAsRecovered = reported !== null && context.recovered?.operationId === reported;
  const settledForDocument = sameDocument && reported !== null && reported === context.settledOperation?.operationId;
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
    settledOperation: settledForDocument ? context.settledOperation : null,
    error: null,
  };
}

export function closeDocument(): ContextUpdate {
  return {
    identity: null,
    generation: 0,
    dirty: false,
    explicitSaveRequired: false,
    protectedGeneration: null,
    conflict: null,
    recovered: null,
    settledOperation: null,
    error: null,
    protecting: null,
  };
}

export function acceptEdit({ context, event }: ActionArgs): ContextUpdate {
  if (event.type !== 'DRAFT.CHANGED') return {};
  return {
    generation: event.generation,
    dirty: event.dirty,
    explicitSaveRequired: event.dirty ? context.explicitSaveRequired : false,
    // A newer edit can never reuse a protection that covered an older generation.
    protectedGeneration: context.protectedGeneration === event.generation ? context.protectedGeneration : null,
    error: context.error === 'other-tab' ? context.error : null,
  };
}

export function acceptReplacement({ event }: ActionArgs): ContextUpdate {
  if (event.type !== 'SESSION.REPLACED') return {};
  return {
    generation: event.generation,
    dirty: event.dirty,
    explicitSaveRequired: event.dirty && event.explicitSaveRequired === true,
    protectedGeneration: event.protection === 'protected' ? event.generation : null,
    error: event.protection === 'other-tab' ? 'other-tab' : null,
  };
}

export function observeConflict({ context, event }: ActionArgs): ContextUpdate {
  if (event.type !== 'SAVE.CONFLICT.OBSERVED' || !sameIdentity(context.identity, event.identity)) return {};
  return {
    conflict: { revisionId: event.revisionId ?? context.conflict?.revisionId ?? null },
    error: event.revisionId === null ? 'conflict-head-unconfirmed' : 'conflict',
  };
}

export function observeRemoteHead({ event }: ActionArgs): ContextUpdate {
  return event.type === 'REMOTE.HEAD.OBSERVED' ? { conflict: { revisionId: event.revisionId }, error: 'remote-revision-moved' } : {};
}

export function resolveConflict({ context, event }: ActionArgs): ContextUpdate {
  if (event.type !== 'SAVE.CONFLICT.RESOLVED' || !sameIdentity(context.identity, event.identity)) return {};
  return {
    conflict: null,
    error: null,
    operation: sameIdentity(context.operation?.identity, context.identity) ? null : context.operation,
  };
}

export function resolveConflictKeepingOperation({ context, event }: ActionArgs): ContextUpdate {
  return event.type === 'SAVE.CONFLICT.RESOLVED' && sameIdentity(context.identity, event.identity) ? { conflict: null, error: null } : {};
}

export function beginExclusive({ event }: ActionArgs): ContextUpdate {
  return event.type === 'EXCLUSIVE.REQUESTED' ? { exclusive: { kind: event.kind, identity: event.identity } } : {};
}

export function releaseExclusive({ context, event }: ActionArgs): ContextUpdate {
  return event.type === 'EXCLUSIVE.RELEASED' && context.exclusive?.kind === event.kind ? { exclusive: null } : {};
}

export function dropOperationOfAnotherDocument({ context }: ActionArgs): ContextUpdate {
  return { operation: sameIdentity(context.operation?.identity, context.identity) ? context.operation : null };
}

/** An automatic save: re-check the open document's operation under its ID, or start a new one. */
export function beginAutomaticOperation({ context }: ActionArgs, createOperationId: () => string): ContextUpdate {
  return { operation: operationToStart(context, createOperationId), error: null };
}

/** An explicit save: the same operation choice as an automatic one, and it also replaces an unconfirmed conflict head. */
export function beginManualOperation({ context }: ActionArgs, createOperationId: () => string): ContextUpdate {
  return { operation: operationToStart(context, createOperationId), conflict: null, error: null };
}

export function beginRetry({ context }: ActionArgs): ContextUpdate {
  return { operation: { ...(context.operation as PersistenceSaveOperation), reconcileReplay: true }, error: null };
}

export function beginRecoveredOperation({ context }: ActionArgs): ContextUpdate {
  return { operation: context.recovered, recovered: null, error: null };
}

export function settleConfirmed({ context, event }: ActionArgs): ContextUpdate {
  const output = saveOutcomeOf(event);
  if (output.kind !== 'confirmed') return {};
  const open = outcomeAppliesToOpenSession(context, output);
  return {
    operation: null,
    ...(open ? { settledOperation: { operationId: output.operation.operationId, generation: output.operation.generation } } : {}),
    ...(open && output.rebase ? applyRebase(output.rebase, context) : {}),
    ...(open && output.conflictRevisionId
      ? { conflict: { revisionId: output.conflictRevisionId }, error: 'remote-revision-moved' as const }
      : {}),
    ...(open && !output.conflictRevisionId ? { error: output.rebase?.protection === 'other-tab' ? ('other-tab' as const) : null } : {}),
  };
}

export function settleConflict({ context, event }: ActionArgs): ContextUpdate {
  const output = saveOutcomeOf(event);
  if (output.kind !== 'conflict') return {};
  const open = outcomeAppliesToOpenSession(context, output);
  return {
    operation: null,
    ...(open
      ? {
          settledOperation: { operationId: output.operation.operationId, generation: output.operation.generation },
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
}

export function settleRejected({ context, event }: ActionArgs): ContextUpdate {
  const output = saveOutcomeOf(event);
  if (output.kind !== 'rejected') return {};
  if (!outcomeAppliesToOpenSession(context, output)) return { operation: null };
  return {
    operation: null,
    error: 'save-failed',
    settledOperation: { operationId: output.operation.operationId, generation: output.operation.generation },
  };
}

export function settleUnknown({ context, event }: ActionArgs): ContextUpdate {
  const output = saveOutcomeOf(event);
  if (output.kind !== 'unknown') return {};
  const open = outcomeAppliesToOpenSession(context, output);
  // The operation stays for the open document so it can be re-checked under the same ID.
  // For another document the journal keeps it and a reopen recovers it.
  if (!open) return { operation: null };
  return {
    error: output.failure,
    settledOperation: { operationId: output.operation.operationId, generation: context.generation },
    ...(output.conflictRevisionId ? { conflict: { revisionId: output.conflictRevisionId } } : {}),
  };
}

export function markProtected({ context }: ActionArgs): ContextUpdate {
  return {
    protectedGeneration: context.protecting ? context.protecting.generation : context.protectedGeneration,
    protecting: null,
    error:
      context.error === 'journal-write-failed' || context.error === 'journal-quota-exceeded' || context.error === 'other-tab'
        ? null
        : context.error,
  };
}

export function markJournalFailed({ event }: ActionArgs): ContextUpdate {
  const error: PersistenceSaveErrorKind =
    event.type === 'OBSERVED.JOURNAL_FAILED' && event.quota ? 'journal-quota-exceeded' : 'journal-write-failed';
  return { error, protecting: null };
}

export function markJournalFailedFromError({ event }: ActionArgs): ContextUpdate {
  const error: PersistenceSaveErrorKind = isStorageQuotaFailure(actorErrorOf(event)) ? 'journal-quota-exceeded' : 'journal-write-failed';
  return { error, protecting: null };
}

export function markOtherTab(): ContextUpdate {
  return { protectedGeneration: null, error: 'other-tab', protecting: null };
}

export function recordProtecting({ context }: ActionArgs): ContextUpdate {
  return { protecting: { identity: context.identity, generation: context.generation } };
}

export function recordNavigation({ context, event }: ActionArgs): ContextUpdate {
  if (event.type !== 'NAVIGATION.REQUESTED') return {};
  const navigation: NavigationRequest = {
    requestId: event.requestId,
    intent: event.intent ?? null,
    identity: context.identity,
    generation: context.generation,
  };
  return { navigation, navigationBlock: null, latestIntent: Math.max(context.latestIntent, event.intent ?? 0) };
}

export function blockNavigationEditor({ event }: ActionArgs): ContextUpdate {
  const navigationBlock: PersistenceNavigationBlockReason =
    (event.type === 'NAVIGATION.REQUESTED' || event.type === 'NAVIGATION.CONSUME') && event.editor === 'unavailable'
      ? 'editor-unavailable'
      : 'ime-composing';
  return { navigationBlock };
}

export function blockNavigationEdited(): ContextUpdate {
  return { navigationBlock: 'edited-during-protection' };
}

export function blockNavigationFromOutcome({ event }: ActionArgs): ContextUpdate {
  const output = navigationOutcomeOf(event);
  return { navigationBlock: output.result === 'protected' ? 'edited-during-protection' : output.result };
}

// Only a draft this request actually wrote is a journal fact. Leaving a clean text proves nothing about the
// journal, and a save, receipt or conflict error is not the journal's to clear.
export function markNavigationProtected({ context, event }: ActionArgs): ContextUpdate {
  const output = navigationOutcomeOf(event);
  if (output.result !== 'protected' || !output.journalWritten || !context.identity || !context.navigation) return {};
  const journalError =
    context.error === 'journal-write-failed' || context.error === 'journal-quota-exceeded' || context.error === 'other-tab';
  return { protectedGeneration: context.navigation.generation, ...(journalError ? { error: null } : {}) };
}
