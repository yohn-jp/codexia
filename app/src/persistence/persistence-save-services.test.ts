import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createActor, SimulatedClock } from 'xstate';
import { ApiError } from '../api-error';
import type { PendingSave } from '../application/draft-changes';
import { composeDraftChanges } from '../application/draft-changes';
import {
  createPersistenceSaveMachine,
  type PersistenceSaveIdentity,
  selectPersistenceNavigationResult,
  selectPersistenceSaveProjection,
} from '../application/persistence-save-machine';
import type { ActiveDocument } from '../application/persistence-save-state';
import { readyTargetForApply, settleRecoveryTarget } from '../application/recovery-read';
import {
  getStorageProtection,
  type PersistenceDraftEntry,
  type PersistenceDraftOperation,
  resetStorageProtectionForTest,
} from '../storage/journal';
import { createPersistenceSaveServices, documentKey, type PersistenceDraftJournal } from './persistence-save-services';

/**
 * The machine and the real save services together, over an in-memory journal and a
 * scripted API. They check the manuscript-protection invariants end to end:
 * what reaches the journal and the server, in which order, and what the editor
 * session and the projection show.
 */

const AUTHOR = 'author-1';
const AUTOSAVE_MS = 900;
const docA: PersistenceSaveIdentity = { projectId: 'project-1', documentId: 'doc-a' };
const docB: PersistenceSaveIdentity = { projectId: 'project-1', documentId: 'doc-b' };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function revisionOf(identity: PersistenceSaveIdentity, id: string, markdown: string) {
  return { id, projectId: identity.projectId, documentId: identity.documentId, markdown, createdAt: '2026-01-01T00:00:00Z', sha256: id };
}
function documentOf(identity: PersistenceSaveIdentity, headRevisionId: string) {
  return { id: identity.documentId, projectId: identity.projectId, headRevisionId, title: identity.documentId, version: 1 };
}

function sameContent(
  left: Pick<PersistenceDraftEntry, 'baseRevisionId' | 'baseMarkdown' | 'markdown'>,
  right: Pick<PersistenceDraftEntry, 'baseRevisionId' | 'baseMarkdown' | 'markdown'>,
) {
  return left.baseRevisionId === right.baseRevisionId && left.baseMarkdown === right.baseMarkdown && left.markdown === right.markdown;
}

/** The IndexedDB journal, reduced to the operations the save services use. */
class FakeJournal implements PersistenceDraftJournal {
  drafts = new Map<string, PersistenceDraftEntry>();
  writes: string[] = [];
  failWrites: unknown = null;
  rejectNewer = false;
  failClear = false;
  bindGate: Deferred<void> | null = null;
  private key(projectId: string, documentId: string) {
    return documentKey({ projectId, documentId });
  }
  async getPersistenceDraft(projectId: string, documentId: string) {
    return this.drafts.get(this.key(projectId, documentId));
  }
  async putPersistenceDraft(entry: Omit<PersistenceDraftEntry, 'version' | 'key' | 'updatedAt' | 'pendingSave'>) {
    if (this.failWrites) throw this.failWrites;
    const key = this.key(entry.projectId, entry.documentId);
    const existing = this.drafts.get(key);
    if (this.rejectNewer) return false;
    if (existing && existing.generation >= entry.generation)
      return (
        existing.generation === entry.generation &&
        sameContent(existing, entry) &&
        existing.requiresExplicitSave === entry.requiresExplicitSave
      );
    this.writes.push(`put:${entry.generation}`);
    this.drafts.set(key, {
      ...entry,
      ...(existing?.pendingSave ? { pendingSave: existing.pendingSave } : {}),
      version: 1,
      key,
      updatedAt: 0,
    });
    return true;
  }
  async removePersistenceDraft(
    projectId: string,
    documentId: string,
    _scope: string,
    generation?: number,
    content?: Pick<PersistenceDraftEntry, 'baseRevisionId' | 'baseMarkdown' | 'markdown'>,
  ) {
    const key = this.key(projectId, documentId);
    const existing = this.drafts.get(key);
    if (!existing || existing.pendingSave) return false;
    if (generation !== undefined && existing.generation !== generation) return false;
    if (content && !sameContent(existing, content)) return false;
    this.writes.push(`remove:${existing.generation}`);
    this.drafts.delete(key);
    return true;
  }
  async bindPersistenceDraftSave(projectId: string, documentId: string, _scope: string, operation: PersistenceDraftOperation) {
    if (this.bindGate) await this.bindGate.promise;
    const key = this.key(projectId, documentId);
    const existing = this.drafts.get(key);
    if (!existing) return false;
    const sameBase = existing.baseRevisionId === operation.baseRevisionId && existing.baseMarkdown === operation.baseMarkdown;
    if (sameBase && existing.generation >= operation.generation && isDeepStrictEqual(existing.pendingSave, operation)) return true;
    if (existing.pendingSave || existing.generation !== operation.generation || !sameBase || existing.markdown !== operation.markdown)
      return false;
    this.writes.push(`bind:${operation.idempotencyKey}`);
    this.drafts.set(key, { ...existing, pendingSave: operation });
    return true;
  }
  async acknowledgePersistenceDraftSave(
    projectId: string,
    documentId: string,
    _scope: string,
    operation: PersistenceDraftOperation,
    revisionId: string,
    rebaseNewerDraft = true,
  ) {
    const key = this.key(projectId, documentId);
    const existing = this.drafts.get(key);
    if (!existing || !isDeepStrictEqual(existing.pendingSave, operation)) return { acknowledged: false };
    this.writes.push(`ack:${operation.idempotencyKey}`);
    const sameBase = existing.baseRevisionId === operation.baseRevisionId && existing.baseMarkdown === operation.baseMarkdown;
    if (existing.generation === operation.generation && sameBase && existing.markdown === operation.markdown) {
      this.drafts.delete(key);
      return { acknowledged: true };
    }
    const draft = { ...existing };
    delete draft.pendingSave;
    const sameLineage = rebaseNewerDraft && existing.generation > operation.generation && sameBase;
    if (sameLineage) {
      delete draft.requiresExplicitSave;
      draft.textChanges = draft.textChanges?.afterSaveKey === operation.idempotencyKey ? { changes: draft.textChanges.changes } : undefined;
    } else if (draft.textChanges?.afterSaveKey) delete draft.textChanges;
    const updated = {
      ...draft,
      ...(sameLineage ? { baseRevisionId: revisionId, baseMarkdown: operation.markdown, generation: existing.generation + 1 } : {}),
    };
    this.drafts.set(key, updated);
    return { acknowledged: true, draft: updated };
  }
  async clearPersistenceDraftSave(projectId: string, documentId: string, _scope: string, operation: PersistenceDraftOperation) {
    if (this.failClear) throw new Error('storage unavailable');
    const key = this.key(projectId, documentId);
    const existing = this.drafts.get(key);
    if (!existing || !isDeepStrictEqual(existing.pendingSave, operation)) return false;
    this.writes.push(`clear:${operation.idempotencyKey}`);
    const draft = { ...existing };
    delete draft.pendingSave;
    if (draft.textChanges?.afterSaveKey) delete draft.textChanges;
    this.drafts.set(key, draft);
    return true;
  }
}

interface ApiCall {
  operation: PersistenceDraftOperation;
  signal: AbortSignal;
  result: Deferred<'ok' | { status: number } | Error>;
}

function environment() {
  const journal = new FakeJournal();
  const apiCalls: ApiCall[] = [];
  const serverHeads = new Map<string, { id: string; markdown: string }>();
  const pendingSaves = new Map<string, PendingSave>();
  const sessionState = { active: null as ActiveDocument<unknown> | null, openSequence: 0, revalidations: 0 };
  const scratchProtections: string[] = [];
  const editor = { condition: 'ready' as 'ready' | 'composing' };
  let ids = 0;

  const services = createPersistenceSaveServices<unknown>({
    authorScope: AUTHOR,
    journal: () => journal,
    session: {
      read: () => sessionState.active,
      publish: next => {
        sessionState.active = next;
      },
      requestRevalidation: () => {
        sessionState.revalidations += 1;
      },
      reportSaveFailure: () => undefined,
    },
    pendingSaves,
    save: async (identity, request, signal) => {
      const call: ApiCall = { operation: request as unknown as PersistenceDraftOperation, signal, result: deferred() };
      apiCalls.push(call);
      const outcome = await call.result.promise;
      if (outcome instanceof Error) throw outcome;
      if (outcome !== 'ok') throw new ApiError('conflict', outcome.status, 'CONFLICT');
      const target = { projectId: identity.projectId, documentId: identity.documentId };
      const revisionId = `rev-${identity.documentId}-${++ids}`;
      serverHeads.set(documentKey(target), { id: revisionId, markdown: request.markdown });
      return {
        revisionId,
        markdown: request.markdown,
        document: documentOf(target, revisionId),
        revision: revisionOf(target, revisionId, request.markdown),
      } as never;
    },
    readDocument: async (projectId, documentId) => {
      const head = serverHeads.get(documentKey({ projectId, documentId })) ?? { id: 'rev-base', markdown: 'base' };
      const identity = { projectId, documentId };
      return { document: documentOf(identity, head.id) as never, revision: revisionOf(identity, head.id, head.markdown) as never };
    },
    editorCondition: () => editor.condition,
    protectScratch: async () => {
      scratchProtections.push('scratch');
    },
    createId: () => `id-${++ids}`,
  });

  const clock = new SimulatedClock();
  const actor = createActor(createPersistenceSaveMachine(services, { autosaveDelayMs: AUTOSAVE_MS }), { clock });
  actor.start();

  const flush = async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };
  const projection = () => selectPersistenceSaveProjection(actor.getSnapshot());

  /** Opens a clean document at its confirmed base, as `openDocument` does. */
  function open(identity: PersistenceSaveIdentity, markdown = 'base', generation = 0, extra: Record<string, unknown> = {}) {
    sessionState.openSequence += 1;
    serverHeads.set(documentKey(identity), { id: 'rev-base', markdown });
    sessionState.active = {
      document: documentOf(identity, 'rev-base') as never,
      revision: revisionOf(identity, 'rev-base', markdown) as never,
      baseRevisionId: 'rev-base',
      baseMarkdown: markdown,
      markdown,
      generation,
      remoteHead: null,
      evidence: {},
      evidenceLoadKey: 1,
      ...extra,
    };
    actor.send({ type: 'RECOVERY.READY', identity, recovery: 'clean', generation });
  }
  /** What `onEditorChange` does: advance the session and report the observation. */
  function type(text: string) {
    const current = sessionState.active as ActiveDocument<unknown>;
    const identity = { projectId: current.document.projectId, documentId: current.document.id };
    const pending = pendingSaves.get(documentKey(identity));
    const dirty = text !== current.baseMarkdown || Boolean(pending && text !== pending.markdown);
    const generation = current.generation + 1;
    sessionState.active = {
      ...current,
      markdown: text,
      generation,
      textChanges: composeDraftChanges(current, pending, text, [{ from: 0, to: current.markdown.length, insert: text }]),
    };
    actor.send({ type: 'DRAFT.CHANGED', identity, generation, dirty });
  }
  const draftOf = (identity: PersistenceSaveIdentity) => journal.drafts.get(documentKey(identity));
  /** Opens a document again from what the journal holds, as `openDocument` does, reporting its pending operation. */
  function reenter(identity: PersistenceSaveIdentity) {
    const draft = journal.drafts.get(documentKey(identity));
    assert.ok(draft?.pendingSave, 'the journal still names the started operation');
    const head = serverHeads.get(documentKey(identity)) ?? { id: 'rev-base', markdown: 'base' };
    sessionState.active = {
      document: documentOf(identity, head.id) as never,
      revision: revisionOf(identity, head.id, head.markdown) as never,
      baseRevisionId: draft.baseRevisionId,
      baseMarkdown: draft.baseMarkdown,
      markdown: draft.markdown,
      textChanges: draft.textChanges,
      generation: draft.generation,
      remoteHead: null,
      evidence: {},
      evidenceLoadKey: 1,
    };
    pendingSaves.set(documentKey(identity), { ...draft.pendingSave, projectId: identity.projectId, documentId: identity.documentId });
    actor.send({
      type: 'RECOVERY.READY',
      identity,
      recovery: 'pending-save',
      generation: draft.generation,
      draftProtected: true,
      operationId: draft.pendingSave.idempotencyKey,
      operationGeneration: draft.pendingSave.generation,
    });
  }
  return {
    reenter,
    editor,
    actor,
    clock,
    journal,
    apiCalls,
    serverHeads,
    pendingSaves,
    sessionState,
    scratchProtections,
    flush,
    projection,
    open,
    type,
    draftOf,
  };
}

test('a typed edit reaches the journal before any server write, and only a verified receipt marks it saved', async () => {
  const env = environment();
  env.open(docA);
  env.type('base plus text');
  await env.flush();
  assert.equal(env.draftOf(docA)?.markdown, 'base plus text', 'the journal holds the text first');
  assert.equal(env.apiCalls.length, 0);
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  assert.equal(env.apiCalls.length, 1);
  assert.equal(env.projection().save, 'saving');
  assert.deepEqual(
    env.journal.writes.slice(0, 2),
    ['put:1', `bind:${env.apiCalls[0]?.operation.idempotencyKey}`],
    'the draft is stored, then the operation is bound, then it is sent',
  );
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().save, 'saved');
  assert.equal(env.projection().dirty, false);
  assert.equal(env.sessionState.active?.baseRevisionId.startsWith('rev-doc-a'), true, 'the session is rebased on the confirmed Revision');
  assert.equal(env.draftOf(docA), undefined, 'the receipt is acknowledged and the draft removed');
  env.actor.stop();
});

test('typing while a save is in flight is a separate generation: the receipt does not claim it, and it is saved next under a new operation', async () => {
  const env = environment();
  env.open(docA);
  env.type('first');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const first = env.apiCalls[0]?.operation;
  env.type('first and more');
  await env.flush();
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().dirty, true, 'the additional input is not part of the confirmed save');
  assert.equal(env.projection().save, 'idle');
  assert.equal(env.sessionState.active?.markdown, 'first and more');
  assert.equal(env.apiCalls.length, 1, 'no immediate re-save');
  assert.equal(env.draftOf(docA)?.markdown, 'first and more', 'the later input stays protected in the journal');
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  assert.equal(env.apiCalls.length, 2);
  assert.notEqual(env.apiCalls[1]?.operation.idempotencyKey, first?.idempotencyKey);
  assert.equal(env.apiCalls[1]?.operation.markdown, 'first and more');
  env.apiCalls[1]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().save, 'saved');
  env.actor.stop();
});

test("a save started on A survives a switch to B; A's receipt is reconciled for A and never rebases or marks B", async () => {
  const env = environment();
  env.open(docA);
  env.type('A text');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const operation = env.apiCalls[0]?.operation;
  assert.equal(env.apiCalls[0]?.signal.aborted, false);

  // The author selects B while A's response is outstanding, and has unsent text in B.
  env.open(docB);
  env.type('B draft text');
  const sessionOfB = env.sessionState.active;
  await env.flush();
  assert.equal(env.apiCalls[0]?.signal.aborted, false, 'the started operation is not aborted by the switch');
  assert.equal(
    env.journal.drafts.get(documentKey(docA))?.pendingSave?.idempotencyKey,
    operation?.idempotencyKey,
    'A keeps its durable operation',
  );

  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.sessionState.active, sessionOfB, "A's receipt did not touch B's session");
  assert.equal(env.projection().dirty, true);
  assert.equal(env.projection().save, 'idle', "A's completion is not B's save success");
  assert.equal(env.draftOf(docA), undefined, "A's receipt and journal were still reconciled for A");
  assert.equal(env.pendingSaves.has(documentKey(docA)), false);
  assert.equal(env.draftOf(docB)?.markdown, 'B draft text');
  assert.equal(env.sessionState.revalidations, 0);
  env.actor.stop();
});

test('after a 409 the exact head is kept for comparison, the operation is cleared in the journal and nothing retries on its own', async () => {
  const env = environment();
  env.open(docA);
  env.type('mine');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  env.serverHeads.set(documentKey(docA), { id: 'rev-remote', markdown: 'theirs' });
  env.apiCalls[0]?.result.resolve({ status: 409 });
  await env.flush();
  assert.equal(env.projection().conflictRevisionId, 'rev-remote');
  assert.equal(env.sessionState.active?.remoteHead?.id, 'rev-remote');
  assert.equal(env.sessionState.active?.markdown, 'mine', "the author's text is never overwritten");
  assert.equal(env.draftOf(docA)?.markdown, 'mine');
  assert.equal(env.draftOf(docA)?.pendingSave, undefined, 'a settled 409 clears the bound operation');
  env.clock.increment(AUTOSAVE_MS * 5);
  await env.flush();
  assert.equal(env.apiCalls.length, 1);
  env.actor.stop();
});

test('a rejected save keeps a correction typed in flight and sends it under a new operation', async () => {
  const env = environment();
  env.open(docA);
  env.type('too large');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const first = env.apiCalls[0]?.operation;
  assert.ok(first);
  env.type('corrected');
  await env.flush();
  env.apiCalls[0]?.result.resolve(new ApiError('Request body is too large', 413, 'BODY_TOO_LARGE'));
  await env.flush();
  assert.equal(env.draftOf(docA)?.markdown, 'corrected');
  assert.equal(env.draftOf(docA)?.pendingSave, undefined);
  assert.equal(env.serverHeads.get(documentKey(docA))?.markdown, 'base');
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const corrected = env.apiCalls[1]?.operation;
  assert.ok(corrected);
  assert.notEqual(corrected.idempotencyKey, first.idempotencyKey);
  assert.equal(corrected.markdown, 'corrected');
  env.apiCalls[1]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().save, 'saved');
  assert.equal(env.serverHeads.get(documentKey(docA))?.markdown, 'corrected');
  env.actor.stop();
});

test('a 409 whose journal clear keeps failing is re-checked under the same ID until the journal recovers', async () => {
  const env = environment();
  env.open(docA);
  env.type('mine');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const operation = env.apiCalls[0]?.operation;
  env.serverHeads.set(documentKey(docA), { id: 'rev-remote', markdown: 'theirs' });
  env.journal.failClear = true;
  env.apiCalls[0]?.result.resolve({ status: 409 });
  await env.flush();
  assert.equal(env.projection().error, 'conflict-journal-failed');
  assert.equal(env.projection().operationPending, true);
  assert.equal(env.draftOf(docA)?.markdown, 'mine');
  // A head read meanwhile must not offer a choice while the journal still binds the operation.
  env.actor.send({ type: 'REMOTE.HEAD.OBSERVED', identity: docA, revisionId: 'rev-remote' });
  assert.equal(env.projection().conflictRevisionId, undefined);

  // Still failing: the same operation is sent again and stays retryable.
  env.actor.send({ type: 'SAVE.RETRY', identity: docA });
  await env.flush();
  env.apiCalls[1]?.result.resolve({ status: 409 });
  await env.flush();
  assert.equal(env.projection().error, 'conflict-journal-failed');

  // Text typed after the failure is protected, and its automatic save re-checks the bound operation first.
  env.type('mine and more');
  await env.flush();
  env.journal.failClear = false;
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  env.apiCalls[2]?.result.resolve({ status: 409 });
  await env.flush();
  assert.deepEqual(
    env.apiCalls.map(call => call.operation.idempotencyKey),
    Array(3).fill(operation?.idempotencyKey),
  );
  assert.equal(env.projection().conflictRevisionId, 'rev-remote');
  assert.equal(env.sessionState.active?.remoteHead?.id, 'rev-remote');
  assert.equal(env.draftOf(docA)?.markdown, 'mine and more');
  assert.equal(env.draftOf(docA)?.pendingSave, undefined);
  assert.equal(env.pendingSaves.has(documentKey(docA)), false);

  env.actor.send({ type: 'SAVE.MANUAL', identity: docA });
  env.clock.increment(AUTOSAVE_MS * 5);
  await env.flush();
  assert.equal(env.apiCalls.length, 3, 'a confirmed conflict waits for the explicit choice');
  env.actor.stop();
});

test('a journal conflict left behind by a document switch stays bound in the journal and leaves the other document alone', async () => {
  const env = environment();
  env.open(docA);
  env.type('A text');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const operation = env.apiCalls[0]?.operation;
  env.open(docB);
  env.journal.failClear = true;
  env.apiCalls[0]?.result.resolve({ status: 409 });
  await env.flush();
  assert.equal(env.projection().error, null);
  assert.equal(env.projection().operationPending, false);
  assert.equal(env.draftOf(docA)?.markdown, 'A text');
  assert.equal(env.draftOf(docA)?.pendingSave?.idempotencyKey, operation?.idempotencyKey);
  env.actor.stop();
});

test('destroying the actor mid-save keeps the durable operation; a new actor recovers and re-checks it under the same ID', async () => {
  const env = environment();
  env.open(docA);
  env.type('mine');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const operation = env.apiCalls[0]?.operation;
  env.actor.stop();
  assert.equal(env.apiCalls[0]?.signal.aborted, true, 'abort cancels the request, not the commit');
  const stored = env.journal.drafts.get(documentKey(docA));
  assert.equal(stored?.pendingSave?.idempotencyKey, operation?.idempotencyKey);
  assert.equal(stored?.markdown, 'mine');

  // A reload: the journal still names the operation, so the document is recovered with it.
  const reborn = createActor(
    createPersistenceSaveMachine(
      createPersistenceSaveServices<unknown>({
        authorScope: AUTHOR,
        journal: () => env.journal,
        session: {
          read: () => env.sessionState.active,
          publish: next => {
            env.sessionState.active = next;
          },
          requestRevalidation: () => undefined,
          reportSaveFailure: () => undefined,
        },
        pendingSaves: env.pendingSaves,
        save: async (identity, request) => {
          reborn_calls.push(request.idempotencyKey);
          const target = { projectId: identity.projectId, documentId: identity.documentId };
          return {
            revisionId: 'rev-after',
            markdown: request.markdown,
            document: documentOf(target, 'rev-after'),
            revision: revisionOf(target, 'rev-after', request.markdown),
          } as never;
        },
        readDocument: async (projectId, documentId) => {
          const target = { projectId, documentId };
          return { document: documentOf(target, 'rev-after') as never, revision: revisionOf(target, 'rev-after', 'mine') as never };
        },
        editorCondition: () => 'ready',
        protectScratch: async () => undefined,
        createId: () => 'reborn-id',
      }),
      { autosaveDelayMs: AUTOSAVE_MS },
    ),
    { clock: new SimulatedClock() },
  );
  const reborn_calls: string[] = [];
  reborn.start();
  assert.ok(stored?.pendingSave);
  env.pendingSaves.set(documentKey(docA), { ...stored.pendingSave, projectId: docA.projectId, documentId: docA.documentId });
  reborn.send({
    type: 'RECOVERY.READY',
    identity: docA,
    recovery: 'pending-save',
    generation: stored.generation,
    draftProtected: true,
    operationId: stored.pendingSave.idempotencyKey,
    operationGeneration: stored.pendingSave.generation,
  });
  await env.flush();
  assert.deepEqual(reborn_calls, [operation?.idempotencyKey], 'the original operation ID is re-sent, not a new one');
  assert.equal(env.journal.drafts.get(documentKey(docA)), undefined, 'confirmed and acknowledged');
  reborn.stop();
});

test('[TEST-UI-002-004] IndexedDB quota failure keeps the text, sends nothing, and re-protects explicitly', async () => {
  const env = environment();
  env.open(docA);
  env.journal.failWrites = Object.assign(new Error('storage full'), { cause: new DOMException('quota', 'QuotaExceededError') });
  env.type('unprotected');
  await env.flush();
  assert.equal(env.projection().error, 'journal-quota-exceeded');
  assert.equal(env.sessionState.active?.markdown, 'unprotected');
  env.clock.increment(AUTOSAVE_MS * 3);
  env.actor.send({ type: 'SAVE.MANUAL', identity: docA });
  await env.flush();
  assert.equal(env.apiCalls.length, 0);

  env.journal.failWrites = null;
  env.actor.send({ type: 'PROTECTION.RETRY', identity: docA });
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  assert.equal(env.apiCalls.length, 1);
  env.actor.stop();
});

test('a newer recovery record from another tab is not overwritten and blocks the server write', async () => {
  const env = environment();
  env.open(docA);
  env.journal.rejectNewer = true;
  env.type('mine');
  await env.flush();
  assert.equal(env.projection().protection, 'other-tab');
  env.clock.increment(AUTOSAVE_MS * 3);
  await env.flush();
  assert.equal(env.apiCalls.length, 0);
  assert.equal(env.draftOf(docA), undefined, "the other tab's newer record is left alone");
  env.actor.stop();
});

test('navigation is blocked when the text changes while its protection is being written', async () => {
  const env = environment();
  env.open(docA);
  env.type('first');
  await env.flush();
  const write = deferred<void>();
  const original = env.journal.putPersistenceDraft.bind(env.journal);
  let hold = true;
  env.journal.putPersistenceDraft = async entry => {
    if (hold) await write.promise;
    return original(entry);
  };
  env.type('second');
  env.actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  await env.flush();
  assert.equal(selectPersistenceNavigationResult(env.actor.getSnapshot(), 'n1').state, 'pending');
  env.type('second and a third');
  hold = false;
  write.resolve();
  await env.flush();
  assert.deepEqual(selectPersistenceNavigationResult(env.actor.getSnapshot(), 'n1'), {
    state: 'blocked',
    reason: 'edited-during-protection',
  });
  assert.equal(env.sessionState.active?.markdown, 'second and a third', 'the current text is kept');
  env.actor.stop();
});

test('navigation is granted only after the exact generation is in the journal and the scratch pad is protected', async () => {
  const env = environment();
  env.open(docA);
  env.type('protect me');
  env.actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  await env.flush();
  assert.deepEqual(selectPersistenceNavigationResult(env.actor.getSnapshot(), 'n1'), { state: 'allowed' });
  assert.equal(env.draftOf(docA)?.markdown, 'protect me');
  assert.equal(env.draftOf(docA)?.generation, 1);
  assert.deepEqual(env.scratchProtections, ['scratch']);
  env.actor.stop();
});

test('manual save during an in-flight autosave waits for the same receipt', async () => {
  const env = environment();
  env.open(docA);
  env.type('once');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();

  assert.equal(env.apiCalls.length, 1);
  const [autosave] = env.apiCalls;
  assert.ok(autosave);
  env.actor.send({ type: 'SAVE.MANUAL', identity: docA });
  await env.flush();
  assert.equal(env.apiCalls.length, 1, 'the manual action does not send a parallel save');
  assert.equal(env.projection().save, 'saving', 'the manual action does not confirm an outstanding save');

  autosave.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().save, 'saved');
  assert.equal(env.draftOf(docA), undefined);
  assert.equal(env.apiCalls.length, 1, 'the receipt settles both without another write');
  env.actor.stop();
});

test('a conflict is resolved only by an explicit decision, and a kept draft then needs an explicit save', async () => {
  const env = environment();
  env.open(docA, 'base', 0);
  env.type('mine');
  await env.flush();
  env.actor.send({ type: 'REMOTE.HEAD.OBSERVED', identity: docA, revisionId: 'rev-remote' });
  assert.equal(env.projection().conflictRevisionId, 'rev-remote');
  env.clock.increment(AUTOSAVE_MS * 3);
  await env.flush();
  assert.equal(env.apiCalls.length, 0);

  // The author keeps the draft on top of the newest Revision (adoptRecoveredDraft).
  const current = env.sessionState.active as ActiveDocument<unknown>;
  env.actor.send({ type: 'SAVE.CONFLICT.RESOLVED', identity: docA });
  env.sessionState.active = { ...current, baseRevisionId: 'rev-remote', baseMarkdown: 'theirs', generation: current.generation + 1 };
  env.actor.send({
    type: 'SESSION.REPLACED',
    identity: docA,
    generation: current.generation + 1,
    dirty: true,
    protection: 'pending',
    explicitSaveRequired: true,
  });
  await env.flush();
  assert.equal(env.draftOf(docA)?.requiresExplicitSave, true);
  env.clock.increment(AUTOSAVE_MS * 3);
  await env.flush();
  assert.equal(env.apiCalls.length, 0, 'no automatic write of a draft the author must confirm');
  env.actor.send({ type: 'SAVE.MANUAL', identity: docA });
  await env.flush();
  assert.equal(env.apiCalls.length, 1);
  env.actor.stop();
});

/** A started on A, held at the server; the author goes to B and comes back to A while the first response is out. */
async function startedOnAThenReentered() {
  const env = environment();
  env.open(docA);
  env.type('A text');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const operationId = env.apiCalls[0]?.operation.idempotencyKey as string;
  env.open(docB);
  await env.flush();
  env.reenter(docA);
  await env.flush();
  return { env, operationId };
}

test('A to B to A: the receipt of the operation still in flight is applied once, with no second send', async () => {
  const { env } = await startedOnAThenReentered();
  assert.equal(env.apiCalls.length, 1);
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS * 5);
  await env.flush();
  assert.equal(env.apiCalls.length, 1, 'the same operation is not recovered a second time');
  assert.equal(env.projection().save, 'saved');
  assert.equal(env.projection().error, null);
  assert.equal(env.draftOf(docA), undefined, 'acknowledged once');
  assert.equal(env.pendingSaves.has(documentKey(docA)), false);
  assert.equal(env.sessionState.active?.baseRevisionId.startsWith('rev-doc-a'), true, 'the reentered session takes the confirmed Revision');
  env.actor.stop();
});

test('A to B to A with input typed after reentry: the confirmed save does not claim it, and it is saved next', async () => {
  const { env, operationId } = await startedOnAThenReentered();
  env.type('A text and more');
  await env.flush();
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().dirty, true);
  assert.equal(env.sessionState.active?.markdown, 'A text and more');
  assert.equal(env.draftOf(docA)?.markdown, 'A text and more', 'the later input stays protected');
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  assert.equal(env.apiCalls.length, 2);
  assert.notEqual(env.apiCalls[1]?.operation.idempotencyKey, operationId);
  assert.equal(env.apiCalls[1]?.operation.markdown, 'A text and more');
  env.actor.stop();
});

test('A to B to A: the old 409 gives the reentered session its own comparison head, never a headless conflict', async () => {
  const { env } = await startedOnAThenReentered();
  env.serverHeads.set(documentKey(docA), { id: 'rev-remote', markdown: 'theirs' });
  env.apiCalls[0]?.result.resolve({ status: 409 });
  await env.flush();
  assert.equal(env.projection().conflictRevisionId, 'rev-remote');
  assert.equal(env.sessionState.active?.remoteHead?.id, 'rev-remote', 'the conflict and its comparison body belong to the same session');
  assert.equal(env.sessionState.active?.markdown, 'A text');
  env.clock.increment(AUTOSAVE_MS * 5);
  await env.flush();
  assert.equal(env.apiCalls.length, 1, 'no automatic save over a standing conflict');
  env.actor.stop();
});

test('A to B to A: a lost response is re-checked under the same operation ID', async () => {
  const { env, operationId } = await startedOnAThenReentered();
  env.apiCalls[0]?.result.resolve(new Error('network'));
  await env.flush();
  assert.equal(env.projection().save, 'failed');
  assert.equal(env.draftOf(docA)?.pendingSave?.idempotencyKey, operationId);
  env.actor.send({ type: 'SAVE.RETRY', identity: docA });
  await env.flush();
  assert.equal(env.apiCalls.length, 2);
  assert.equal(env.apiCalls[1]?.operation.idempotencyKey, operationId);
  env.apiCalls[1]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().save, 'saved');
  env.actor.stop();
});

test('a clean transition never lifts the other-tab protection, and the other tab record is not overwritten', async () => {
  const env = environment();
  env.open(docA);
  env.journal.rejectNewer = true;
  env.type('mine');
  await env.flush();
  assert.equal(env.projection().protection, 'other-tab');
  // The other tab holds a newer record. This tab undoes back to the base text (a clean generation).
  const otherTab = {
    projectId: docA.projectId,
    documentId: docA.documentId,
    markdown: 'other tab text',
    generation: 5,
  } as PersistenceDraftEntry;
  env.journal.drafts.set(documentKey(docA), otherTab);
  env.type('base');
  await env.flush();
  assert.equal(env.projection().dirty, false);
  assert.equal(env.projection().protection, 'other-tab');

  env.actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  await env.flush();
  assert.equal(env.projection().protection, 'other-tab', 'leaving a clean text proves nothing about the journal');
  assert.equal(env.projection().error, 'other-tab');

  env.type('edit again');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS * 3);
  await env.flush();
  assert.equal(env.apiCalls.length, 0);
  assert.equal(env.draftOf(docA)?.markdown, 'other tab text', 'the other tab record is untouched');
  assert.equal(env.draftOf(docA)?.generation, 5);
  env.actor.stop();
});

test('composition that begins while the protection waits voids the grant', async () => {
  const env = environment();
  env.open(docA);
  env.type('text');
  await env.flush();
  const gate = deferred<void>();
  const put = env.journal.putPersistenceDraft.bind(env.journal);
  env.journal.putPersistenceDraft = async entry => {
    await gate.promise;
    return put(entry);
  };
  env.actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  await env.flush();
  env.editor.condition = 'composing';
  gate.resolve();
  await env.flush();
  assert.deepEqual(selectPersistenceNavigationResult(env.actor.getSnapshot(), 'n1'), { state: 'blocked', reason: 'ime-composing' });
  env.actor.stop();
});

test('losing authentication while the journal bind is pending sends nothing, keeps the operation, and replays it under the same ID', async () => {
  const env = environment();
  env.open(docA);
  env.type('mine');
  await env.flush();
  const gate = deferred<void>();
  env.journal.bindGate = gate;
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  env.actor.send({ type: 'SESSION.BLOCKED' });
  gate.resolve();
  env.journal.bindGate = null;
  await env.flush();
  assert.equal(env.apiCalls.length, 0, 'an operation that was not sent is not sent after the block');
  const bound = env.draftOf(docA)?.pendingSave?.idempotencyKey;
  assert.ok(bound, 'the operation stays bound in the journal');
  assert.equal(env.projection().error, 'session-blocked');

  env.actor.send({ type: 'SESSION.RESUMED' });
  await env.flush();
  assert.equal(env.apiCalls.length, 0, 'authentication returning does not send on its own; the author re-checks');
  env.actor.send({ type: 'SAVE.RETRY', identity: docA });
  await env.flush();
  assert.equal(env.apiCalls.length, 1);
  assert.equal(env.apiCalls[0]?.operation.idempotencyKey, bound);
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.projection().save, 'saved');
  env.actor.stop();
});

test('losing authentication after the request was sent keeps its result open and re-checks it under the same ID', async () => {
  const env = environment();
  env.open(docA);
  env.type('mine');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const operationId = env.apiCalls[0]?.operation.idempotencyKey;
  env.actor.send({ type: 'SESSION.BLOCKED' });
  assert.equal(env.apiCalls[0]?.signal.aborted, false);
  env.apiCalls[0]?.result.resolve(new Error('401'));
  await env.flush();
  env.actor.send({ type: 'SESSION.RESUMED' });
  env.actor.send({ type: 'SAVE.RETRY', identity: docA });
  await env.flush();
  assert.equal(env.apiCalls.length, 2);
  assert.equal(env.apiCalls[1]?.operation.idempotencyKey, operationId);
  env.actor.stop();
});

test('a navigation success keeps an unresolved save failure on display', async () => {
  const env = environment();
  env.open(docA);
  env.type('mine');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  env.apiCalls[0]?.result.resolve(new Error('network'));
  await env.flush();
  assert.equal(env.projection().error, 'save-failed');
  env.actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'n1', intent: 1 });
  await env.flush();
  assert.equal(selectPersistenceNavigationResult(env.actor.getSnapshot(), 'n1').state, 'allowed');
  assert.equal(env.projection().error, 'save-failed');
  assert.equal(env.projection().save, 'failed');
  env.actor.stop();
});

test('a recovery read taken before the receipt is not applied after it: the confirmed operation does not come back', async () => {
  const env = environment();
  env.open(docA);
  env.type('A text');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  const operationId = env.apiCalls[0]?.operation.idempotencyKey;
  env.open(docB);
  await env.flush();

  // The author selects A. Its record is read while op-A is still bound, then the selection waits for B's protection.
  const readA = (head: string) => ({ draft: structuredClone(env.draftOf(docA)), head });
  const older = readA('rev-base');
  assert.equal(older.draft?.pendingSave?.idempotencyKey, operationId);

  // During that wait the receipt arrives: acknowledged, the Draft removed, the head moved.
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  assert.equal(env.draftOf(docA), undefined);

  const settled = await settleRecoveryTarget({
    target: older,
    readDraft: async () => env.draftOf(docA),
    readTarget: async () => readA(env.serverHeads.get(documentKey(docA))?.id ?? ''),
    isCurrent: () => true,
  });
  assert.equal(settled?.draft, undefined, 'the older record is not applied');
  assert.equal(settled?.head.startsWith('rev-doc-a'), true, 'the head read again is the confirmed one');

  // So A opens clean on its new head, with nothing to recover or re-send.
  env.open(docA, 'A text');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS * 5);
  await env.flush();
  assert.equal(env.apiCalls.length, 1, 'op-A is sent once');
  assert.equal(env.projection().dirty, false);
  assert.equal(env.projection().save, 'saved');
  assert.equal(env.projection().error, null);
  assert.equal(env.draftOf(docA), undefined);
  assert.equal(env.pendingSaves.has(documentKey(docA)), false);

  // Input typed after reentry is saved normally, under a new operation.
  env.type('A text and more');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  assert.equal(env.apiCalls.length, 2);
  assert.notEqual(env.apiCalls[1]?.operation.idempotencyKey, operationId);
  env.actor.stop();
});

test('a receipt whose acknowledgement leaves newer input in the journal: the reread record is the journal content, not the older snapshot', async () => {
  const env = environment();
  env.open(docA);
  env.type('A text');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  env.type('A text and more');
  await env.flush();
  env.open(docB);
  await env.flush();
  const older = { draft: structuredClone(env.draftOf(docA)), head: 'rev-base' };
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  const journalNow = env.draftOf(docA);
  assert.equal(journalNow?.markdown, 'A text and more');
  assert.equal(journalNow?.pendingSave, undefined);
  const settled = await settleRecoveryTarget({
    target: older,
    readDraft: async () => env.draftOf(docA),
    readTarget: async () => ({ draft: structuredClone(env.draftOf(docA)), head: env.serverHeads.get(documentKey(docA))?.id ?? '' }),
    isCurrent: () => true,
  });
  assert.notEqual(settled?.draft, older.draft);
  assert.equal(settled?.draft?.pendingSave, undefined);
  assert.equal(settled?.draft?.baseRevisionId.startsWith('rev-doc-a'), true, 'rebased on the confirmed Revision');
  env.actor.stop();
});

/** The selection contract of `openDocument`, through the real machine and services: protect, reread, confirm, apply. */
function selectionThroughMachine(env: ReturnType<typeof environment>) {
  let sequence = 0;
  let lastGrant = '';
  const protect = async () => {
    const requestId = `select-${++sequence}`;
    env.actor.send({ type: 'NAVIGATION.REQUESTED', requestId, intent: sequence });
    for (
      let index = 0;
      index < 50 && selectPersistenceNavigationResult(env.actor.getSnapshot(), requestId).state === 'pending';
      index += 1
    ) {
      await env.flush();
    }
    const allowed = selectPersistenceNavigationResult(env.actor.getSnapshot(), requestId).state === 'allowed';
    if (allowed) lastGrant = requestId;
    return allowed;
  };
  const confirm = () => {
    const requestId = lastGrant;
    lastGrant = '';
    const previous = selectPersistenceNavigationResult(env.actor.getSnapshot(), requestId);
    env.actor.send({
      type: 'NAVIGATION.CONSUME',
      requestId,
      editor: env.editor.condition === 'composing' ? 'composing' : 'ready',
    });
    return previous.state === 'allowed' && selectPersistenceNavigationResult(env.actor.getSnapshot(), requestId).state === 'consumed';
  };
  return { protect, confirm, protections: () => sequence };
}

test('input typed in the source while the target is reread voids the grant: the source is protected again before the switch', async () => {
  const env = environment();
  env.open(docB);
  env.type('B draft');
  await env.flush();
  const selection = selectionThroughMachine(env);
  const gate = deferred<void>();
  let applied: { head: string } | null = null;
  const run = readyTargetForApply({
    target: { draft: undefined as undefined, head: 'rev-a' },
    protect: selection.protect,
    confirm: selection.confirm,
    readDraft: async () => {
      await gate.promise;
      return undefined;
    },
    readTarget: async () => ({ draft: undefined, head: 'rev-a' }),
    apply: ready => ready,
    isCurrent: () => true,
  }).then(result => {
    applied = result;
    return result;
  });
  await env.flush();
  assert.equal(selection.protections(), 1);
  env.type('B draft and more input');
  await env.flush();
  gate.resolve();
  await run;
  assert.ok(applied, 'applied only after the grant was obtained again');
  assert.equal(selection.protections(), 2, 'the first grant was not reused');
  assert.equal(env.draftOf(docB)?.markdown, 'B draft and more input', 'the added input is in the journal before the switch');
  env.actor.stop();
});

test('composition that begins during the reread, with no text change, voids the grant and the switch does not happen', async () => {
  const env = environment();
  env.open(docB);
  env.type('B draft');
  await env.flush();
  const selection = selectionThroughMachine(env);
  const gate = deferred<void>();
  const run = readyTargetForApply({
    target: { draft: undefined as undefined, head: 'rev-a' },
    protect: selection.protect,
    confirm: selection.confirm,
    readDraft: async () => {
      await gate.promise;
      return undefined;
    },
    readTarget: async () => ({ draft: undefined, head: 'rev-a' }),
    apply: ready => ready,
    isCurrent: () => true,
  });
  await env.flush();
  env.editor.condition = 'composing';
  gate.resolve();
  assert.equal(await run, null, 'the unfinished composition refuses the transition');
  assert.equal(env.draftOf(docB)?.markdown, 'B draft');
  env.actor.stop();
});

test('a newer selection while the target is reread leaves the older one without a grant', async () => {
  const env = environment();
  env.open(docB);
  env.type('B draft');
  await env.flush();
  const older = selectionThroughMachine(env);
  const gate = deferred<void>();
  let current = true;
  const run = readyTargetForApply({
    target: { draft: undefined as undefined, head: 'rev-a' },
    protect: older.protect,
    confirm: older.confirm,
    readDraft: async () => {
      await gate.promise;
      return undefined;
    },
    readTarget: async () => ({ draft: undefined, head: 'rev-a' }),
    apply: ready => ready,
    isCurrent: () => current,
  });
  await env.flush();
  current = false;
  env.actor.send({ type: 'NAVIGATION.REQUESTED', requestId: 'newer', intent: 99 });
  await env.flush();
  gate.resolve();
  assert.equal(await run, null);
  env.actor.stop();
});

for (const [name, persist, expected] of [
  ['granted', async () => true, 'persistent'],
  ['denied', async () => false, 'best-effort'],
  ['unsupported', null, 'unsupported'],
] as const) {
  test(`the first journal write requests persistent storage once and records ${name} without blocking the save`, async () => {
    resetStorageProtectionForTest();
    let calls = 0;
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const storage = persist
      ? {
          persist: async () => {
            calls++;
            return persist();
          },
        }
      : {};
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage } });
    try {
      const env = environment();
      env.open(docA);
      env.type('one');
      await env.flush();
      env.type('one two');
      await env.flush();
      assert.equal(env.draftOf(docA)?.markdown, 'one two', 'the draft is kept whatever the browser answers');
      assert.equal(getStorageProtection().protection, expected);
      assert.equal(calls, persist ? 1 : 0, 'one request, not one per write');
      env.actor.stop();
    } finally {
      if (previous) Object.defineProperty(globalThis, 'navigator', previous);
      else Reflect.deleteProperty(globalThis, 'navigator');
      resetStorageProtectionForTest();
    }
  });
}

test('the origin usage estimate is re-read on later journal writes while persist is requested once', async () => {
  resetStorageProtectionForTest();
  let persistCalls = 0;
  let usage = 50;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      storage: {
        persist: async () => {
          persistCalls++;
          return true;
        },
        estimate: async () => ({ usage, quota: 100 }),
      },
    },
  });
  try {
    const env = environment();
    env.open(docA);
    env.type('one');
    await env.flush();
    assert.equal(getStorageProtection().capacityLow, false);
    usage = 95;
    env.type('one two');
    await env.flush();
    assert.equal(getStorageProtection().capacityLow, true, 'a later write raises the warning');
    usage = 10;
    env.type('one two three');
    await env.flush();
    assert.equal(getStorageProtection().capacityLow, false, 'relief clears the warning');
    assert.equal(persistCalls, 1);
    env.actor.stop();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else Reflect.deleteProperty(globalThis, 'navigator');
    resetStorageProtectionForTest();
  }
});

test('queued edits cannot overtake a rejected journal write by advancing beyond the other tab generation', async () => {
  const env = environment();
  env.open(docA);
  const other = { ...docA, generation: 2, markdown: 'other tab' } as PersistenceDraftEntry;
  env.journal.drafts.set(documentKey(docA), other);
  env.type('first');
  env.type('second');
  env.type('third');
  await env.flush();
  assert.equal(env.draftOf(docA), other);
  assert.equal(env.sessionState.active?.markdown, 'third');
  assert.equal(env.projection().protection, 'other-tab');
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  assert.equal(env.apiCalls.length, 0);
  env.actor.stop();
});

test('text returned to the sent text while the save is in flight does not create a second identical Revision', async () => {
  const env = environment();
  env.open(docA);
  env.type('first');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  env.type('first!');
  await env.flush();
  env.type('first');
  await env.flush();
  env.apiCalls[0]?.result.resolve('ok');
  await env.flush();
  env.clock.increment(AUTOSAVE_MS);
  await env.flush();
  assert.deepEqual(
    env.apiCalls.map(call => call.operation.markdown),
    ['first'],
  );
  assert.equal(env.projection().save, 'saved');
  assert.equal(env.projection().dirty, false);
  assert.equal(env.draftOf(docA), undefined);
  env.actor.stop();
});

for (const otherTab of [false, true]) {
  const name = otherTab ? 'keeps the other tab record' : 'is settled when the record is already gone';
  test(`a refused removal of the unchanged draft ${name}`, async () => {
    const env = environment();
    env.open(docA);
    env.type('first');
    await env.flush();
    env.clock.increment(AUTOSAVE_MS);
    await env.flush();
    env.type('first!');
    await env.flush();
    env.type('first');
    await env.flush();
    env.apiCalls[0]?.result.resolve('ok');
    await env.flush();
    const draft = env.draftOf(docA) as PersistenceDraftEntry;
    const newer = { ...draft, markdown: 'other tab', generation: draft.generation + 1 };
    if (otherTab) env.journal.drafts.set(documentKey(docA), newer);
    else env.journal.drafts.delete(documentKey(docA));
    env.clock.increment(AUTOSAVE_MS);
    await env.flush();
    assert.equal(env.apiCalls.length, 1);
    assert.equal(env.projection().protection, otherTab ? 'other-tab' : 'protected');
    assert.deepEqual(env.draftOf(docA), otherTab ? newer : undefined);
    env.actor.stop();
  });
}
