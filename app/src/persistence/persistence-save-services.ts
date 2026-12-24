import { ApiError, isVersionConflict } from '../api-error';
import { minimalTextChanges, type PendingSave } from '../application/draft-changes';
import {
  isStorageQuotaFailure,
  type PersistenceNavigationProtectionResult,
  type PersistenceSaveFailure,
  type PersistenceSaveIdentity,
  type PersistenceSaveMachineServices,
  type PersistenceSaveOperation,
  type PersistenceSaveServiceResult,
  type PersistenceSaveWriteControl,
} from '../application/persistence-save-machine';
import {
  PersistenceSaveConflictJournalError,
  type PersistenceSaveJournal,
  type PersistenceSaveProtocolInput,
  PersistenceSaveRejectedError,
  runPersistenceSaveProtocol,
} from '../application/persistence-save-protocol';
import { type ActiveDocument, resolvePersistenceSaveSuccess, withRemoteHead } from '../application/persistence-save-state';
import { ensurePersistentStorageRequested, type PersistenceDraftEntry } from '../storage/journal';

/** The recovery journal the save services write through. `BrowserJournal` satisfies it. */
export interface PersistenceDraftJournal extends PersistenceSaveJournal {
  putPersistenceDraft(entry: Omit<PersistenceDraftEntry, 'version' | 'key' | 'updatedAt' | 'pendingSave'>): Promise<boolean>;
  removePersistenceDraft(
    projectId: string,
    documentId: string,
    authorScope: string,
    expectedGeneration?: number,
    expectedContent?: Pick<PersistenceDraftEntry, 'baseRevisionId' | 'baseMarkdown' | 'markdown'>,
  ): Promise<boolean>;
}

/**
 * The ports of the save services. They are bound once, when the actor is created,
 * and are never replaced: `journal`, `scratch` and the session accessors read the
 * live value on each call instead of being re-assigned during render.
 */
export interface PersistenceSaveServicePorts<TEvidence> {
  authorScope: string;
  journal(): PersistenceDraftJournal | null;
  /** The synchronous editor session. It is the authority for the text being typed. */
  session: {
    read(): ActiveDocument<TEvidence> | null;
    publish(next: ActiveDocument<TEvidence>): void;
    /** The open document was reopened while its operation was in flight; read it again. */
    requestRevalidation(): void;
    /** The server's own wording for a failed save, kept for display only. It never decides anything. */
    reportSaveFailure(identity: PersistenceSaveIdentity, message: string): void;
  };
  /** Save operations whose receipt is not yet reconciled, by document. Shared with the editor session. */
  pendingSaves: Map<string, PendingSave>;
  save: PersistenceSaveProtocolInput['save'];
  readDocument: PersistenceSaveProtocolInput['readHead'];
  /** The editor right now: an unfinished IME composition makes it unsafe to leave. */
  editorCondition(): 'ready' | 'composing';
  /** Flushes the scratch pad and resume position before a transition. */
  protectScratch(): Promise<void>;
  createId(): string;
}

class WriteBlockedError extends Error {
  constructor() {
    super('The session is blocked; the operation stays bound in the journal and is not sent.');
    this.name = 'WriteBlockedError';
  }
}

export function documentKey(identity: { projectId: string; documentId: string }): string {
  return JSON.stringify([identity.projectId, identity.documentId]);
}

function sameDocument(value: ActiveDocument<unknown> | null, identity: PersistenceSaveIdentity): value is ActiveDocument<unknown> {
  return Boolean(value && value.document.projectId === identity.projectId && value.document.id === identity.documentId);
}

/**
 * Builds the services of the save machine. This is the adapter layer: it moves
 * bytes between the editor session, the IndexedDB journal and PostgreSQL through
 * the existing save protocol. It decides nothing about whether a save, a retry
 * or a transition is allowed; the machine does, and these services report what
 * happened.
 */
export function createPersistenceSaveServices<TEvidence>(ports: PersistenceSaveServicePorts<TEvidence>): PersistenceSaveMachineServices {
  const { authorScope, session, pendingSaves } = ports;
  // Tracks only recovery records this editor instance successfully wrote. A clean
  // undo may remove that exact stale record, while IndexedDB's compare-and-delete
  // keeps a newer tab generation safe.
  const ownedDrafts = new Map<string, { generation: number; baseRevisionId: string; baseMarkdown: string; markdown: string }>();
  const draftChains = new Map<string, Promise<boolean>>();
  const clientId = ports.createId();

  async function persistDraft(
    value: ActiveDocument<TEvidence>,
    state: { dirty: boolean; explicitSaveRequired: boolean },
  ): Promise<boolean> {
    const journal = ports.journal();
    if (!journal) throw new Error('IndexedDB回復Journalを利用できません。');
    const key = documentKey({ projectId: value.document.projectId, documentId: value.document.id });
    const ownership = {
      generation: value.generation,
      baseRevisionId: value.baseRevisionId,
      baseMarkdown: value.baseMarkdown,
      markdown: value.markdown,
    };
    const preceding = draftChains.get(key) ?? Promise.resolve(true);
    const operation = preceding
      .catch(() => true)
      .then(async previousStored => {
        // A queued generation cannot claim ownership after a different tab won the preceding write.
        if (!previousStored) return false;
        if (state.dirty && value.generation > 0) {
          const stored = await journal.putPersistenceDraft({
            projectId: value.document.projectId,
            documentId: value.document.id,
            authorScope,
            baseRevisionId: value.baseRevisionId,
            baseMarkdown: value.baseMarkdown,
            markdown: value.markdown,
            textChanges: value.textChanges,
            generation: value.generation,
            ...(state.explicitSaveRequired && { requiresExplicitSave: true as const }),
          });
          if (stored) {
            ownedDrafts.set(key, ownership);
            // Best-effort and not awaited: a denial must not delay or block the journal and server save.
            void ensurePersistentStorageRequested();
          }
          return stored;
        }

        const owned = ownedDrafts.get(key);
        const latest = session.read();
        const pending = pendingSaves.get(key);
        if (
          !owned ||
          latest?.document.id !== value.document.id ||
          latest.document.projectId !== value.document.projectId ||
          latest.generation !== value.generation ||
          latest.markdown !== value.markdown ||
          value.markdown !== value.baseMarkdown ||
          value.generation <= owned.generation ||
          (pending && pending.generation === owned.generation && pending.markdown === owned.markdown)
        )
          return true;
        // The journal compares generation and content in one transaction, so a
        // newer tab record cannot be removed by this undo cleanup.
        await journal.removePersistenceDraft(value.document.projectId, value.document.id, authorScope, owned.generation, owned);
        if (ownedDrafts.get(key) === owned) ownedDrafts.delete(key);
        return true;
      });
    draftChains.set(key, operation);
    try {
      return await operation;
    } finally {
      if (draftChains.get(key) === operation) draftChains.delete(key);
    }
  }

  const abortError = (message: string) => new DOMException(message, 'AbortError');

  async function protectDraft(
    input: { identity: PersistenceSaveIdentity; generation: number; dirty: boolean; explicitSaveRequired: boolean },
    signal: AbortSignal,
  ): Promise<'protected' | 'other-tab'> {
    const captured = session.read();
    if (!sameDocument(captured, input.identity) || captured.generation !== input.generation) {
      throw abortError('The editor generation changed before journal protection started');
    }
    const stored = await persistDraft(captured, input);
    if (signal.aborted) throw abortError('Journal protection was superseded');
    const latest = session.read();
    if (!sameDocument(latest, input.identity) || latest.generation !== input.generation) {
      throw abortError('The editor generation changed during journal protection');
    }
    if (!stored) return 'other-tab';
    if (input.dirty) return 'protected';

    // A clean text may still have a record left by another tab; keep it rather than hide it.
    const journal = ports.journal();
    if (!journal) throw new Error('IndexedDB回復Journalを利用できません。');
    const remaining = await journal.getPersistenceDraft(input.identity.projectId, input.identity.documentId, authorScope);
    if (signal.aborted) throw abortError('Journal protection was superseded');
    const afterWrite = session.read();
    if (
      !sameDocument(afterWrite, input.identity) ||
      afterWrite.generation !== input.generation ||
      afterWrite.baseRevisionId !== afterWrite.revision.id ||
      afterWrite.markdown !== afterWrite.revision.markdown ||
      pendingSaves.has(documentKey(input.identity))
    )
      return 'protected';
    return remaining ? 'other-tab' : 'protected';
  }

  async function protectNavigation(
    input: {
      requestId: string;
      identity: PersistenceSaveIdentity | null;
      generation: number;
      dirty: boolean;
      explicitSaveRequired: boolean;
    },
    signal: AbortSignal,
  ): Promise<PersistenceNavigationProtectionResult> {
    try {
      await ports.protectScratch();
    } catch {
      return { result: 'scratch-failed' };
    }
    if (!input.identity)
      return ports.editorCondition() === 'composing' ? { result: 'ime-composing' } : { result: 'protected', journalWritten: false };
    if (signal.aborted) return { result: 'edited-during-protection' };
    const captured = session.read();
    if (!sameDocument(captured, input.identity) || captured.generation !== input.generation) return { result: 'edited-during-protection' };
    let stored: boolean;
    try {
      stored = await persistDraft(captured, input);
    } catch (error) {
      return { result: isStorageQuotaFailure(error) ? 'journal-quota-exceeded' : 'journal-failed' };
    }
    if (!stored) return { result: 'other-tab' };
    const latest = session.read();
    if (!sameDocument(latest, input.identity) || latest.generation !== input.generation) return { result: 'edited-during-protection' };
    // Composition can begin while the protection waits, without any text change. Observe the editor last.
    if (ports.editorCondition() === 'composing') return { result: 'ime-composing' };
    // Only a dirty text is written. A clean text leaves nothing in the journal to claim.
    return { result: 'protected', journalWritten: input.dirty };
  }

  /** Settles a save that has nothing to write: only the recovery record of the unchanged text is removed. */
  async function discardUnchangedDraft(
    journal: PersistenceDraftJournal,
    current: ActiveDocument<TEvidence>,
    identity: PersistenceSaveIdentity,
  ): Promise<PersistenceSaveServiceResult> {
    const key = documentKey(identity);
    const unchanged = {
      baseRevisionId: current.baseRevisionId,
      baseMarkdown: current.baseMarkdown,
      markdown: current.markdown,
    };
    let remaining: PersistenceDraftEntry | undefined;
    try {
      // A refused removal alone does not prove that another tab's record is there: it may already be gone.
      if (!(await journal.removePersistenceDraft(identity.projectId, identity.documentId, authorScope, current.generation, unchanged)))
        remaining = await journal.getPersistenceDraft(identity.projectId, identity.documentId, authorScope);
    } catch (error) {
      if (error instanceof Error && error.message) session.reportSaveFailure(identity, error.message);
      return { kind: 'unknown', session: sameDocument(session.read(), identity) ? 'open' : 'elsewhere', failure: 'save-failed' };
    }
    const owned = ownedDrafts.get(key);
    if (
      !remaining &&
      owned?.generation === current.generation &&
      owned.baseRevisionId === unchanged.baseRevisionId &&
      owned.baseMarkdown === unchanged.baseMarkdown &&
      owned.markdown === unchanged.markdown
    )
      ownedDrafts.delete(key);
    const latest = session.read();
    if (!sameDocument(latest, identity)) return { kind: 'confirmed', session: 'elsewhere' };
    const typed = latest.generation !== current.generation;
    return {
      kind: 'confirmed',
      session: 'open',
      rebase: {
        generation: latest.generation,
        dirty: latest.markdown !== latest.baseMarkdown,
        protection: typed ? 'pending' : remaining ? 'other-tab' : 'protected',
      },
    };
  }

  async function saveOperation(
    operation: PersistenceSaveOperation,
    actorSignal: AbortSignal,
    control: PersistenceSaveWriteControl,
  ): Promise<PersistenceSaveServiceResult> {
    const journal = ports.journal();
    const key = documentKey(operation.identity);
    let pending = pendingSaves.get(key);
    if (!pending) {
      // A new operation: capture exactly the text of the generation the machine decided to send.
      const current = session.read();
      if (!journal || !sameDocument(current, operation.identity) || current.generation !== operation.generation) {
        return { kind: 'unknown', session: 'open', failure: 'save-failed' };
      }
      // Text typed and undone while a save was in flight is back at the confirmed Revision: sending it would only
      // append an identical Revision.
      if (
        current.markdown === current.baseMarkdown &&
        current.markdown === current.revision.markdown &&
        current.revision.id === current.baseRevisionId
      ) {
        return discardUnchangedDraft(journal, current, operation.identity);
      }
      pending = {
        projectId: current.document.projectId,
        documentId: current.document.id,
        baseRevisionId: current.baseRevisionId,
        baseMarkdown: current.baseMarkdown,
        markdown: current.markdown,
        changes:
          current.textChanges && current.textChanges.afterSaveKey === undefined
            ? current.textChanges.changes
            : minimalTextChanges(current.baseMarkdown, current.markdown),
        generation: current.generation,
        idempotencyKey: operation.operationId,
        clientId,
      };
      pendingSaves.set(key, pending);
    }
    if (!journal || pending.idempotencyKey !== operation.operationId || pending.generation !== operation.generation) {
      // The exact IndexedDB operation is not available to replay under this ID.
      return { kind: 'unknown', session: 'open', failure: 'save-failed' };
    }

    const controller = new AbortController();
    if (actorSignal.aborted) controller.abort();
    const abortFromActor = () => controller.abort();
    actorSignal.addEventListener('abort', abortFromActor, { once: true });
    // The open session receives this completion only while it is the same document still based on the Revision
    // the operation was made from. A reopened session with that base takes it (its text is preserved by the pure
    // rebase); anything else is read again from the authority and is not overwritten by an old answer.
    const inScope = (value: ActiveDocument<TEvidence> | null): value is ActiveDocument<TEvidence> =>
      Boolean(
        value &&
          value.document.projectId === pending.projectId &&
          value.document.id === pending.documentId &&
          value.baseRevisionId === pending.baseRevisionId &&
          !controller.signal.aborted,
      );
    const sessionOf = (value: ActiveDocument<TEvidence> | null): 'open' | 'elsewhere' => {
      if (inScope(value)) return 'open';
      if (value && sameDocument(value, operation.identity)) ports.session.requestRevalidation();
      return 'elsewhere';
    };
    const unknown = (failure: PersistenceSaveFailure = 'save-failed'): PersistenceSaveServiceResult => ({
      kind: 'unknown',
      session: sessionOf(session.read()),
      failure,
    });
    // The operation is bound in the journal by now. A blocked session must not start a request that was not sent.
    const guardedSave: PersistenceSaveServicePorts<TEvidence>['save'] = (identity, request, signal) => {
      if (!control.mayWrite()) throw new WriteBlockedError();
      return ports.save(identity, request, signal);
    };
    try {
      const protocol = await runPersistenceSaveProtocol({
        authorScope,
        pending,
        reconcileReplay: operation.reconcileReplay,
        journal,
        save: guardedSave,
        readHead: (projectId, documentId, signal) => ports.readDocument(projectId, documentId, signal),
        signal: controller.signal,
      });
      const { acknowledgedDocument, acknowledgedRevision, replayWasSuperseded, acknowledgement, remainingDraft } = protocol;
      if (controller.signal.aborted) return unknown();
      if (acknowledgement.acknowledged && !acknowledgement.draft) {
        const owned = ownedDrafts.get(key);
        if (
          owned?.generation === pending.generation &&
          owned.markdown === pending.markdown &&
          owned.baseRevisionId === pending.baseRevisionId &&
          owned.baseMarkdown === pending.baseMarkdown
        ) {
          ownedDrafts.delete(key);
        }
      }
      if (acknowledgement.acknowledged) pendingSaves.delete(key);
      const latest = session.read();
      if (!inScope(latest)) {
        // The receipt is confirmed and acknowledged for its own document. Nothing is applied to, or reported for,
        // the session that is open now unless it is still based on the same Revision.
        const elsewhere = sessionOf(latest);
        return acknowledgement.acknowledged
          ? { kind: 'confirmed', session: elsewhere }
          : { kind: 'unknown', session: elsewhere, failure: 'receipt-unreconciled' };
      }
      const decision = resolvePersistenceSaveSuccess({
        current: latest,
        pending,
        acknowledgedDocument,
        acknowledgedRevision,
        replayWasSuperseded,
        journalAcknowledged: acknowledgement.acknowledged,
        remainingDraft,
      });
      if (decision.kind === 'apply') {
        session.publish(decision.active);
        return {
          kind: 'confirmed',
          session: 'open',
          rebase: decision.rebase,
          ...(decision.conflictRevisionId ? { conflictRevisionId: decision.conflictRevisionId } : {}),
        };
      }
      if (decision.kind === 'unreconciled') {
        session.publish(decision.active);
        return {
          kind: 'unknown',
          session: 'open',
          failure: 'receipt-unreconciled',
          ...(decision.conflictRevisionId ? { conflictRevisionId: decision.conflictRevisionId } : {}),
        };
      }
      return acknowledgement.acknowledged ? { kind: 'confirmed', session: 'open' } : unknown('receipt-unreconciled');
    } catch (error) {
      if (error instanceof PersistenceSaveRejectedError) {
        if (pendingSaves.get(key) === pending) pendingSaves.delete(key);
        const open = sessionOf(session.read());
        if (open === 'open') session.reportSaveFailure(operation.identity, error.message);
        return { kind: 'rejected', session: open };
      }
      if (controller.signal.aborted) return unknown();
      if (error instanceof WriteBlockedError) return unknown('session-blocked');
      // The journal still binds the rejected operation, so it stays retryable under its ID until that record is cleared.
      if (error instanceof PersistenceSaveConflictJournalError) return unknown('conflict-journal-failed');
      if (error instanceof ApiError && isVersionConflict(error)) {
        pendingSaves.delete(key);
        try {
          const read = await ports.readDocument(pending.projectId, pending.documentId, controller.signal);
          const confirmed = Boolean(
            read.revision &&
              read.document.projectId === pending.projectId &&
              read.document.id === pending.documentId &&
              read.document.headRevisionId === read.revision.id &&
              read.revision.projectId === pending.projectId &&
              read.revision.documentId === pending.documentId,
          );
          const latest = session.read();
          const head = confirmed && read.revision ? read.revision : null;
          // The comparison body belongs to the session that receives the conflict, and to no other.
          if (head && inScope(latest)) session.publish(withRemoteHead(latest, head));
          return { kind: 'conflict', session: sessionOf(session.read()), revisionId: head ? head.id : null };
        } catch {
          return { kind: 'conflict', session: sessionOf(session.read()), revisionId: null };
        }
      }
      if (error instanceof Error && error.message) session.reportSaveFailure(operation.identity, error.message);
      return unknown();
    } finally {
      actorSignal.removeEventListener('abort', abortFromActor);
    }
  }

  return {
    createOperationId: () => ports.createId(),
    protectDraft,
    saveOperation,
    protectNavigation,
  };
}
