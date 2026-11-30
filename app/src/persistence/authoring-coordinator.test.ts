import assert from 'node:assert/strict';
import test from 'node:test';
import { SimulatedClock } from 'xstate';
import { ApiError } from '../api-error';
import {
  type AuthoringEvent,
  type AuthoringView,
  createAuthoringCoordinator,
  deriveOpenedSession,
  type OpenDocumentResult,
} from '../application/authoring-coordinator';
import type { PersistenceSaveIdentity } from '../application/persistence-save-machine';
import type { PersistenceDraftEntry, PersistenceDraftOperation } from '../storage/journal';
import { createPersistenceSaveServices, documentKey, type PersistenceDraftJournal } from './persistence-save-services';

/**
 * The Authoring Coordinator with the real save machine, the real save services and an in-memory journal. The
 * tests drive it the way the workspace does (an editor that reports changes synchronously, selections, a session
 * that ends) and check what the session, the machine's projection, the journal and the server end up holding.
 */

const AUTOSAVE_MS = 900;
const docA: PersistenceSaveIdentity = { projectId: 'project-1', documentId: 'doc-a' };
const docB: PersistenceSaveIdentity = { projectId: 'project-1', documentId: 'doc-b' };
const docC: PersistenceSaveIdentity = { projectId: 'project-1', documentId: 'doc-c' };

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

/** The IndexedDB journal, shared by every coordinator of the test (the browser has one). Records are per author. */
class FakeJournal implements PersistenceDraftJournal {
  drafts = new Map<string, PersistenceDraftEntry>();
  writes: string[] = [];
  failWrites: unknown = null;
  rejectNewer = false;
  private key(projectId: string, documentId: string, scope: string) {
    return JSON.stringify([scope, documentKey({ projectId, documentId })]);
  }
  async getPersistenceDraft(projectId: string, documentId: string, scope: string) {
    return this.drafts.get(this.key(projectId, documentId, scope));
  }
  async putPersistenceDraft(entry: Omit<PersistenceDraftEntry, 'version' | 'key' | 'updatedAt' | 'pendingSave'>) {
    if (this.failWrites) throw this.failWrites;
    const key = this.key(entry.projectId, entry.documentId, entry.authorScope);
    const existing = this.drafts.get(key);
    if (this.rejectNewer || (existing && existing.generation > entry.generation)) return false;
    this.writes.push(`put:${entry.documentId}:${entry.generation}`);
    this.drafts.set(key, {
      ...existing,
      ...entry,
      version: 1,
      key,
      updatedAt: 0,
      pendingSave: existing?.pendingSave,
    } as PersistenceDraftEntry);
    return true;
  }
  async removePersistenceDraft(projectId: string, documentId: string, scope: string, generation?: number) {
    const key = this.key(projectId, documentId, scope);
    const existing = this.drafts.get(key);
    if (!existing || (generation !== undefined && existing.generation !== generation)) return false;
    this.writes.push(`remove:${documentId}:${existing.generation}`);
    this.drafts.delete(key);
    return true;
  }
  async bindPersistenceDraftSave(projectId: string, documentId: string, scope: string, operation: PersistenceDraftOperation) {
    const key = this.key(projectId, documentId, scope);
    const existing = this.drafts.get(key);
    if (!existing) return false;
    this.writes.push(`bind:${operation.idempotencyKey}`);
    this.drafts.set(key, { ...existing, pendingSave: operation } as PersistenceDraftEntry);
    return true;
  }
  async acknowledgePersistenceDraftSave(
    projectId: string,
    documentId: string,
    scope: string,
    operation: PersistenceDraftOperation,
    revisionId: string,
    rebase = true,
  ) {
    const key = this.key(projectId, documentId, scope);
    const existing = this.drafts.get(key);
    if (!existing || existing.pendingSave?.idempotencyKey !== operation.idempotencyKey) return { acknowledged: false } as never;
    this.writes.push(`ack:${operation.idempotencyKey}`);
    const { pendingSave: _pending, ...rest } = existing;
    if (existing.markdown === operation.markdown) {
      this.drafts.delete(key);
      return { acknowledged: true } as never;
    }
    const draft = rebase
      ? { ...rest, baseRevisionId: revisionId, baseMarkdown: operation.markdown, generation: existing.generation + 1 }
      : rest;
    this.drafts.set(key, draft as PersistenceDraftEntry);
    return { acknowledged: true, draft } as never;
  }
  async clearPersistenceDraftSave(projectId: string, documentId: string, scope: string, operation: PersistenceDraftOperation) {
    const key = this.key(projectId, documentId, scope);
    const existing = this.drafts.get(key);
    if (!existing || existing.pendingSave?.idempotencyKey !== operation.idempotencyKey) return false;
    const { pendingSave: _pending, ...rest } = existing;
    this.drafts.set(key, rest as PersistenceDraftEntry);
    return true;
  }
  draft(identity: PersistenceSaveIdentity, scope = 'author-1') {
    return this.drafts.get(this.key(identity.projectId, identity.documentId, scope));
  }
}

interface ApiCall {
  authorScope: string;
  identity: PersistenceSaveIdentity;
  operation: PersistenceDraftOperation;
  result: Deferred<'ok' | { status: number } | Error>;
}

/** The server and the browser: shared between coordinators, as they are between two mounts of the workspace. */
function world() {
  const journal = new FakeJournal();
  const heads = new Map<string, { id: string; markdown: string }>();
  const apiCalls: ApiCall[] = [];
  const readGates = new Map<string, Deferred<void>[]>();
  const reads: string[] = [];
  let ids = 0;
  const flush = async () => {
    for (let index = 0; index < 30; index += 1) await Promise.resolve();
  };
  const headOf = (identity: PersistenceSaveIdentity) => heads.get(documentKey(identity)) ?? { id: 'rev-1', markdown: 'base' };

  function mount(authorScope = 'author-1') {
    const clock = new SimulatedClock();
    const projectionTasks: Array<{ task: () => void; cancelled: boolean }> = [];
    const view = { composing: false, editorText: undefined as string | undefined, mounted: true, scratch: 0, resumeFlushes: 0 };
    const events: AuthoringEvent[] = [];
    const save = async (identity: PersistenceSaveIdentity, request: { markdown: string }) => {
      const call: ApiCall = {
        authorScope,
        identity: { projectId: identity.projectId, documentId: identity.documentId },
        operation: request as unknown as PersistenceDraftOperation,
        result: deferred(),
      };
      apiCalls.push(call);
      const outcome = await call.result.promise;
      if (outcome instanceof Error) throw outcome;
      if (outcome !== 'ok') throw new ApiError('conflict', outcome.status, 'CONFLICT');
      const revisionId = `rev-${identity.documentId}-${++ids}`;
      heads.set(documentKey(identity), { id: revisionId, markdown: request.markdown });
      return {
        revisionId,
        markdown: request.markdown,
        document: documentOf(identity, revisionId),
        revision: revisionOf(identity, revisionId, request.markdown),
      } as never;
    };
    const readDocument = async (projectId: string, documentId: string) => {
      const identity = { projectId, documentId };
      reads.push(documentId);
      const gate = readGates.get(documentId)?.shift();
      const head = headOf(identity);
      const result = { document: documentOf(identity, head.id) as never, revision: revisionOf(identity, head.id, head.markdown) as never };
      if (gate) await gate.promise;
      return result;
    };
    const coordinator = createAuthoringCoordinator<unknown, FakeJournal>({
      authorScope,
      clock,
      machine: { autosaveDelayMs: AUTOSAVE_MS },
      scheduler: {
        schedule(task) {
          const entry = { task, cancelled: false };
          projectionTasks.push(entry);
          return () => {
            entry.cancelled = true;
          };
        },
      },
      readDocument,
      initialEvidence: () => ({}),
      createServices: context =>
        createPersistenceSaveServices<unknown>({
          authorScope,
          journal: context.journal,
          session: context.session,
          pendingSaves: context.pendingSaves,
          save: save as never,
          readDocument: readDocument as never,
          editorCondition: context.editorCondition,
          protectScratch: context.protectScratch,
          createId: () => `id-${++ids}`,
        }),
    });
    coordinator.bindJournal(journal);
    const authoringView: AuthoringView = {
      isComposing: () => view.composing,
      readForNavigation: () => {
        if (!view.mounted) return undefined;
        if (view.composing) throw new Error('composing');
        return view.editorText ?? coordinator.readSession()?.markdown;
      },
      protectScratch: async () => {
        view.scratch += 1;
      },
      flushResume: () => {
        view.resumeFlushes += 1;
      },
    };
    coordinator.bindView(authoringView);
    coordinator.onEvent(event => events.push(event));
    const open = (identity: PersistenceSaveIdentity): Promise<OpenDocumentResult> =>
      coordinator.openDocument({ ...identity }, { isProjectCurrent: () => true });
    const select = (identity: PersistenceSaveIdentity, options: { alreadyOpen?: boolean } = {}) =>
      coordinator.selectDocument({
        intent: coordinator.beginSelection(),
        ...identity,
        alreadyOpen: options.alreadyOpen ?? false,
        isProjectCurrent: () => true,
      });
    /** What the editor does: the change is reported synchronously, before anything else can run. */
    const type = (text: string) => {
      const current = coordinator.readSession();
      assert.ok(current, 'a document is open');
      view.editorText = text;
      coordinator.editorChanged(text, [{ from: 0, to: current.markdown.length, insert: text }]);
    };
    const runProjection = () => {
      for (const entry of projectionTasks.splice(0)) if (!entry.cancelled) entry.task();
    };
    return { coordinator, clock, view, events, open, select, type, runProjection, projectionTasks };
  }
  return { journal, heads, apiCalls, readGates, reads, flush, mount, headOf };
}

const gate = (w: ReturnType<typeof world>, documentId: string) => {
  const entry = deferred<void>();
  const queue = w.readGates.get(documentId) ?? [];
  queue.push(entry);
  w.readGates.set(documentId, queue);
  return entry;
};

test('the text typed just now is readable synchronously; React is shown it at a bounded rate', async () => {
  const w = world();
  const m = w.mount();
  assert.equal((await m.open(docA)).kind, 'opened');
  const shown = m.coordinator.getSessionProjection();
  assert.equal(shown?.markdown, 'base');
  let notifications = 0;
  m.coordinator.subscribe(() => {
    notifications += 1;
  });
  m.type('base a');
  m.type('base ab');
  m.type('base abc');
  assert.equal(m.coordinator.readSession()?.markdown, 'base abc', 'the session has the text the instant it was typed');
  assert.equal(m.coordinator.readSession()?.generation, 3);
  assert.equal(m.coordinator.getSessionProjection()?.markdown, 'base', 'the projection is not updated per keystroke');
  assert.equal(notifications, 0);
  assert.equal(m.projectionTasks.length, 1, 'one scheduled projection serves every keystroke of the burst');
  m.runProjection();
  assert.equal(m.coordinator.getSessionProjection()?.markdown, 'base abc');
  assert.equal(notifications, 1, 'one React update for three keystrokes');
  m.coordinator.actor.stop();
});

test('a structural change shows the text typed so far at once and drops the pending projection', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base typed');
  assert.equal(m.coordinator.getSessionProjection()?.markdown, 'base');
  assert.equal(m.coordinator.refreshDocument({ ...documentOf(docA, 'rev-1'), version: 2 } as never), true);
  await Promise.resolve();
  assert.equal(m.coordinator.getSessionProjection()?.markdown, 'base typed', 'the metadata update never shows an older text');
  assert.equal(m.coordinator.getSessionProjection()?.document.version, 2);
  m.runProjection();
  assert.equal(m.coordinator.getSessionProjection()?.markdown, 'base typed');
  m.coordinator.actor.stop();
});

test('evidence moved by a keystroke is shown together with that keystroke, never with the text one keystroke earlier', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const shown: Array<string | undefined> = [];
  m.coordinator.subscribe(() => shown.push(m.coordinator.getSessionProjection()?.markdown));
  // One synchronous step of the editor: the evidence extension reports first, then the change listener.
  m.coordinator.replaceEvidence('doc-a', { moved: 1 });
  m.type('base k1');
  assert.equal(shown.length, 0, 'nothing is shown in the middle of the step');
  await Promise.resolve();
  assert.deepEqual(shown, ['base k1'], 'what is shown at the end of the step holds the keystroke');
  assert.deepEqual(m.coordinator.getSessionProjection()?.evidence, { moved: 1 });
  m.coordinator.actor.stop();
});

test('input while a save is in flight is its own generation; the receipt does not claim it', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('first');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  assert.equal(w.apiCalls.length, 1);
  assert.equal(m.coordinator.readProjection().save, 'saving');
  m.type('first and more');
  assert.equal(m.coordinator.readSession()?.markdown, 'first and more');
  w.apiCalls[0]?.result.resolve('ok');
  await w.flush();
  const projection = m.coordinator.readProjection();
  assert.equal(projection.dirty, true);
  assert.equal(m.coordinator.readSession()?.markdown, 'first and more');
  assert.equal(w.journal.draft(docA)?.markdown, 'first and more', 'the later input stays protected in the journal');
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  assert.equal(w.apiCalls.length, 2);
  assert.notEqual(w.apiCalls[1]?.operation.idempotencyKey, w.apiCalls[0]?.operation.idempotencyKey);
  m.coordinator.actor.stop();
});

test('A to B to A: the document is a new session each time, and the first A is not the second', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const firstEpoch = m.coordinator.capture();
  m.type('base typed in A');
  const selectedB = await m.select(docB);
  assert.equal(selectedB.opened, true);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-b');
  assert.equal(firstEpoch.isCurrent(), false, 'what was captured while A was open ends with that session');
  assert.equal(w.journal.draft(docA)?.markdown, 'base typed in A', "A's input was protected before B was applied");
  const secondA = await m.select(docA);
  assert.equal(secondA.opened, true);
  const session = m.coordinator.readSession();
  assert.equal(session?.document.id, 'doc-a');
  assert.equal(session?.markdown, 'base typed in A', "A's recovery record is restored, not the server's head");
  assert.equal(m.coordinator.readProjection().dirty, true);
  assert.equal(firstEpoch.isCurrent(), false, 'the second A does not revive the first');
  assert.equal(m.coordinator.capture().isCurrent(), true);
  m.coordinator.actor.stop();
});

test('consecutive selections: only the newest applies, and an older read that arrives late is dropped', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slowB = gate(w, 'doc-b');
  const selectingB = m.select(docB);
  await w.flush();
  const selectingC = m.select(docC);
  await w.flush();
  const c = await selectingC;
  assert.equal(c.opened, true);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-c');
  slowB.resolve();
  const b = await selectingB;
  assert.equal(b.opened, false, 'the older selection did not open');
  assert.equal(b.current, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-c', 'the late read of B never replaced C');
  assert.equal(m.coordinator.getLoadingDocument(), false);
  m.coordinator.actor.stop();
});

test('a newer selection that reads no document (a project switch) still supersedes an older read', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slowB = gate(w, 'doc-b');
  const selecting = m.select(docB);
  await w.flush();
  const projectSwitch = m.coordinator.beginSelection();
  assert.equal(m.coordinator.isSelectionCurrent(projectSwitch), true);
  slowB.resolve();
  const result = await selecting;
  assert.equal(result.opened, false);
  assert.equal(result.current, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a', "the older selection's document is not applied over a newer intent");
  assert.equal(m.coordinator.getLoadingDocument(), false);
  m.coordinator.actor.stop();
});

test('a read of the open document that arrives after a switch does not touch the new session', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slowA = gate(w, 'doc-a');
  const reopening = m.open(docA);
  await w.flush();
  const selectedB = await m.select(docB);
  assert.equal(selectedB.opened, true);
  slowA.resolve();
  const result = await reopening;
  assert.equal(result.kind, 'dropped');
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-b');
  m.coordinator.actor.stop();
});

test('a receipt of an operation started in A arrives after B was opened: B is not shown as saved', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base A edit');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  assert.equal(w.apiCalls.length, 1);
  const operationId = w.apiCalls[0]?.operation.idempotencyKey;
  const selected = await m.select(docB);
  assert.equal(selected.opened, true, 'a started operation does not hold the switch back');
  assert.equal(m.coordinator.readProjection().identity?.documentId, 'doc-b');
  w.apiCalls[0]?.result.resolve('ok');
  await w.flush();
  const projection = m.coordinator.readProjection();
  assert.equal(projection.identity?.documentId, 'doc-b');
  assert.equal(projection.dirty, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-b');
  assert.equal(m.coordinator.readSession()?.markdown, 'base', "A's receipt never rewrites B's text");
  assert.equal(w.journal.draft(docA), undefined, "the late receipt was acknowledged against A's own journal record");
  assert.ok(w.journal.writes.includes(`ack:${operationId}`));
  m.coordinator.actor.stop();
});

test('input typed while the target is loading is protected before the target is applied', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slowB = gate(w, 'doc-b');
  const selecting = m.select(docB);
  await w.flush();
  m.type('base typed during the load');
  slowB.resolve();
  const result = await selecting;
  assert.equal(result.opened, true);
  assert.equal(w.journal.draft(docA)?.markdown, 'base typed during the load', 'the input typed during the read is in the journal');
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-b');
  m.coordinator.actor.stop();
});

test('an IME composition that begins while a selection waits stops the transition', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slowB = gate(w, 'doc-b');
  const selecting = m.select(docB);
  await w.flush();
  m.view.composing = true;
  slowB.resolve();
  const result = await selecting;
  assert.equal(result.opened, false);
  assert.equal(result.blocked, 'ime-composing');
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a', 'A stays open while its composition is unfinished');
  m.view.composing = false;
  assert.equal((await m.select(docB)).opened, true, 'the transition is possible again once the composition ends');
  m.coordinator.actor.stop();
});

test('a composition that begins between the grant and the apply voids the grant', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const original = w.journal.getPersistenceDraft.bind(w.journal);
  let reads = 0;
  w.journal.getPersistenceDraft = async (projectId, documentId, scope) => {
    reads += 1;
    const draft = await original(projectId, documentId, scope);
    // The last journal read before the grant is confirmed: the author starts composing now.
    if (reads >= 2 && documentId === 'doc-b') m.view.composing = true;
    return draft;
  };
  const result = await m.select(docB);
  assert.equal(result.opened, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a');
  assert.equal(m.coordinator.getLoadingDocument(), false);
  m.coordinator.actor.stop();
});

test('the document is applied in the step that confirms the grant: the opened event already sees the new session', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const observed: Array<{ session: string | undefined; epochCurrent: boolean }> = [];
  m.coordinator.onEvent(event => {
    if (event.type === 'document-opened') observed.push({ session: m.coordinator.readSession()?.document.id, epochCurrent: true });
  });
  await m.select(docB);
  assert.deepEqual(observed.at(-1), { session: 'doc-b', epochCurrent: true });
  m.coordinator.actor.stop();
});

test('re-reading the open document does not overwrite text typed after the read began', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slow = gate(w, 'doc-a');
  const reopening = m.open(docA);
  await w.flush();
  m.type('base and unsaved');
  slow.resolve();
  const result = await reopening;
  assert.equal(result.kind, 'dropped', 'the refresh is dropped: its grant condition (a clean, unchanged source) no longer holds');
  assert.equal(m.coordinator.readSession()?.markdown, 'base and unsaved');
  assert.equal(m.coordinator.readProjection().dirty, true);
  m.coordinator.actor.stop();
});

test('authentication loss stops writing and keeps the text; the same author resuming sends the same operation', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base edit');
  await w.flush();
  m.coordinator.setSessionBlocked(true);
  m.clock.increment(AUTOSAVE_MS * 2);
  await w.flush();
  assert.equal(w.apiCalls.length, 0, 'nothing is sent while the session is blocked');
  assert.equal(m.coordinator.readSession()?.markdown, 'base edit');
  assert.equal(w.journal.draft(docA)?.markdown, 'base edit', 'the recovery record is kept');
  assert.equal(m.coordinator.capture().isCurrent(), false, 'results of a blocked session are not applied');
  m.coordinator.setSessionBlocked(false);
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  assert.equal(w.apiCalls.length, 1);
  assert.equal(w.apiCalls[0]?.operation.markdown, 'base edit');
  m.coordinator.actor.stop();
});

test('a read that returns while the session is blocked is not applied', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slowB = gate(w, 'doc-b');
  const selecting = m.select(docB);
  await w.flush();
  m.coordinator.setSessionBlocked(true);
  slowB.resolve();
  const result = await selecting;
  assert.equal(result.opened, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a');
  m.coordinator.actor.stop();
});

test('an operation sent before the author changed is reconciled by the same author with its own operation ID; another author never sees it', async () => {
  const w = world();
  const first = w.mount('author-1');
  await first.open(docA);
  first.type('base typed');
  await w.flush();
  first.clock.increment(AUTOSAVE_MS);
  await w.flush();
  assert.equal(w.apiCalls.length, 1);
  const operationId = w.apiCalls[0]?.operation.idempotencyKey;
  // The author scope ends (sign-out or author change): the workspace unmounts and the coordinator is disposed.
  first.coordinator.dispose();
  assert.equal(first.coordinator.capture().isCurrent(), false);
  const stranger = w.mount('author-2');
  const strangerOpened = await stranger.open(docA);
  assert.equal(strangerOpened.kind, 'opened');
  assert.equal(
    stranger.coordinator.readSession()?.markdown,
    'base',
    'the new author starts from the server head, not from the previous text',
  );
  assert.equal(stranger.coordinator.readProjection().dirty, false);
  assert.equal(stranger.coordinator.readProjection().operationPending, false);
  stranger.coordinator.dispose();
  // The same author comes back: the journal still names the operation and the document reopens on it.
  const again = w.mount('author-1');
  w.heads.set(documentKey(docA), { id: 'rev-1', markdown: 'base' });
  const reopened = await again.open(docA);
  assert.equal(reopened.kind, 'opened');
  assert.equal(again.coordinator.readSession()?.markdown, 'base typed');
  assert.equal(again.coordinator.readProjection().operationPending, true, 'the started operation is recovered, not forgotten');
  again.clock.increment(AUTOSAVE_MS);
  await w.flush();
  const resent = w.apiCalls.find(call => call !== w.apiCalls[0] && call.authorScope === 'author-1');
  assert.ok(resent, 'the recovered operation is re-sent');
  assert.equal(resent?.operation.idempotencyKey, operationId, 'with the same operation ID, so the server can answer with its receipt');
  again.coordinator.actor.stop();
});

test('disposing the coordinator does not undo or discard what the journal holds; a late result is not applied', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base typed');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  const slowB = gate(w, 'doc-b');
  const selecting = m.select(docB);
  await w.flush();
  m.coordinator.dispose();
  slowB.resolve();
  const result = await selecting;
  assert.equal(result.opened, false);
  w.apiCalls[0]?.result.resolve('ok');
  await w.flush();
  assert.ok(w.apiCalls[0], 'the request had already been sent; the commit is not retracted');
  assert.equal(w.heads.get(documentKey(docA))?.markdown, 'base typed');
});

test('a conflict answered by the server is held by the machine and the head is kept for comparison', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base mine');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  w.heads.set(documentKey(docA), { id: 'rev-theirs', markdown: 'base theirs' });
  w.apiCalls[0]?.result.resolve({ status: 409 });
  await w.flush();
  const projection = m.coordinator.readProjection();
  assert.equal(projection.conflictRevisionId, 'rev-theirs');
  assert.equal(m.coordinator.readSession()?.markdown, 'base mine', 'the author text is kept');
  assert.equal(m.coordinator.readSession()?.remoteHead?.id, 'rev-theirs');
  assert.equal(w.journal.draft(docA)?.markdown, 'base mine');
  m.coordinator.actor.stop();
});

test('a lost response keeps the operation bound and is reconciled under the same operation ID', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base mine');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  const operationId = w.apiCalls[0]?.operation.idempotencyKey;
  w.apiCalls[0]?.result.resolve(new TypeError('network'));
  await w.flush();
  assert.equal(m.coordinator.readProjection().save, 'failed');
  assert.equal(w.journal.draft(docA)?.pendingSave?.idempotencyKey, operationId, 'the operation stays bound in the journal');
  m.coordinator.retrySave(docA);
  await w.flush();
  assert.equal(w.apiCalls.at(-1)?.operation.idempotencyKey, operationId);
  m.coordinator.actor.stop();
});

test('a newer draft in another tab and a failing journal both keep the transition refused', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  w.journal.rejectNewer = true;
  m.type('base typed');
  await w.flush();
  assert.equal(m.coordinator.readProjection().protection, 'other-tab');
  const refused = await m.select(docB);
  assert.equal(refused.opened, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a');
  w.journal.rejectNewer = false;
  w.journal.failWrites = new Error('quota');
  m.coordinator.retryProtection(docA);
  await w.flush();
  const failed = await m.select(docB);
  assert.equal(failed.opened, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a', 'text that is not in the journal is never left behind');
  m.coordinator.actor.stop();
});

test('closing the document ends its session: guards captured before are no longer current', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const guard = m.coordinator.capture();
  assert.equal(guard.isCurrent(), true);
  m.coordinator.closeDocument();
  assert.equal(guard.isCurrent(), false);
  assert.equal(m.coordinator.readSession(), null);
  await Promise.resolve();
  assert.equal(m.coordinator.getSessionProjection(), null);
  m.coordinator.actor.stop();
});

test('evidence read for an older Revision is not attached to the open one', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const identity = { projectId: docA.projectId, documentId: docA.documentId, revisionId: 'rev-1' };
  assert.equal(
    m.coordinator.attachEvidence({ ...identity, revisionId: 'rev-0' }, () => ({ stale: true })),
    false,
  );
  m.type('base typed');
  assert.equal(
    m.coordinator.attachEvidence(identity, unsettled => ({ unsettled })),
    true,
  );
  assert.deepEqual(m.coordinator.readSession()?.evidence, { unsettled: true }, 'unsent text means the evidence needs review');
  assert.equal(m.coordinator.readSession()?.markdown, 'base typed', 'attaching evidence never rolls the text back');
  m.coordinator.actor.stop();
});

test('adopting the recovered draft rebases it on the head and requires a manual save', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base mine');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  w.heads.set(documentKey(docA), { id: 'rev-theirs', markdown: 'base theirs' });
  w.apiCalls[0]?.result.resolve({ status: 409 });
  await w.flush();
  assert.equal(m.coordinator.adoptRecoveredDraft(), true);
  const projection = m.coordinator.readProjection();
  assert.equal(projection.conflictRevisionId, undefined);
  assert.equal(projection.explicitSaveRequired, true);
  assert.equal(m.coordinator.readSession()?.baseRevisionId, 'rev-theirs');
  assert.equal(m.coordinator.readSession()?.markdown, 'base mine');
  m.clock.increment(AUTOSAVE_MS * 3);
  await w.flush();
  assert.equal(w.apiCalls.length, 1, 'only a manual save writes the adopted draft');
  m.coordinator.actor.stop();
});

test('the opened session is derived from the journal: a stale draft is a conflict, a bound operation is recovered', () => {
  const identity = docA;
  const revision = revisionOf(identity, 'rev-2', 'server text') as never;
  const read = { document: documentOf(identity, 'rev-2') as never, revision };
  const draft = {
    version: 1,
    key: 'k',
    projectId: identity.projectId,
    documentId: identity.documentId,
    authorScope: 'author-1',
    baseRevisionId: 'rev-1',
    baseMarkdown: 'old',
    markdown: 'old plus mine',
    generation: 4,
    updatedAt: 0,
  } as PersistenceDraftEntry;
  const stale = deriveOpenedSession(read, revision, draft, {});
  assert.equal(stale.recovery, 'stale-draft');
  assert.equal(stale.ready.conflictRevisionId, 'rev-2');
  assert.equal(stale.active.markdown, 'old plus mine');
  assert.equal(stale.active.remoteHead?.id, 'rev-2');
  const bound = deriveOpenedSession(
    read,
    revision,
    {
      ...draft,
      pendingSave: {
        baseRevisionId: 'rev-1',
        baseMarkdown: 'old',
        markdown: 'old plus mine',
        changes: [{ from: 3, to: 3, insert: ' plus mine' }],
        generation: 3,
        idempotencyKey: 'op-1',
        clientId: 'client-1',
      },
    },
    {},
  );
  assert.equal(bound.recovery, 'pending-save');
  assert.equal(bound.ready.operationId, 'op-1');
  assert.equal(bound.pending?.idempotencyKey, 'op-1');
  assert.equal(bound.ready.conflictRevisionId, undefined, 'a bound operation is reconciled by its ID, not treated as a conflict');
  const clean = deriveOpenedSession(read, revision, undefined, {});
  assert.equal(clean.recovery, 'clean');
  assert.equal(clean.active.markdown, 'server text');
  assert.equal(clean.active.generation, 0);
});
