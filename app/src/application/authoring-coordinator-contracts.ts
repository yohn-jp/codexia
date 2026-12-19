import type { DocumentRevision, Document as PersistenceDocument } from '@codexia/persistence-contracts';
import type { ActorRefFrom, createActor } from 'xstate';
import type { PersistenceDraftEntry } from '../storage/journal';
import type { PendingSave } from './draft-changes';
import type {
  createPersistenceSaveMachine,
  PersistenceNavigationBlockReason,
  PersistenceSaveIdentity,
  PersistenceSaveMachineOptions,
  PersistenceSaveMachineServices,
} from './persistence-save-machine';
import type { ActiveDocument } from './persistence-save-state';

export type AuthoringSaveActor = ActorRefFrom<ReturnType<typeof createPersistenceSaveMachine>>;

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

export type MachineClock = NonNullable<NonNullable<Parameters<typeof createActor>[1]>['clock']>;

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
