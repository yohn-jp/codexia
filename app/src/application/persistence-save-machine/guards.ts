import {
  actorErrorOf,
  canWrite,
  eligibleForAutomaticSave,
  hasOperationForCurrentDocument,
  isAbort,
  journalProtectsCurrentGeneration,
  navigationOutcomeOf,
  outcomeAppliesToOpenSession,
  protectionIsStale,
  sameIdentity,
  sameOperation,
  saveOutcomeOf,
} from './predicates';
import type { PersistenceSaveIdentity, PersistenceSaveMachineContext, PersistenceSaveMachineEvent } from './types';

interface GuardArgs {
  context: PersistenceSaveMachineContext;
  event: PersistenceSaveMachineEvent;
}

/**
 * Every guard of the save machine. A guard only reads the context and the event; the transition tables in
 * `../persistence-save-machine.ts` decide the order in which they are tried. `serverIsSaving` is declared there
 * because it reads the machine's own state value.
 */
export const guards = {
  forCurrentDocument: ({ context, event }: GuardArgs) =>
    'identity' in event && sameIdentity(context.identity, event.identity as PersistenceSaveIdentity),
  needsProtection: ({ context }: GuardArgs) => context.identity !== null && context.protectedGeneration !== context.generation,
  protectedNow: ({ context }: GuardArgs) => journalProtectsCurrentGeneration(context),
  protectionStale: ({ context }: GuardArgs) => protectionIsStale(context),
  abortedAndStale: ({ context, event }: GuardArgs) => isAbort(actorErrorOf(event)) && protectionIsStale(context),
  protectedOtherTab: ({ event }: GuardArgs) => (event as { output?: unknown }).output === 'other-tab',
  hasConflict: ({ context }: GuardArgs) => context.conflict !== null,
  noConflict: ({ context }: GuardArgs) => context.conflict === null,
  resumeRecovered: ({ context }: GuardArgs) =>
    context.recovered !== null &&
    sameIdentity(context.recovered.identity, context.identity) &&
    context.conflict === null &&
    !context.sessionBlocked &&
    context.exclusive === null &&
    journalProtectsCurrentGeneration(context),
  eligibleForAutomaticSave: ({ context }: GuardArgs) => eligibleForAutomaticSave(context),
  /** An edit after a failed save re-arms the same operation, not a new one. */
  newerEditAfterFailure: ({ context }: GuardArgs) =>
    eligibleForAutomaticSave(context) &&
    hasOperationForCurrentDocument(context) &&
    context.settledOperation !== null &&
    context.generation > context.settledOperation.generation,
  canSaveManually: ({ context, event }: GuardArgs) =>
    event.type === 'SAVE.MANUAL' &&
    sameIdentity(context.identity, event.identity) &&
    canWrite(context) &&
    (context.dirty || hasOperationForCurrentDocument(context)) &&
    // An unconfirmed conflict head is re-attempted by an explicit save. A confirmed one needs a comparison first.
    (context.conflict === null || context.conflict.revisionId === null),
  canRetry: ({ context, event }: GuardArgs) =>
    event.type === 'SAVE.RETRY' &&
    sameIdentity(context.identity, event.identity) &&
    !context.sessionBlocked &&
    context.exclusive === null &&
    context.conflict === null &&
    hasOperationForCurrentDocument(context),
  exclusiveAllowedByContext: ({ context, event }: GuardArgs) =>
    event.type === 'EXCLUSIVE.REQUESTED' &&
    sameIdentity(context.identity, event.identity) &&
    context.exclusive === null &&
    canWrite(context) &&
    !context.dirty &&
    context.conflict === null &&
    context.operation === null &&
    context.recovered === null,
  canRetryProtection: ({ context, event }: GuardArgs) =>
    event.type === 'PROTECTION.RETRY' && sameIdentity(context.identity, event.identity) && !context.sessionBlocked,
  duplicateNavigationRequest: ({ context, event }: GuardArgs) =>
    event.type === 'NAVIGATION.REQUESTED' && event.requestId === context.navigation?.requestId,
  nextIntentIsStale: ({ context, event }: GuardArgs) =>
    event.type === 'NAVIGATION.REQUESTED' && event.intent !== undefined && event.intent < context.latestIntent,
  consumeMatches: ({ context, event }: GuardArgs) =>
    event.type === 'NAVIGATION.CONSUME' && context.navigation?.requestId === event.requestId,
  navigationGenerationChanged: ({ context }: GuardArgs) => context.navigation?.generation !== context.generation,
  consumeEditorNotReady: ({ event }: GuardArgs) => event.type === 'NAVIGATION.CONSUME' && event.editor !== 'ready',
  navigationEditorNotReady: ({ event }: GuardArgs) =>
    event.type === 'NAVIGATION.REQUESTED' && event.editor !== undefined && event.editor !== 'ready',
  /** A head that moved while the open document has unsent text and no operation of its own to reconcile is a conflict. */
  remoteHeadMovedUnderDraft: ({ context, event }: GuardArgs) =>
    event.type === 'REMOTE.HEAD.OBSERVED' &&
    sameIdentity(context.identity, event.identity) &&
    context.dirty &&
    context.conflict === null &&
    context.exclusive === null &&
    !hasOperationForCurrentDocument(context),
  // The protection is a grant only for the identity and generation that were current when it was requested.
  navigationCovered: ({ context, event }: GuardArgs) => {
    const output = navigationOutcomeOf(event);
    const request = context.navigation;
    if (output.result !== 'protected' || request === null || request.requestId !== output.requestId) return false;
    if (request.generation !== context.generation) return false;
    return request.identity === null ? context.identity === null : sameIdentity(request.identity, context.identity);
  },
  navigationJournalFailed: ({ event }: GuardArgs) => {
    const result = navigationOutcomeOf(event).result;
    return result === 'journal-failed' || result === 'journal-quota-exceeded';
  },
  navigationOtherTab: ({ event }: GuardArgs) => navigationOutcomeOf(event).result === 'other-tab',
  // Outcomes of the save operation, judged against the context at the time they arrive.
  outcomeUnmatched: ({ context, event }: GuardArgs) => !sameOperation(context.operation, saveOutcomeOf(event).operation),
  confirmedOtherTab: ({ context, event }: GuardArgs) => {
    const output = saveOutcomeOf(event);
    return output.kind === 'confirmed' && output.rebase?.protection === 'other-tab' && outcomeAppliesToOpenSession(context, output);
  },
  isConfirmed: ({ event }: GuardArgs) => saveOutcomeOf(event).kind === 'confirmed',
  isConflict: ({ event }: GuardArgs) => saveOutcomeOf(event).kind === 'conflict',
  isRejected: ({ event }: GuardArgs) => saveOutcomeOf(event).kind === 'rejected',
  unknownForOpenDocument: ({ context, event }: GuardArgs) => {
    const output = saveOutcomeOf(event);
    return output.kind === 'unknown' && outcomeAppliesToOpenSession(context, output);
  },
};
