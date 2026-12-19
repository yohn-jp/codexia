import type { ActorRefFrom } from 'xstate';
import { createActor } from 'xstate';
import type {
  AuthoringCoordinatorInput,
  AuthoringEvent,
  AuthoringJournal,
  AuthoringSaveActor,
  AuthoringScheduler,
  AuthoringSelection,
  AuthoringView,
  OpenDocumentCommand,
  TypedEditorProjectionMode,
} from './authoring-coordinator-contracts';
import { createSessionCommands } from './authoring-session';
import { createDocumentNavigation } from './document-navigation';
import type { PendingSave } from './draft-changes';
import {
  createPersistenceSaveMachine,
  type PersistenceSaveIdentity,
  type PersistenceSaveMachineServices,
  type PersistenceSaveProjection,
  type PersistenceSaveSnapshot,
  selectPersistenceSaveProjection,
} from './persistence-save-machine';
import type { ActiveDocument } from './persistence-save-state';
import { createProtectedDocumentOperations } from './protected-document-operations';
import { createTransitionProtection } from './transition-protection';

export type {
  AuthoringCoordinatorInput,
  AuthoringDocumentRead,
  AuthoringEvent,
  AuthoringJournal,
  AuthoringScheduler,
  AuthoringSelection,
  AuthoringServiceContext,
  AuthoringView,
  OpenDocumentCommand,
  OpenDocumentResult,
  RevalidateDocumentResult,
  SelectDocumentCommand,
  SessionGuard,
  TransitionProtection,
  TypedEditorProjectionMode,
} from './authoring-coordinator-contracts';
export type { OpenedSession } from './authoring-session';
export { deriveOpenedSession, pendingSaveKey, recoverablePendingSave } from './authoring-session';

/**
 * INTERNAL-BOUNDARIES §12.3: one plain TypeScript coordinator per authorScope, independent of React and the DOM.
 * This remains the sole public command/projection boundary and owns the EditorSession and save actor; internal modules
 * provide focused command implementations without adding another session or save authority.
 */
const DEFAULT_PROJECTION_INTERVAL_MS = 120;

const timerScheduler: AuthoringScheduler = {
  schedule(task, delayMs) {
    const handle = setTimeout(task, delayMs);
    return () => clearTimeout(handle);
  },
};

export function createAuthoringCoordinator<TEvidence, TJournal extends AuthoringJournal>(
  input: AuthoringCoordinatorInput<TEvidence, TJournal>,
) {
  const { authorScope } = input;
  const scheduler = input.scheduler ?? timerScheduler;
  const projectionIntervalMs = input.projectionIntervalMs ?? DEFAULT_PROJECTION_INTERVAL_MS;
  const createId = input.createId ?? (() => crypto.randomUUID());

  // Synchronous EditorSession and its bounded, read-only React projection.
  let session: ActiveDocument<TEvidence> | null = null;
  let projected: ActiveDocument<TEvidence> | null = null;
  let cancelProjection: (() => void) | null = null;
  const pendingSaves = new Map<string, PendingSave>();
  let selection: AuthoringSelection | null = input.initialSelection ?? null;
  let sessionEpoch = 0;
  let disposed = false;

  // A retired lease can be borrowed again while its previously sent operation settles (A → B → A).
  type Writer = { key: string; release(): void; users: number };
  let writer: Writer | null = null;
  const writers = new Map<string, Promise<Writer | null>>();
  const writerKey = (identity: AuthoringSelection) =>
    JSON.stringify(['codexia-document-writer', authorScope, identity.projectId, identity.documentId]);
  function canWriteDocument(): boolean {
    return Boolean(
      writer && session && writer.key === writerKey({ projectId: session.document.projectId, documentId: session.document.id }),
    );
  }
  function releaseWriterIfUnused(lease: Writer): void {
    if (lease.users || lease === writer) return;
    writers.delete(lease.key);
    lease.release();
  }
  async function borrowWriter(key: string): Promise<Writer | null> {
    let requested = writers.get(key);
    if (!requested) {
      requested = input.acquireDocumentWriter(key).then(release => (release ? { key, release, users: 0 } : null));
      writers.set(key, requested);
    }
    const lease = await requested;
    if (!lease) {
      if (writers.get(key) === requested) writers.delete(key);
      return null;
    }
    lease.users += 1;
    return lease;
  }
  function setWriter(next: Writer | null): void {
    const previous = writer;
    writer = next;
    if (previous !== null) releaseWriterIfUnused(previous);
  }
  function retainWriter(identity: AuthoringSelection): (() => void) | null {
    const held = writer;
    if (!held || held.key !== writerKey(identity)) return null;
    held.users += 1;
    return () => {
      held.users -= 1;
      releaseWriterIfUnused(held);
    };
  }
  async function withWriter<T>(identity: AuthoringSelection, run: () => Promise<T>, denied: T): Promise<T> {
    const release = retainWriter(identity);
    if (!release) return denied;
    try {
      return await run();
    } finally {
      release();
    }
  }

  let journal: TJournal | null = null;
  let view: AuthoringView | null = null;
  const listeners = new Set<() => void>();
  const eventListeners = new Set<(event: AuthoringEvent) => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const emit = (event: AuthoringEvent) => {
    for (const listener of [...eventListeners]) listener(event);
  };

  let projectionQueued = false;
  function project(): void {
    cancelProjection?.();
    cancelProjection = null;
    if (disposed || projected === session) return;
    projected = session;
    notify();
  }

  function projectAfterStep(): void {
    cancelProjection?.();
    cancelProjection = null;
    if (projectionQueued) return;
    projectionQueued = true;
    queueMicrotask(() => {
      projectionQueued = false;
      project();
    });
  }

  function write(next: ActiveDocument<TEvidence> | null, mode: TypedEditorProjectionMode = 'immediate'): void {
    session = next;
    if (mode === 'immediate' || next === null || projected === null || projected.document.id !== next.document.id) {
      projectAfterStep();
      return;
    }
    if (cancelProjection || projectionQueued) return;
    cancelProjection = scheduler.schedule(() => {
      cancelProjection = null;
      project();
    }, projectionIntervalMs);
  }

  const unguarded = input.createServices({
    journal: () => journal,
    session: {
      read: () => session,
      publish: next => write(next),
      requestRevalidation: () => emit({ type: 'revalidation-requested' }),
      reportSaveFailure: (identity, message) => emit({ type: 'save-failure-reported', identity, message }),
    },
    pendingSaves,
    editorCondition: () => (view?.isComposing() ? 'composing' : 'ready'),
    protectScratch: async () => {
      await view?.protectScratch();
    },
  });
  const services: PersistenceSaveMachineServices = {
    ...unguarded,
    protectDraft: (...args) => withWriter(args[0].identity, () => unguarded.protectDraft(...args), 'other-tab'),
    protectNavigation: (command, signal) => {
      if (!command.identity) return unguarded.protectNavigation(command, signal);
      const release = retainWriter(command.identity);
      if (release) return unguarded.protectNavigation(command, signal).finally(release);
      if (command.dirty) return Promise.resolve({ result: 'other-tab' });
      return unguarded.protectNavigation({ ...command, identity: null }, signal);
    },
    saveOperation: (...args) =>
      withWriter(args[0].identity, () => unguarded.saveOperation(...args), {
        kind: 'unknown',
        session: 'elsewhere',
        failure: 'session-blocked',
      }),
  };
  const actor = createActor(createPersistenceSaveMachine(services, input.machine), input.clock ? { clock: input.clock } : {});
  actor.start();
  type Actor = ActorRefFrom<ReturnType<typeof createPersistenceSaveMachine>>;
  const machine: Actor = actor;
  const authoringMachine: AuthoringSaveActor = machine;

  const readProjection = (): PersistenceSaveProjection => selectPersistenceSaveProjection(machine.getSnapshot());
  const isBlocked = (): boolean => machine.getSnapshot().context.sessionBlocked;
  function capture() {
    const epoch = sessionEpoch;
    return { isCurrent: () => !disposed && !isBlocked() && epoch === sessionEpoch };
  }

  const sessionCommands = createSessionCommands({
    readSession: () => session,
    writeSession: write,
    canWriteDocument,
    pendingSaves,
    machine: authoringMachine,
    readProjection,
  });
  const protection = createTransitionProtection({
    readSession: () => session,
    readView: () => view,
    machine: authoringMachine,
    editorChanged: sessionCommands.editorChanged,
    createId,
  });
  const navigation = createDocumentNavigation({
    authorScope,
    input,
    readJournal: () => journal,
    readSession: () => session,
    writeSession: next => write(next),
    readProjection,
    isBlocked,
    isDisposed: () => disposed,
    capture,
    advanceSessionEpoch: () => {
      sessionEpoch += 1;
    },
    sessionCommands,
    protection,
    machine: authoringMachine,
    pendingSaves,
    setSelection: next => {
      selection = next;
    },
    notify,
    emit,
    writer: {
      writerKey,
      getWriter: () => writer,
      setWriter,
      borrowWriter,
      releaseWriterIfUnused,
      canWriteDocument,
    },
  });

  function closeDocument(): void {
    navigation.releaseOpeningWriter();
    sessionEpoch += 1;
    write(null);
    machine.send({ type: 'DOCUMENT.CLOSED' });
    setWriter(null);
  }

  const protectedOperations = createProtectedDocumentOperations({
    input,
    authorScope,
    readSession: () => session,
    readJournal: () => journal,
    readView: () => view,
    readProjection,
    isBlocked,
    isSelectionCurrent: navigation.isSelectionCurrent,
    canWriteDocument,
    createId,
    capture,
    closeDocument,
    setSelection: next => {
      selection = next;
    },
    sessionCommands,
    protection,
  });

  function setSessionBlocked(blocked: boolean): void {
    if (blocked && !isBlocked()) {
      navigation.releaseOpeningWriter();
      sessionEpoch += 1;
    }
    machine.send({ type: blocked ? 'SESSION.BLOCKED' : 'SESSION.RESUMED' });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    navigation.releaseOpeningWriter();
    sessionEpoch += 1;
    cancelProjection?.();
    cancelProjection = null;
    listeners.clear();
    eventListeners.clear();
    machine.stop();
    setWriter(null);
  }

  return {
    authorScope,
    actor: machine,

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onEvent(listener: (event: AuthoringEvent) => void): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    getSessionProjection: (): ActiveDocument<TEvidence> | null => projected,
    getLoadingDocument: navigation.getLoadingDocument,
    readProjection,
    canWriteDocument,
    getSnapshot: (): PersistenceSaveSnapshot => machine.getSnapshot(),

    readSession: (): ActiveDocument<TEvidence> | null => session,
    selection: (): AuthoringSelection | null => selection,
    confirmSelection(next: AuthoringSelection | null): void {
      selection = next;
    },
    isSessionBlocked: isBlocked,
    isSelectionCurrent: navigation.isSelectionCurrent,
    currentSelectionIntent: navigation.currentSelectionIntent,
    hasPendingSelection: navigation.hasPendingSelection,
    capture,
    hasUnsettledText: sessionCommands.hasUnsettledText,

    journal: (): TJournal | null => journal,
    bindJournal(next: TJournal | null): void {
      journal = next;
    },
    bindView(next: AuthoringView | null): void {
      view = next;
    },

    editorChanged: sessionCommands.editorChanged,
    closeDocument,
    refreshDocument: sessionCommands.refreshDocument,
    holdRemoteHead: sessionCommands.holdRemoteHead,
    observeConflict: sessionCommands.observeConflict,
    attachEvidence: sessionCommands.attachEvidence,
    replaceEvidence: sessionCommands.replaceEvidence,
    replaceText: sessionCommands.replaceText,
    revertText: sessionCommands.revertText,
    applyRevision: sessionCommands.applyRevision,
    adoptRecoveredDraft: sessionCommands.adoptRecoveredDraft,

    saveManually: (identity: PersistenceSaveIdentity) => machine.send({ type: 'SAVE.MANUAL', identity }),
    retrySave: (identity: PersistenceSaveIdentity) => machine.send({ type: 'SAVE.RETRY', identity }),
    retryProtection: (identity: PersistenceSaveIdentity) => {
      if (canWriteDocument()) machine.send({ type: 'PROTECTION.RETRY', identity });
    },
    observeRemoteHead(identity: PersistenceSaveIdentity, revisionId: string) {
      machine.send({ type: 'REMOTE.HEAD.OBSERVED', identity, revisionId });
    },

    protectTransition: protection.protectTransition,
    confirmTransition: protection.confirmTransition,
    protectionOutcome: protection.protectionOutcome,
    beginSelection: navigation.beginSelection,
    openDocument: (command: OpenDocumentCommand, options: { isProjectCurrent(): boolean }) => navigation.openDocument(command, options),
    revalidateOpenDocument: navigation.revalidateOpenDocument,
    syncDocument: navigation.syncDocument,
    selectDocument: navigation.selectDocument,
    retryDocumentWriter: navigation.retryDocumentWriter,
    transitionTo: protectedOperations.transitionTo,
    restoreRevision: (revision: Parameters<typeof protectedOperations.restoreRevision>[0]) => {
      const opened = session?.document;
      return opened
        ? withWriter({ projectId: opened.projectId, documentId: opened.id }, () => protectedOperations.restoreRevision(revision), {
            kind: 'refused' as const,
            blocked: null,
          })
        : Promise.resolve({ kind: 'refused' as const, blocked: null });
    },
    adoptDatabaseRevision: () => {
      const opened = session?.document;
      return opened
        ? withWriter({ projectId: opened.projectId, documentId: opened.id }, protectedOperations.adoptDatabaseRevision, {
            kind: 'refused' as const,
          })
        : Promise.resolve({ kind: 'refused' as const });
    },
    prepareLegacyImport: protectedOperations.prepareLegacyImport,
    importLegacyDraft: protectedOperations.importLegacyDraft,

    setSessionBlocked,
    dispose,
  };
}

export type AuthoringCoordinator<TEvidence, TJournal extends AuthoringJournal = AuthoringJournal> = ReturnType<
  typeof createAuthoringCoordinator<TEvidence, TJournal>
>;
