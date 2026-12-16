import { and, assign, not, raise, type SnapshotFrom, setup, stateIn } from 'xstate';
import * as actions from './persistence-save-machine/actions';
import { createActors } from './persistence-save-machine/actors';
import { guards } from './persistence-save-machine/guards';
import { navigationOutcomeOf, sameIdentity } from './persistence-save-machine/predicates';
import type {
  NavigationRequest,
  PersistenceExclusiveKind,
  PersistenceNavigationBlockReason,
  PersistenceSaveErrorKind,
  PersistenceSaveIdentity,
  PersistenceSaveMachineContext,
  PersistenceSaveMachineEvent,
  PersistenceSaveMachineOptions,
  PersistenceSaveMachineServices,
  PersistenceSaveOperation,
  PersistenceSaveWriteControl,
} from './persistence-save-machine/types';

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

export { isStorageQuotaFailure } from './persistence-save-machine/predicates';
export type {
  PersistenceExclusiveKind,
  PersistenceNavigationBlockReason,
  PersistenceNavigationProtectionResult,
  PersistenceOperationSession,
  PersistenceSaveErrorKind,
  PersistenceSaveFailure,
  PersistenceSaveIdentity,
  PersistenceSaveMachineOptions,
  PersistenceSaveMachineServices,
  PersistenceSaveOperation,
  PersistenceSaveServiceResult,
  PersistenceSaveWriteControl,
  PersistenceSessionRebase,
  SessionProtection,
} from './persistence-save-machine/types';

/**
 * Creates the save machine. `services` are the journal, save protocol, API and
 * editor-session ports; they are bound once here and never replaced.
 *
 * The machine is one parallel root with one context. This file declares its vocabulary (actors, guards, actions) and
 * the whole transition table of the `journal`, `server` and `navigation` regions; the directory beside it holds the
 * bodies of the guards, actions and actors, and the types. No region has a context, a timer or an actor of its own.
 */
export function createPersistenceSaveMachine(services: PersistenceSaveMachineServices, options: PersistenceSaveMachineOptions = {}) {
  const autosaveDelayMs = options.autosaveDelayMs ?? 900;
  // A handle for requests that are already running. It follows the machine's `sessionBlocked`, so a service that has
  // bound its operation but not yet sent it can still be stopped, like an AbortController is a handle for a request.
  // One machine serves one actor (the coordinator creates both together), so the handle is never shared between sessions.
  const writeControl: PersistenceSaveWriteControl & { blocked: boolean } = { blocked: false, mayWrite: () => !writeControl.blocked };
  const createOperationId = () => services.createOperationId();
  return setup({
    types: {
      context: {} as PersistenceSaveMachineContext,
      events: {} as PersistenceSaveMachineEvent,
    },
    delays: { AUTOSAVE: autosaveDelayMs },
    actors: createActors(services, writeControl),
    guards: {
      ...guards,
      serverIsSaving: stateIn({ server: 'saving' }),
      dirtyInOtherTab: and([stateIn({ journal: 'other-tab' }), ({ context }) => context.dirty]),
    },
    actions: {
      acceptRecovery: assign(actions.acceptRecovery),
      closeDocument: assign(actions.closeDocument),
      acceptEdit: assign(actions.acceptEdit),
      acceptReplacement: assign(actions.acceptReplacement),
      // The only actions with an effect outside the context: they move the write handle with `sessionBlocked`.
      blockSession: assign(() => {
        writeControl.blocked = true;
        return { sessionBlocked: true };
      }),
      resumeSession: assign(() => {
        writeControl.blocked = false;
        return { sessionBlocked: false };
      }),
      observeConflict: assign(actions.observeConflict),
      observeRemoteHead: assign(actions.observeRemoteHead),
      resolveConflict: assign(actions.resolveConflict),
      resolveConflictKeepingOperation: assign(actions.resolveConflictKeepingOperation),
      beginExclusive: assign(actions.beginExclusive),
      releaseExclusive: assign(actions.releaseExclusive),
      dropOperationOfAnotherDocument: assign(actions.dropOperationOfAnotherDocument),
      beginAutomaticOperation: assign(args => actions.beginAutomaticOperation(args, createOperationId)),
      beginManualOperation: assign(args => actions.beginManualOperation(args, createOperationId)),
      beginRetry: assign(actions.beginRetry),
      beginRecoveredOperation: assign(actions.beginRecoveredOperation),
      settleConfirmed: assign(actions.settleConfirmed),
      settleConflict: assign(actions.settleConflict),
      settleUnknown: assign(actions.settleUnknown),
      settleRejected: assign(actions.settleRejected),
      markProtected: assign(actions.markProtected),
      markJournalFailed: assign(actions.markJournalFailed),
      markJournalFailedFromError: assign(actions.markJournalFailedFromError),
      markOtherTab: assign(actions.markOtherTab),
      recordProtecting: assign(actions.recordProtecting),
      recordNavigation: assign(actions.recordNavigation),
      blockNavigationEditor: assign(actions.blockNavigationEditor),
      blockNavigationEdited: assign(actions.blockNavigationEdited),
      blockNavigationOtherTab: assign({ navigationBlock: 'other-tab' }),
      blockNavigationFromOutcome: assign(actions.blockNavigationFromOutcome),
      markNavigationProtected: assign(actions.markNavigationProtected),
      raiseDocumentObserved: raise({ type: 'OBSERVED.DOCUMENT' }),
      raiseEditObserved: raise({ type: 'OBSERVED.EDIT' }),
      raiseJournalFailed: raise(({ event }) => ({
        type: 'OBSERVED.JOURNAL_FAILED' as const,
        quota: navigationOutcomeOf(event).result === 'journal-quota-exceeded',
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
      settledOperation: null,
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
                { guard: 'confirmedOtherTab', target: 'idle', actions: ['settleConfirmed', 'raiseOtherTab'] },
                { guard: 'isConfirmed', target: 'idle', actions: 'settleConfirmed' },
                { guard: 'isConflict', target: 'idle', actions: 'settleConflict' },
                { guard: 'isRejected', target: 'idle', actions: 'settleRejected' },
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
            always: { guard: 'dirtyInOtherTab', target: 'blocked', actions: 'blockNavigationOtherTab' },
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
            always: { guard: 'dirtyInOtherTab', target: 'blocked', actions: 'blockNavigationOtherTab' },
            on: {
              'OBSERVED.EDIT': { target: 'idle' },
              // Consume a matching grant at most once; invalid editor readiness blocks it.
              // A request with another ID leaves the current grant untouched.
              'NAVIGATION.CONSUME': [
                { guard: and(['consumeMatches', 'consumeEditorNotReady']), target: 'blocked', actions: 'blockNavigationEditor' },
                { guard: and(['consumeMatches', 'navigationGenerationChanged']), target: 'blocked', actions: 'blockNavigationEdited' },
                { guard: 'consumeMatches', target: 'consumed' },
              ],
            },
          },
          consumed: {},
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

/** The journal region's state, except that a `protected` region whose generation is stale is still `pending`. */
function protectionOf(snapshot: PersistenceSaveSnapshot): PersistenceProtection {
  const { context } = snapshot;
  if (snapshot.matches({ journal: 'failed' })) return 'failed';
  if (snapshot.matches({ journal: 'other-tab' })) return 'other-tab';
  return snapshot.matches({ journal: 'protected' }) && !(context.identity && context.protectedGeneration !== context.generation)
    ? 'protected'
    : 'pending';
}

const projections = new WeakMap<object, PersistenceSaveProjection>();

export function selectPersistenceSaveProjection(snapshot: PersistenceSaveSnapshot): PersistenceSaveProjection {
  const cached = projections.get(snapshot);
  if (cached) return cached;
  const { context } = snapshot;
  const operationOfOpenDocument = sameIdentity(context.operation?.identity, context.identity);
  const saving = snapshot.matches({ server: 'saving' }) && operationOfOpenDocument;
  const protection = protectionOf(snapshot);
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
  | { state: 'consumed' }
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
  if (snapshot.matches({ navigation: 'consumed' })) return { state: 'consumed' };
  if (snapshot.matches({ navigation: 'blocked' })) return { state: 'blocked', reason: context.navigationBlock ?? 'superseded' };
  return { state: 'blocked', reason: 'superseded' };
}
