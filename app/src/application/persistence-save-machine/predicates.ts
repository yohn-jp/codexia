import type {
  NavigationOutcome,
  PersistenceOperationSession,
  PersistenceSaveIdentity,
  PersistenceSaveMachineContext,
  PersistenceSaveOperation,
  PersistenceSessionRebase,
  SaveOutcome,
} from './types';

/**
 * Pure facts about the machine context. Guards and actions share these so that a fact is judged in one place.
 * Nothing here reads or writes state; the machine remains the only owner of every decision.
 */

export function sameIdentity(left: PersistenceSaveIdentity | null | undefined, right: PersistenceSaveIdentity | null | undefined): boolean {
  return Boolean(left && right && left.projectId === right.projectId && left.documentId === right.documentId);
}

export function conflictStatus(error: unknown): boolean {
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

export function isAbort(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
}

/**
 * The only place where the result of an invoked actor is read from an event. XState's `setup` guards and actions do
 * not know which invoke raised the event, so the output is narrowed here once instead of being cast at every use.
 * The invoking states below are the only ones that route a done event to these readers.
 */
function actorOutput(event: { type: string }): unknown {
  if (!('output' in event)) throw new Error(`Event ${event.type} carries no actor output.`);
  return (event as { output: unknown }).output;
}

export function saveOutcomeOf(event: { type: string }): SaveOutcome {
  return actorOutput(event) as SaveOutcome;
}

export function navigationOutcomeOf(event: { type: string }): NavigationOutcome {
  return actorOutput(event) as NavigationOutcome;
}

/** The error an `onError` transition received, or `undefined` for any other event. */
export function actorErrorOf(event: { type: string }): unknown {
  return (event as { error?: unknown }).error;
}

/** The same document is open and its session is still the one the operation belongs to. */
export function outcomeAppliesToOpenSession(
  context: PersistenceSaveMachineContext,
  output: { operation: PersistenceSaveOperation; session: PersistenceOperationSession },
): boolean {
  return output.session === 'open' && sameIdentity(context.identity, output.operation.identity);
}

export function sameOperation(left: PersistenceSaveOperation | null, right: PersistenceSaveOperation): boolean {
  return Boolean(
    left && sameIdentity(left.identity, right.identity) && left.operationId === right.operationId && left.generation === right.generation,
  );
}

export function journalProtectsCurrentGeneration(context: PersistenceSaveMachineContext): boolean {
  return context.identity !== null && context.protectedGeneration === context.generation;
}

export function hasOperationForCurrentDocument(context: PersistenceSaveMachineContext): boolean {
  return Boolean(context.operation && sameIdentity(context.operation.identity, context.identity));
}

export function canWrite(context: PersistenceSaveMachineContext): boolean {
  return context.identity !== null && !context.sessionBlocked && context.exclusive === null && journalProtectsCurrentGeneration(context);
}

/** A document the machine may write automatically: unsent text, protected, no conflict, no pending explicit decision. */
export function eligibleForAutomaticSave(context: PersistenceSaveMachineContext): boolean {
  return (
    canWrite(context) &&
    context.dirty &&
    context.conflict === null &&
    !context.explicitSaveRequired &&
    (context.settledOperation === null || context.generation > context.settledOperation.generation)
  );
}

/** A protection that was requested for another identity or generation than the current one. */
export function protectionIsStale(context: PersistenceSaveMachineContext): boolean {
  return (
    !context.protecting ||
    context.protecting.generation !== context.generation ||
    !sameIdentity(context.protecting.identity, context.identity)
  );
}

export function applyRebase(rebase: PersistenceSessionRebase, context: PersistenceSaveMachineContext) {
  return {
    generation: rebase.generation,
    dirty: rebase.dirty,
    protectedGeneration: rebase.protection === 'protected' ? rebase.generation : null,
    // An explicit-save decision made while the operation was in flight still stands for the remaining text.
    explicitSaveRequired: rebase.dirty ? context.explicitSaveRequired : false,
  };
}

/**
 * The operation an explicit or automatic save starts for the open document: the operation already started for it is
 * re-checked under the same ID, otherwise a new one is created. `createOperationId` is called only in the second case.
 */
export function operationToStart(context: PersistenceSaveMachineContext, createOperationId: () => string): PersistenceSaveOperation {
  if (context.operation && hasOperationForCurrentDocument(context)) return { ...context.operation, reconcileReplay: true };
  return {
    identity: context.identity as PersistenceSaveIdentity,
    operationId: createOperationId(),
    generation: context.generation,
    reconcileReplay: false,
  };
}
