import type { DocumentRevision, Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { type ActorRefFrom, createActor, waitFor } from 'xstate';
import type { TextChange } from '../editor/evidence';
import type { PersistenceDraftEntry } from '../storage/journal';
import { composeDraftChanges, minimalTextChanges, type PendingSave, recoveredTextChanges } from './draft-changes';
import {
  createPersistenceSaveMachine,
  type PersistenceNavigationBlockReason,
  type PersistenceSaveIdentity,
  type PersistenceSaveMachineOptions,
  type PersistenceSaveMachineServices,
  type PersistenceSaveProjection,
  type PersistenceSaveSnapshot,
  type SessionProtection,
  selectPersistenceNavigationResult,
  selectPersistenceSaveProjection,
} from './persistence-save-machine';
import { type ActiveDocument, withRemoteHead } from './persistence-save-state';
import { EditedDuringProtectionError, readyTargetForApply } from './recovery-read';

/**
 * The Authoring Coordinator (INTERNAL-BOUNDARIES §12.3). It is plain TypeScript: no React, no DOM, no `window`.
 * The Composition Root creates it once per author scope and disposes it with that scope.
 *
 * It owns, and nothing else writes:
 * - the EditorSession: the open document's identity, base Revision, text and edit generation, readable synchronously;
 * - the lifecycle identities that decide whether an asynchronous result may still be applied: the selection intent,
 *   the document-session epoch and the document read sequence. They mean different things and are never merged;
 * - the save / recovery / conflict / transition-protection machine actor, as the only way to ask it anything.
 *
 * It does not decide whether anything may be saved or whether a transition is allowed. The machine does; the
 * coordinator forwards the observation and acts on the answer.
 */

/** The journal reads the coordinator needs to open a document: the recovery record of one document. */
export interface AuthoringJournal {
  getPersistenceDraft(projectId: string, documentId: string, authorScope: string): Promise<PersistenceDraftEntry | undefined>;
  /** Compare-and-delete: removes the record only when it is still exactly the expected one. */
  removePersistenceDraft(
    projectId: string,
    documentId: string,
    authorScope: string,
    expectedGeneration?: number,
    expectedContent?: Pick<PersistenceDraftEntry, 'baseRevisionId' | 'baseMarkdown' | 'markdown'>,
  ): Promise<boolean>;
}

/** What the open document's editor view lets the coordinator observe and protect. */
export interface AuthoringView {
  isComposing(): boolean;
  /**
   * The text exactly as the editor holds it, or `undefined` when no editor is mounted (nothing to observe).
   * Throws while a composition is unfinished or the editor is not ready.
   */
  readForNavigation(): string | undefined;
  /** Flushes the scratch pad before a transition. */
  protectScratch(): Promise<void>;
  /** Flushes the resume position before a transition. */
  flushResume(): void;
  /** Resolves once the editor has rendered what it was last given (one frame). */
  settle(): Promise<void>;
}

export interface AuthoringDocumentRead {
  document: PersistenceDocument;
  revision: DocumentRevision | null;
}

function assertDocumentHead(read: AuthoringDocumentRead, projectId: string, documentId: string): void {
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

export interface AuthoringSelection {
  projectId: string;
  documentId: string;
}

/** The ports the save services need. The coordinator hands them out; it does not hand out its own state. */
export interface AuthoringServiceContext<TEvidence, TJournal> {
  journal(): TJournal | null;
  session: {
    read(): ActiveDocument<TEvidence> | null;
    publish(next: ActiveDocument<TEvidence>): void;
    /** The open document was reopened while its operation was in flight; read it again. */
    requestRevalidation(): void;
    /** The server's own wording for a failed save, kept for display only. It never decides anything. */
    reportSaveFailure(identity: PersistenceSaveIdentity, message: string): void;
  };
  pendingSaves: Map<string, PendingSave>;
  editorCondition(): 'ready' | 'composing';
  protectScratch(): Promise<void>;
}

type MachineClock = NonNullable<NonNullable<Parameters<typeof createActor>[1]>['clock']>;

export interface AuthoringScheduler {
  schedule(task: () => void, delayMs: number): () => void;
}

export interface AuthoringCoordinatorInput<TEvidence, TJournal extends AuthoringJournal> {
  authorScope: string;
  acquireDocumentWriter(key: string): Promise<(() => void) | null>;
  createServices(context: AuthoringServiceContext<TEvidence, TJournal>): PersistenceSaveMachineServices;
  readDocument(projectId: string, documentId: string, signal?: AbortSignal): Promise<AuthoringDocumentRead>;
  /** The evidence an opened document starts with, before its evidence has been read. */
  initialEvidence(revision: DocumentRevision): TEvidence;
  /** Reads the evidence of exactly this Revision (the document's anchors resolved against its text). */
  readEvidence(revision: DocumentRevision): Promise<TEvidence>;
  /** Writes a restore as a new Revision under the given operation. A repeat of the same operation ID replays. */
  restoreRevision(
    projectId: string,
    documentId: string,
    operation: { baseRevisionId: string; sourceRevisionId: string; idempotencyKey: string },
  ): Promise<{ document: PersistenceDocument; revision: DocumentRevision; replayed?: boolean }>;
  /** How a failed write is to be read: the result is unknown (retry the same operation), a conflict, or a refusal. */
  classifyFailure(error: unknown): 'unknown' | 'conflict' | 'other';
  initialSelection?: AuthoringSelection | null;
  machine?: PersistenceSaveMachineOptions;
  /** The machine's clock for its delayed transitions. Tests inject a simulated one. */
  clock?: MachineClock;
  /** Upper bound on how often a typed text is projected to React. The synchronous session is always current. */
  projectionIntervalMs?: number;
  scheduler?: AuthoringScheduler;
  createId?(): string;
}

/** Everything the presentation layer is told about, as events. None of them is a decision. */
export type AuthoringEvent =
  /**
   * A document was applied as the open session. It is raised synchronously inside the step that applied it, so a
   * listener updates its own view state (route, notice, reading position) before anything else can run.
   */
  | {
      type: 'document-opened';
      projectId: string;
      documentId: string;
      revision: DocumentRevision;
      /** The selection intent that opened it. Absent for a refresh of the open document. */
      intent: number | undefined;
      replaceRoute: boolean;
      /** The document was already the open one: this is a re-read, not a switch. */
      sameDocument: boolean;
      recovery: 'clean' | 'draft' | 'pending-save' | 'stale-draft';
    }
  /** A target document is being read. Whatever the view showed about the previous document's history is stale. */
  | { type: 'document-read-started' }
  | { type: 'revalidation-requested' }
  | { type: 'save-failure-reported'; identity: PersistenceSaveIdentity; message: string };

/**
 * Revalidating clean text can open the observed head; a conflict is held for the comparison view.
 */
export type RevalidateDocumentResult =
  | { kind: 'unchanged' }
  | { kind: 'opened' }
  | { kind: 'conflict' }
  | { kind: 'unsettled' }
  | { kind: 'dropped' }
  | { kind: 'failed'; error: unknown };

/** `dropped` is not a failure: the request was superseded, blocked by the machine (`blocked`), or the session ended. */
export type OpenDocumentResult =
  | { kind: 'opened' }
  | { kind: 'dropped'; blocked: PersistenceNavigationBlockReason | null }
  | { kind: 'failed'; error: unknown };

export type TransitionProtection = { allowed: true } | { allowed: false; reason: PersistenceNavigationBlockReason | null };

/** A captured document session. It stays valid until the session is replaced, closed, blocked or disposed. */
export interface SessionGuard {
  isCurrent(): boolean;
}

export interface OpenDocumentCommand {
  projectId: string;
  documentId: string;
  /** Present when the author selected the document; absent when the open document is re-read. */
  selection?: { intent: number; replaceRoute: boolean };
}

export interface SelectDocumentCommand {
  /** The selection intent, from `beginSelection()` at the moment the author asked. */
  intent: number;
  projectId: string;
  documentId: string;
  /** The document is already the open one: it is protected but not read again. */
  alreadyOpen: boolean;
  /** Protect the source even when the document is already open (a continue request carries a position). */
  force?: boolean;
  replaceRoute?: boolean;
  /** The caller's project is still the one the selection was made in. */
  isProjectCurrent(): boolean;
  /** Runs after the source is protected and the selection is still the newest, before the target is read. */
  onProtected?(intent: number): void;
  /** Runs when the selection settles, whatever the result. */
  onSettled?(intent: number): void;
}

export type TypedEditorProjectionMode = 'deferred' | 'immediate';

const DEFAULT_PROJECTION_INTERVAL_MS = 120;

const timerScheduler: AuthoringScheduler = {
  schedule(task, delayMs) {
    const handle = setTimeout(task, delayMs);
    return () => clearTimeout(handle);
  },
};

function sameDocument(value: ActiveDocument<unknown> | null, projectId: string, documentId: string): boolean {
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

export function createAuthoringCoordinator<TEvidence, TJournal extends AuthoringJournal>(
  input: AuthoringCoordinatorInput<TEvidence, TJournal>,
) {
  const { authorScope } = input;
  const scheduler = input.scheduler ?? timerScheduler;
  const projectionIntervalMs = input.projectionIntervalMs ?? DEFAULT_PROJECTION_INTERVAL_MS;
  const createId = input.createId ?? (() => crypto.randomUUID());

  // ── EditorSession. Written only by the commands below; read synchronously by everyone. ──────────────────────────
  let session: ActiveDocument<TEvidence> | null = null;
  // What React is shown. A typed text reaches it at a bounded rate; every other change reaches it at once.
  let projected: ActiveDocument<TEvidence> | null = null;
  let cancelProjection: (() => void) | null = null;
  const pendingSaves = new Map<string, PendingSave>();
  let selection: AuthoringSelection | null = input.initialSelection ?? null;

  // ── Lifecycle identities. Each answers one question; none is a stand-in for another. ────────────────────────────
  /** The newest "open this" request. An older request's result never overrides a newer selection. */
  let selectionIntent = 0;
  /** The document session in force. It changes when a document is applied or the session is closed. */
  let sessionEpoch = 0;
  /** The newest read of a target document. A superseded read neither applies nor clears the loading state. */
  let documentRead = 0;
  /** The selection that is protecting its source or reading its target right now. */
  let pendingSelection: number | undefined;
  let loadingDocument = false;
  let disposed = false;
  let lastGrant: string | null = null;

  // A retired lease can be borrowed again while its previously sent operation settles (A → B → A).
  type Writer = { key: string; release(): void; users: number };
  let writer: Writer | null = null;
  let releaseOpeningWriter: (() => void) | undefined;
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

  /** Shows React the session as it is now. Whatever was scheduled for a typed text is included, so it is dropped. */
  function project(): void {
    cancelProjection?.();
    cancelProjection = null;
    if (disposed || projected === session) return;
    projected = session;
    notify();
  }

  /**
   * A structural change (a document, a Revision, evidence, a conflict) is shown at the end of the current synchronous
   * step, not in the middle of it. The editor reports a keystroke and the evidence it moved in the same step; the
   * projection must take both, or React would be shown the text of one keystroke earlier than the editor holds.
   */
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
      // A reader can leave without touching the manuscript journal; scratch still uses its own protection.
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

  const readProjection = (): PersistenceSaveProjection => selectPersistenceSaveProjection(machine.getSnapshot());
  const isBlocked = (): boolean => machine.getSnapshot().context.sessionBlocked;

  function capture(): SessionGuard {
    const epoch = sessionEpoch;
    return { isCurrent: () => !disposed && !isBlocked() && epoch === sessionEpoch };
  }

  // ── Commands on the session ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * The editor reports a change synchronously. The session takes the new text and a new generation at once; the
   * machine is told the observation. Whether it is saved, protected or in conflict is decided there.
   */
  function editorChanged(markdown: string, changes: TextChange[]): void {
    const current = session;
    if (!current || !canWriteDocument() || markdown === current.markdown) return;
    const pending = pendingSaves.get(pendingSaveKey({ projectId: current.document.projectId, documentId: current.document.id }));
    const dirty = markdown !== current.baseMarkdown || Boolean(pending && markdown !== pending.markdown);
    const generation = current.generation + 1;
    write({ ...current, markdown, textChanges: composeDraftChanges(current, pending, markdown, changes), generation }, 'deferred');
    machine.send({
      type: 'DRAFT.CHANGED',
      identity: { projectId: current.document.projectId, documentId: current.document.id },
      generation,
      dirty,
    });
  }

  /** The open document and the machine agree on which document is open, so closing is one command. */
  function closeDocument(): void {
    releaseOpeningWriter?.();
    sessionEpoch += 1;
    write(null);
    machine.send({ type: 'DOCUMENT.CLOSED' });
    setWriter(null);
  }

  /** The head of the open document moved while its metadata did not conflict with the text. */
  function refreshDocument(document: PersistenceDocument): boolean {
    const current = session;
    if (!current || current.document.id !== document.id || current.document.projectId !== document.projectId) return false;
    if (current.document === document) return true;
    write({ ...current, document });
    return true;
  }

  /** Keeps the head Revision a conflict points at, for the comparison view. Whether it conflicts is the machine's fact. */
  function holdRemoteHead(head: DocumentRevision, document?: PersistenceDocument): boolean {
    const current = session;
    if (!current) return false;
    write(withRemoteHead(document ? { ...current, document } : current, head));
    return true;
  }

  /** A save, a restore or a revalidation observed a head the open text does not rest on. */
  function observeConflict(identity: PersistenceSaveIdentity, head: DocumentRevision): boolean {
    machine.send({ type: 'SAVE.CONFLICT.OBSERVED', identity, revisionId: head.id });
    return holdRemoteHead(head);
  }

  function sameOpenRevision(identity: { projectId: string; documentId: string; revisionId: string }): ActiveDocument<TEvidence> | null {
    const current = session;
    return current && sameDocument(current, identity.projectId, identity.documentId) && current.revision.id === identity.revisionId
      ? current
      : null;
  }

  /** The evidence read for exactly the open Revision. Unsent text or a conflict means it needs the author's review. */
  function attachEvidence(
    identity: { projectId: string; documentId: string; revisionId: string },
    evidence: (unsettled: boolean) => TEvidence,
  ): boolean {
    const current = sameOpenRevision(identity);
    if (!current) return false;
    const projection = readProjection();
    write({
      ...current,
      evidence: evidence(projection.dirty || projection.conflictRevisionId !== undefined),
      evidenceLoadKey: current.evidenceLoadKey + 1,
    });
    return true;
  }

  /**
   * The editor followed its evidence anchors through an edit. This happens with every keystroke, so it is part of the
   * typed text's bounded projection and never a structural change of its own. The session holds it at once.
   */
  function replaceEvidence(documentId: string, evidence: TEvidence): boolean {
    const current = session;
    if (!current || current.document.id !== documentId) return false;
    write({ ...current, evidence }, 'deferred');
    return true;
  }

  /** The unsent text and a conflict mean the evidence read for the saved Revision needs the author's review. */
  function hasUnsettledText(): boolean {
    const projection = readProjection();
    return projection.dirty || projection.conflictRevisionId !== undefined;
  }

  /**
   * Replaces the open text as one step: the session takes the text under a new generation and the machine learns it.
   * Returns the new generation, or `null` when no document is open.
   */
  function replaceText(markdown: string, state: { dirty: boolean; protection: SessionProtection }): number | null {
    const current = session;
    if (!current || !canWriteDocument()) return null;
    const generation = current.generation + 1;
    write({ ...current, markdown, textChanges: undefined, generation });
    machine.send({
      type: 'SESSION.REPLACED',
      identity: { projectId: current.document.projectId, documentId: current.document.id },
      generation,
      dirty: state.dirty,
      protection: state.protection,
    });
    return generation;
  }

  /** Puts the text back after a replacement that could not be protected, when nothing was typed meanwhile. */
  function revertText(markdown: string, replacedGeneration: number): boolean {
    const current = session;
    if (!current || current.generation !== replacedGeneration) return false;
    return replaceText(markdown, { dirty: false, protection: 'pending' }) !== null;
  }

  /** A Revision (a restore or the database head) becomes the open text. The previous text and conflict are gone. */
  function applyRevision(next: {
    document: PersistenceDocument;
    revision: DocumentRevision;
    evidence: TEvidence;
    resolveConflict: boolean;
  }): boolean {
    const current = session;
    if (!current) return false;
    const identity = { projectId: current.document.projectId, documentId: current.document.id };
    const generation = current.generation + 1;
    write({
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

  /** Keeps the recovered text on top of the newest Revision. Only a manual save may write it. */
  function adoptRecoveredDraft(): boolean {
    const current = session;
    const remote = current?.remoteHead;
    if (!current || !remote || !canWriteDocument()) return false;
    if (readProjection().conflictRevisionId !== remote.id) return false;
    const identity = { projectId: current.document.projectId, documentId: current.document.id };
    pendingSaves.delete(pendingSaveKey(identity));
    const generation = current.generation + 1;
    machine.send({ type: 'SAVE.CONFLICT.RESOLVED', identity });
    write({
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

  /** The machine decides whether the document is settled enough for an exclusive operation and holds saving off. */
  function requestExclusive(kind: 'restore' | 'legacy-import', identity: PersistenceSaveIdentity): boolean {
    machine.send({ type: 'EXCLUSIVE.REQUESTED', kind, identity });
    return readProjection().exclusive === kind;
  }

  function releaseExclusive(kind: 'restore' | 'legacy-import'): void {
    machine.send({ type: 'EXCLUSIVE.RELEASED', kind });
  }

  // ── Transition protection: the machine decides; this carries the observation and the answer ────────────────────

  /**
   * A transition request. The editor is observed synchronously, before any promise can settle after a composition
   * ends: a request made during composition stays refused. The machine runs the protection and decides whether the
   * transition is allowed for exactly this document, generation and selection intent. A grant is never reused.
   */
  async function protectTransition(options: { intent?: number; isCurrent?: () => boolean } = {}): Promise<TransitionProtection> {
    lastGrant = null;
    const requestId = createId();
    view?.flushResume();
    let editor: 'ready' | 'composing' | 'unavailable' = 'ready';
    let observed: string | undefined;
    if (view) {
      try {
        observed = view.readForNavigation();
      } catch {
        editor = view.isComposing() ? 'composing' : 'unavailable';
      }
    }
    const current = session;
    if (current && observed !== undefined && observed !== current.markdown) {
      editorChanged(observed, minimalTextChanges(current.markdown, observed));
    }
    machine.send({ type: 'NAVIGATION.REQUESTED', requestId, intent: options.intent, editor });
    let result: ReturnType<typeof selectPersistenceNavigationResult>;
    try {
      const settled = await waitFor(machine, snapshot => selectPersistenceNavigationResult(snapshot, requestId).state !== 'pending', {
        timeout: Number.POSITIVE_INFINITY,
      });
      result = selectPersistenceNavigationResult(settled, requestId);
    } catch {
      return { allowed: false, reason: null };
    }
    if (result.state === 'allowed') {
      lastGrant = requestId;
      return { allowed: true };
    }
    if (result.state === 'blocked' && (!options.isCurrent || options.isCurrent())) return { allowed: false, reason: result.reason };
    return { allowed: false, reason: null };
  }

  /** Acting on a grant re-observes the editor; the machine owns the one-time decision. */
  function confirmTransition(): boolean {
    const requestId = lastGrant;
    lastGrant = null;
    if (!requestId) return false;
    let editor: 'ready' | 'composing' | 'unavailable' = 'ready';
    if (view) {
      try {
        const observed = view.readForNavigation();
        editor = view.isComposing() ? 'composing' : 'ready';
        // undefined means no mounted editor, not an unreadable mounted editor.
        if (editor === 'ready' && session && observed !== undefined && observed !== session.markdown) {
          editorChanged(observed, minimalTextChanges(session.markdown, observed));
        }
      } catch {
        editor = view.isComposing() ? 'composing' : 'unavailable';
      }
    }
    const previous = selectPersistenceNavigationResult(machine.getSnapshot(), requestId);
    machine.send({ type: 'NAVIGATION.CONSUME', requestId, editor });
    return previous.state === 'allowed' && selectPersistenceNavigationResult(machine.getSnapshot(), requestId).state === 'consumed';
  }

  /** Resolves with the journal protection result of exactly this generation, read from the machine. */
  async function protectionOutcome(
    identity: PersistenceSaveIdentity,
  ): Promise<{ protected: true } | { protected: false; error: PersistenceSaveProjection['error'] }> {
    try {
      const settled = await waitFor(
        machine,
        snapshot => {
          const projection = selectPersistenceSaveProjection(snapshot);
          return (
            projection.identity?.projectId !== identity.projectId ||
            projection.identity.documentId !== identity.documentId ||
            projection.protection !== 'pending'
          );
        },
        { timeout: Number.POSITIVE_INFINITY },
      );
      const projection = selectPersistenceSaveProjection(settled);
      return projection.protection === 'protected' && projection.identity?.documentId === identity.documentId
        ? { protected: true }
        : { protected: false, error: projection.error };
    } catch {
      return { protected: false, error: null };
    }
  }

  // ── Selection and opening ───────────────────────────────────────────────────────────────────────────────────────

  /** Starts a newer selection. Whatever an older selection was doing is no longer the newest. */
  function beginSelection(): number {
    releaseOpeningWriter?.();
    const intent = ++selectionIntent;
    if (pendingSelection !== undefined) {
      pendingSelection = undefined;
      setLoading(false);
    }
    return intent;
  }

  function setLoading(value: boolean): void {
    if (loadingDocument === value) return;
    loadingDocument = value;
    notify();
  }

  /**
   * Reads the target document and its recovery record, protects the source, and applies the document in the same
   * synchronous step that confirms the transition grant. A result of an older selection, an older read, an older
   * document session or a blocked session is never applied.
   */
  async function openDocument(
    command: OpenDocumentCommand,
    options: { isProjectCurrent(): boolean; signal?: AbortSignal },
    observed?: AuthoringDocumentRead,
  ): Promise<OpenDocumentResult> {
    const currentJournal = journal;
    const { projectId, documentId } = command;
    if (disposed || isBlocked() || !currentJournal || !documentId) return { kind: 'dropped', blocked: null };
    if (!command.selection && pendingSelection !== undefined) return { kind: 'dropped', blocked: null };
    const intent = command.selection?.intent ?? selectionIntent;
    const readSequence = ++documentRead;
    const epoch = sessionEpoch;
    const source = session;
    const isCurrent = () =>
      !disposed &&
      !isBlocked() &&
      !options.signal?.aborted &&
      options.isProjectCurrent() &&
      journal === currentJournal &&
      epoch === sessionEpoch &&
      intent === selectionIntent &&
      readSequence === documentRead;
    let candidate: Writer | null = null;
    // A superseded read owns no editor or in-flight write. Return its provisional loan without waiting for I/O.
    const releaseCandidate = () => {
      const lease = candidate;
      candidate = null;
      if (!lease) return;
      lease.users -= 1;
      releaseWriterIfUnused(lease);
    };
    releaseOpeningWriter?.();
    releaseOpeningWriter = releaseCandidate;
    options.signal?.addEventListener('abort', releaseCandidate, { once: true });
    const previousWriter = writer;
    let blocked: PersistenceNavigationBlockReason | null = null;
    setLoading(true);
    emit({ type: 'document-read-started' });
    try {
      candidate = await borrowWriter(writerKey({ projectId, documentId }));
      if (!isCurrent()) return { kind: 'dropped', blocked: null };
      // A read-only tab must not hydrate another tab's pending operation into the save machine.
      const readRecovery = () =>
        candidate ? currentJournal.getPersistenceDraft(projectId, documentId, authorScope) : Promise.resolve(undefined);
      // The head and the recovery record are read together. Both can change while this selection waits for the
      // source's protection, so they are read again before they are applied.
      const toTarget = (read: AuthoringDocumentRead, draft: PersistenceDraftEntry | undefined) => {
        if (!isCurrent()) return null;
        if (!read.revision) throw new Error('この文書にRevisionがありません。');
        assertDocumentHead(read, projectId, documentId);
        return { read, revision: read.revision, draft };
      };
      const readTarget = async () => {
        const [read, draft] = await Promise.all([input.readDocument(projectId, documentId, options.signal), readRecovery()]);
        return toTarget(read, draft);
      };
      const target = observed && candidate === previousWriter ? toTarget(observed, await readRecovery()) : await readTarget();
      if (!target) return { kind: 'dropped', blocked: null };
      // Everything in `apply` runs synchronously: it is the step that applies the document.
      const apply = (ready: typeof target): true => {
        const { read, revision, draft } = ready;
        const opened = deriveOpenedSession(read, revision, draft, input.initialEvidence(revision));
        setWriter(candidate);
        sessionEpoch += 1;
        selection = { projectId, documentId };
        if (opened.pending) pendingSaves.set(pendingSaveKey({ projectId, documentId }), opened.pending);
        else pendingSaves.delete(pendingSaveKey({ projectId, documentId }));
        machine.send({ type: 'RECOVERY.READY', identity: { projectId, documentId }, ...opened.ready });
        write(opened.active);
        emit({
          type: 'document-opened',
          projectId,
          documentId,
          revision,
          intent: command.selection?.intent,
          replaceRoute: !command.selection || command.selection.replaceRoute,
          sameDocument: sameDocument(source, projectId, documentId),
          recovery: opened.recovery,
        });
        return true;
      };
      const applied = await readyTargetForApply({
        target,
        protect: command.selection
          ? async () => {
              const protection = await protectTransition({ intent, isCurrent });
              if (!protection.allowed) blocked = protection.reason;
              return protection.allowed;
            }
          : undefined,
        confirm: () => {
          if (command.selection) return confirmTransition();
          if (!source || source.document.id !== documentId) return true;
          const current = session;
          return Boolean(
            current &&
              (observed ? readProjection().settled : !readProjection().dirty) &&
              current.generation === source.generation &&
              current.revision.id === source.revision.id,
          );
        },
        readDraft: readRecovery,
        readTarget,
        isCurrent,
        apply,
      });
      return applied ? { kind: 'opened' } : { kind: 'dropped', blocked };
    } catch (error) {
      if (error instanceof EditedDuringProtectionError) return { kind: 'dropped', blocked: 'edited-during-protection' };
      return isCurrent() ? { kind: 'failed', error } : { kind: 'dropped', blocked };
    } finally {
      options.signal?.removeEventListener('abort', releaseCandidate);
      if (releaseOpeningWriter === releaseCandidate) releaseOpeningWriter = undefined;
      releaseCandidate();
      if (readSequence === documentRead) setLoading(false);
    }
  }

  /**
   * The machine classifies the observed head without waiting for the journal. Only applying a changed head to a
   * settled session needs recovery reconciliation, using the document already read.
   */
  async function revalidateOpenDocument(signal: AbortSignal, isProjectCurrent = () => true): Promise<RevalidateDocumentResult> {
    const captured = session;
    const currentJournal = journal;
    if (disposed || isBlocked() || pendingSelection !== undefined || !captured) return { kind: 'dropped' };
    const guard = capture();
    const intent = selectionIntent;
    const readSequence = documentRead;
    const isCurrent = () =>
      !signal.aborted &&
      isProjectCurrent() &&
      guard.isCurrent() &&
      journal === currentJournal &&
      intent === selectionIntent &&
      session?.revision.id === captured.revision.id;
    const identity = { projectId: captured.document.projectId, documentId: captured.document.id };
    try {
      const read = await input.readDocument(identity.projectId, identity.documentId, signal);
      if (isBlocked() || !isCurrent() || readSequence !== documentRead || !read.revision) return { kind: 'dropped' };
      assertDocumentHead(read, identity.projectId, identity.documentId);
      const latest = session;
      if (!latest || latest.document.id !== identity.documentId) return { kind: 'dropped' };
      if (latest.revision.id === read.revision.id) {
        if (latest.document.version !== read.document.version) refreshDocument(read.document);
        return { kind: 'unchanged' };
      }
      machine.send({ type: 'REMOTE.HEAD.OBSERVED', identity, revisionId: read.revision.id });
      const answer = readProjection();
      if (answer.conflictRevisionId === read.revision.id) {
        holdRemoteHead(read.revision, read.document);
        return { kind: 'conflict' };
      }
      if (!answer.settled) return { kind: 'unsettled' };
      const result = await openDocument(identity, { isProjectCurrent: isCurrent, signal }, read);
      return result.kind === 'dropped' ? { kind: 'dropped' } : result;
    } catch (error) {
      return isCurrent() && readSequence === documentRead ? { kind: 'failed', error } : { kind: 'dropped' };
    }
  }

  function syncDocument(
    target: PersistenceSaveIdentity,
    options: { isProjectCurrent(): boolean; signal: AbortSignal },
  ): Promise<RevalidateDocumentResult | OpenDocumentResult> {
    return sameDocument(session, target.projectId, target.documentId)
      ? revalidateOpenDocument(options.signal, options.isProjectCurrent)
      : openDocument(target, options);
  }

  /** An explicit selection. The newest one owns the protection of the source and the read of the target. */
  async function selectDocument(
    command: SelectDocumentCommand,
  ): Promise<{ opened: boolean; current: boolean; error?: unknown; blocked: PersistenceNavigationBlockReason | null }> {
    const { intent } = command;
    const isCurrent = () => intent === selectionIntent && command.isProjectCurrent() && !isBlocked() && !disposed;
    if (!isCurrent()) return { opened: false, current: false, blocked: null };
    if (command.alreadyOpen && !command.force) return { opened: true, current: true, blocked: null };
    const guard = capture();
    pendingSelection = intent;
    try {
      const protection = await protectTransition({ intent, isCurrent });
      if (!guard.isCurrent()) return { opened: false, current: false, blocked: null };
      if (!protection.allowed || !isCurrent())
        return { opened: false, current: isCurrent(), blocked: protection.allowed ? null : protection.reason };
      command.onProtected?.(intent);
      if (command.alreadyOpen) return { opened: true, current: isCurrent(), blocked: null };
      const result = await openDocument(
        {
          projectId: command.projectId,
          documentId: command.documentId,
          selection: { intent, replaceRoute: command.replaceRoute === true },
        },
        { isProjectCurrent: command.isProjectCurrent },
      );
      return {
        opened: result.kind === 'opened',
        current: isCurrent(),
        blocked: result.kind === 'dropped' ? result.blocked : null,
        ...(result.kind === 'failed' ? { error: result.error } : {}),
      };
    } finally {
      if (pendingSelection === intent) pendingSelection = undefined;
      command.onSettled?.(intent);
    }
  }

  // ── Commands that end or replace the open text. The coordinator decides; the view shows the typed result. ──────

  /** Leaves the open document for another project or for none: protected, then closed, and the selection confirmed. */
  async function transitionTo(command: {
    intent: number;
    selection: AuthoringSelection | null;
    isCurrent?(): boolean;
  }): Promise<{ transitioned: boolean; blocked: PersistenceNavigationBlockReason | null }> {
    const guard = capture();
    const isCurrent = () => command.intent === selectionIntent && (command.isCurrent?.() ?? true);
    const protection = await protectTransition({ intent: command.intent, isCurrent });
    if (!protection.allowed) return { transitioned: false, blocked: protection.reason };
    // Protecting the text is allowed while the session is blocked; leaving the document is not. The grant is asked
    // for again in the same synchronous step that ends the session, so nothing can run between the two.
    if (!isCurrent() || !guard.isCurrent() || !confirmTransition()) return { transitioned: false, blocked: null };
    closeDocument();
    selection = command.selection;
    return { transitioned: true, blocked: null };
  }

  function sameIdentities(left: ActiveDocument<TEvidence> | null, right: ActiveDocument<TEvidence>): boolean {
    return Boolean(
      left &&
        left.document.id === right.document.id &&
        left.document.projectId === right.document.projectId &&
        left.generation === right.generation &&
        left.revision.id === right.revision.id &&
        left.remoteHead?.id === right.remoteHead?.id &&
        left.markdown === right.markdown,
    );
  }

  /** What a restore ended as. Only `restored` replaced the open text. */
  type RestoreResult =
    | { kind: 'restored' }
    /** The head moved or the session changed; the view reads the document again. `newerHead`: the restore itself is saved. */
    | { kind: 'reload'; newerHead: boolean }
    | { kind: 'conflict' }
    | { kind: 'refused'; blocked: PersistenceNavigationBlockReason | null }
    | { kind: 'dropped' }
    | { kind: 'failed'; phase: 'restore' | 'conflict-readback'; error: unknown };

  /**
   * Restores a Revision as a new head. The machine holds saving off for the whole operation; a result that is unknown
   * is sent again under the same operation ID; a restore that arrives after the text or the session moved on is never
   * written over what the author typed.
   */
  async function restoreRevision(source: DocumentRevision): Promise<RestoreResult> {
    const captured = session;
    if (!captured || isBlocked()) return { kind: 'refused', blocked: null };
    if (source.projectId !== captured.document.projectId || source.documentId !== captured.document.id)
      return { kind: 'refused', blocked: null };
    const guard = capture();
    const protection = await protectTransition();
    if (!protection.allowed) return { kind: 'refused', blocked: protection.reason };
    if (session !== captured || !guard.isCurrent()) return { kind: 'refused', blocked: null };
    const { projectId } = captured.document;
    const documentId = captured.document.id;
    const identity = { projectId, documentId };
    if (!requestExclusive('restore', identity)) return { kind: 'refused', blocked: null };
    const stillSelected = () => guard.isCurrent() && sameDocument(session, projectId, documentId);
    const unchanged = () =>
      stillSelected() &&
      session?.generation === captured.generation &&
      session?.revision.id === captured.revision.id &&
      session?.markdown === captured.markdown;
    const supersededBy = (head: DocumentRevision): RestoreResult =>
      stillSelected() && observeConflict(identity, head) ? { kind: 'conflict' } : { kind: 'reload', newerHead: false };
    try {
      const operation = { baseRevisionId: captured.revision.id, sourceRevisionId: source.id, idempotencyKey: createId() };
      const send = () => input.restoreRevision(projectId, documentId, operation);
      const restored = await send().catch((error: unknown) => {
        if (input.classifyFailure(error) !== 'unknown' || !unchanged() || isBlocked()) throw error;
        return send();
      });
      if (
        restored.document.projectId !== projectId ||
        restored.document.id !== documentId ||
        restored.revision.projectId !== projectId ||
        restored.revision.documentId !== documentId ||
        restored.revision.parentRevisionId !== operation.baseRevisionId ||
        restored.revision.sha256 !== source.sha256 ||
        restored.document.headRevisionId !== restored.revision.id
      )
        throw new Error('復元結果の識別子が一致しません。');
      if (restored.replayed && unchanged()) {
        const live = await input.readDocument(projectId, documentId);
        assertDocumentHead(live, projectId, documentId);
        if (live.revision?.id !== restored.revision.id) return { kind: 'reload', newerHead: stillSelected() };
      }
      if (!unchanged()) return supersededBy(restored.revision);
      const evidence = await input.readEvidence(restored.revision);
      if (!unchanged()) return supersededBy(restored.revision);
      return applyRevision({ document: restored.document, revision: restored.revision, evidence, resolveConflict: false })
        ? { kind: 'restored' }
        : { kind: 'dropped' };
    } catch (error) {
      if (!stillSelected()) return { kind: 'reload', newerHead: false };
      if (input.classifyFailure(error) === 'conflict') {
        try {
          const latest = await input.readDocument(projectId, documentId);
          if (!stillSelected()) return { kind: 'dropped' };
          if (!latest.revision) throw new Error('競合した最新Revisionを確認できませんでした。');
          assertDocumentHead(latest, projectId, documentId);
          observeConflict(identity, latest.revision);
          return { kind: 'conflict' };
        } catch (cause) {
          return stillSelected() ? { kind: 'failed', phase: 'conflict-readback', error: cause } : { kind: 'dropped' };
        }
      }
      return { kind: 'failed', phase: 'restore', error };
    } finally {
      releaseExclusive('restore');
    }
  }

  type AdoptDatabaseResult =
    | { kind: 'adopted' }
    | { kind: 'refused' }
    | { kind: 'dropped' }
    /** A newer recovery record from another tab exists, so nothing was discarded. */
    | { kind: 'other-tab' }
    | { kind: 'failed'; error: unknown };

  /**
   * The author chose PostgreSQL's head over the recovered draft. The draft is removed only by compare-and-delete of
   * exactly the record this session holds, and the head replaces the text only while nothing changed meanwhile.
   */
  async function adoptDatabaseRevision(): Promise<AdoptDatabaseResult> {
    const current = session;
    const remote = current?.remoteHead;
    const currentJournal = journal;
    if (!current || !remote || !currentJournal || isBlocked()) return { kind: 'refused' };
    // Only a conflict the machine holds can be resolved by adopting the database revision.
    if (readProjection().conflictRevisionId !== remote.id) return { kind: 'refused' };
    const guard = capture();
    const { projectId } = current.document;
    const documentId = current.document.id;
    const stillCurrent = () => guard.isCurrent() && sameIdentities(session, current);
    try {
      const read = await input.readDocument(projectId, documentId);
      if (!stillCurrent()) return { kind: 'dropped' };
      if (!read.revision) throw new Error('最新Revisionを読み込めませんでした。');
      assertDocumentHead(read, projectId, documentId);
      const evidence = await input.readEvidence(read.revision);
      if (!stillCurrent()) return { kind: 'dropped' };
      const existing = await currentJournal.getPersistenceDraft(projectId, documentId, authorScope);
      if (!stillCurrent()) return { kind: 'dropped' };
      const removed = existing
        ? existing.generation === current.generation &&
          existing.markdown === current.markdown &&
          existing.baseRevisionId === current.baseRevisionId &&
          (await currentJournal.removePersistenceDraft(projectId, documentId, authorScope, current.generation, current))
        : !readProjection().dirty;
      if (!stillCurrent()) return { kind: 'dropped' };
      if (!removed) return { kind: 'other-tab' };
      return applyRevision({ document: read.document, revision: read.revision, evidence, resolveConflict: true })
        ? { kind: 'adopted' }
        : { kind: 'dropped' };
    } catch (error) {
      return stillCurrent() ? { kind: 'failed', error } : { kind: 'dropped' };
    }
  }

  // The state an old Draft import was previewed against. Anything that changed since makes the import refuse.
  let legacyImportTarget: {
    guard: SessionGuard;
    projectId: string;
    documentId: string;
    revisionId: string;
    generation: number;
    markdown: string;
  } | null = null;

  type PrepareLegacyImportResult =
    | { ok: true }
    | { ok: false; reason: 'journal-unavailable' | 'no-document' | 'unsettled' | 'editor-not-synced' }
    /** The machine refused the protection; `blocked` says why (a composition, a journal failure, a newer request). */
    | { ok: false; reason: 'not-protected'; blocked: PersistenceNavigationBlockReason | null };

  /** Protects the open text and records exactly what the import is allowed to replace. */
  async function prepareLegacyImport(projectId: string): Promise<PrepareLegacyImportResult> {
    legacyImportTarget = null;
    const guard = capture();
    if (!journal) return { ok: false, reason: 'journal-unavailable' };
    if (!canWriteDocument()) return { ok: false, reason: 'not-protected', blocked: 'other-tab' };
    const protection = await protectTransition();
    if (!guard.isCurrent()) return { ok: false, reason: 'not-protected', blocked: 'superseded' };
    if (!protection.allowed) return { ok: false, reason: 'not-protected', blocked: protection.reason };
    const current = session;
    if (!current || !projectId || current.document.projectId !== projectId) return { ok: false, reason: 'no-document' };
    if (!readProjection().settled) return { ok: false, reason: 'unsettled' };
    const editorMarkdown = view?.readForNavigation();
    if (editorMarkdown !== undefined && editorMarkdown !== current.markdown) return { ok: false, reason: 'editor-not-synced' };
    legacyImportTarget = {
      guard,
      projectId,
      documentId: current.document.id,
      revisionId: current.revision.id,
      generation: current.generation,
      markdown: current.markdown,
    };
    return { ok: true };
  }

  type LegacyImportResult =
    | { kind: 'same' }
    | { kind: 'imported'; dirty: boolean }
    | { kind: 'changed-after-preview' }
    | { kind: 'edited-during-import' }
    | { kind: 'protection-failed'; error: PersistenceSaveProjection['error'] };

  /**
   * Replaces the open text with the old Draft's, once. The machine decides whether the document is settled enough and
   * holds saving off meanwhile; if the imported text cannot be protected, the previous text is put back.
   */
  async function importLegacyDraft(markdown: string, expected: { projectId: string; documentId: string }): Promise<LegacyImportResult> {
    const target = legacyImportTarget;
    legacyImportTarget = null;
    const current = session;
    if (
      !target?.guard.isCurrent() ||
      target.projectId !== expected.projectId ||
      target.documentId !== expected.documentId ||
      !current ||
      current.document.projectId !== target.projectId ||
      current.document.id !== target.documentId ||
      current.revision.id !== target.revisionId ||
      current.generation !== target.generation ||
      current.markdown !== target.markdown
    )
      return { kind: 'changed-after-preview' };
    const editorMarkdown = view?.readForNavigation();
    if (editorMarkdown !== undefined && editorMarkdown !== target.markdown) return { kind: 'edited-during-import' };
    if (markdown === current.markdown) return { kind: 'same' };
    const identity = { projectId: current.document.projectId, documentId: current.document.id };
    if (!requestExclusive('legacy-import', identity)) return { kind: 'changed-after-preview' };
    try {
      await view?.settle();
      if (!target.guard.isCurrent()) return { kind: 'changed-after-preview' };
      const latest = session;
      const editorText = view?.readForNavigation();
      if (
        !latest ||
        latest.document.projectId !== target.projectId ||
        latest.document.id !== target.documentId ||
        latest.revision.id !== target.revisionId ||
        latest.generation !== target.generation ||
        latest.markdown !== target.markdown ||
        (editorText !== undefined && editorText !== target.markdown)
      )
        return { kind: 'edited-during-import' };
      const dirty = markdown !== latest.baseMarkdown;
      const generation = replaceText(markdown, { dirty, protection: dirty ? 'pending' : 'protected' });
      if (generation === null) return { kind: 'edited-during-import' };
      const protection = dirty ? await protectionOutcome(identity) : { protected: true as const };
      if (!protection.protected) {
        // The imported text could not be protected. Put the previous text back; the source Draft is kept.
        revertText(target.markdown, generation);
        return { kind: 'protection-failed', error: protection.error };
      }
      return { kind: 'imported', dirty };
    } finally {
      releaseExclusive('legacy-import');
    }
  }

  // ── Author scope and session lifetime ───────────────────────────────────────────────────────────────────────────

  /** Authentication was lost, or came back for the same author. The journal's recovery data is kept either way. */
  function setSessionBlocked(blocked: boolean): void {
    // A result that was asked for before the loss is never applied after the author resumes: losing the session
    // ends every session guard captured so far, for good. Started save operations are not guards; their receipts and
    // journal acknowledgements are reconciled by operation ID.
    if (blocked && !isBlocked()) {
      releaseOpeningWriter?.();
      sessionEpoch += 1;
    }
    machine.send({ type: blocked ? 'SESSION.BLOCKED' : 'SESSION.RESUMED' });
  }

  /**
   * The author scope ends. In-flight results are no longer applied and nothing new is sent. Operations already
   * bound in the journal stay there, and an abort never undoes a commit: they are reconciled by their own
   * operation ID when the same author opens the document again.
   */
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    releaseOpeningWriter?.();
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
    /** The machine's actor, for selectors. Events are sent through the commands, not through this handle. */
    actor: machine,

    // Projection (what React subscribes to)
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onEvent(listener: (event: AuthoringEvent) => void): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    /** The open document as React is shown it. A typed text reaches it at a bounded rate. */
    getSessionProjection: (): ActiveDocument<TEvidence> | null => projected,
    getLoadingDocument: (): boolean => loadingDocument,
    readProjection,
    canWriteDocument,
    getSnapshot: (): PersistenceSaveSnapshot => machine.getSnapshot(),

    // Synchronous reads
    /** The open document right now, including text typed since the last projection. */
    readSession: (): ActiveDocument<TEvidence> | null => session,
    selection: (): AuthoringSelection | null => selection,
    confirmSelection(next: AuthoringSelection | null): void {
      selection = next;
    },
    isSessionBlocked: isBlocked,
    isSelectionCurrent: (intent: number): boolean => intent === selectionIntent,
    currentSelectionIntent: (): number => selectionIntent,
    hasPendingSelection: (): boolean => pendingSelection !== undefined,
    capture,
    hasUnsettledText,

    // Port binding
    /** The recovery journal the coordinator reads and writes through, once opened. */
    journal: (): TJournal | null => journal,
    bindJournal(next: TJournal | null): void {
      journal = next;
    },
    bindView(next: AuthoringView | null): void {
      view = next;
    },

    // Commands on the session
    editorChanged,
    closeDocument,
    refreshDocument,
    holdRemoteHead,
    observeConflict,
    attachEvidence,
    replaceEvidence,
    replaceText,
    revertText,
    applyRevision,
    adoptRecoveredDraft,

    // Commands on the save machine
    saveManually: (identity: PersistenceSaveIdentity) => machine.send({ type: 'SAVE.MANUAL', identity }),
    retrySave: (identity: PersistenceSaveIdentity) => machine.send({ type: 'SAVE.RETRY', identity }),
    retryProtection: (identity: PersistenceSaveIdentity) => {
      if (canWriteDocument()) machine.send({ type: 'PROTECTION.RETRY', identity });
    },
    observeRemoteHead(identity: PersistenceSaveIdentity, revisionId: string) {
      machine.send({ type: 'REMOTE.HEAD.OBSERVED', identity, revisionId });
    },

    // Transition, selection and opening
    protectTransition,
    confirmTransition,
    protectionOutcome,
    beginSelection,
    openDocument: (command: OpenDocumentCommand, options: { isProjectCurrent(): boolean }) => openDocument(command, options),
    revalidateOpenDocument,
    syncDocument,
    selectDocument,
    retryDocumentWriter: () => {
      const opened = session;
      if (!opened || canWriteDocument()) return;
      void openDocument(
        { projectId: opened.document.projectId, documentId: opened.document.id },
        { isProjectCurrent: () => session === opened },
      );
    },
    transitionTo,
    restoreRevision: (revision: DocumentRevision): Promise<RestoreResult> => {
      const opened = session?.document;
      return opened
        ? withWriter({ projectId: opened.projectId, documentId: opened.id }, () => restoreRevision(revision), {
            kind: 'refused',
            blocked: null,
          })
        : Promise.resolve({ kind: 'refused', blocked: null });
    },
    adoptDatabaseRevision: (): Promise<AdoptDatabaseResult> => {
      const opened = session?.document;
      return opened
        ? withWriter({ projectId: opened.projectId, documentId: opened.id }, adoptDatabaseRevision, { kind: 'refused' })
        : Promise.resolve({ kind: 'refused' });
    },
    prepareLegacyImport,
    importLegacyDraft,

    // Author scope and lifetime
    setSessionBlocked,
    dispose,
  };
}

export type AuthoringCoordinator<TEvidence, TJournal extends AuthoringJournal = AuthoringJournal> = ReturnType<
  typeof createAuthoringCoordinator<TEvidence, TJournal>
>;
