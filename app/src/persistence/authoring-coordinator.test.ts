import assert from 'node:assert/strict';
import test from 'node:test';
import { SimulatedClock } from 'xstate';
import { ApiError } from '../api-error';
import { markApiSessionConfirmed, requestApi } from '../api-transport';
import {
  type AuthoringEvent,
  type AuthoringView,
  createAuthoringCoordinator,
  deriveOpenedSession,
  type OpenDocumentResult,
} from '../application/authoring-coordinator';
import type { PersistenceSaveIdentity } from '../application/persistence-save-machine';
import type { PersistenceDraftEntry, PersistenceDraftOperation } from '../storage/journal';
import { receiveSessionInvalidation } from './authoring-composition';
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
  const heads = new Map<string, { id: string; markdown: string; responseIdentity?: PersistenceSaveIdentity }>();
  const apiCalls: ApiCall[] = [];
  const readGates = new Map<string, Deferred<void>[]>();
  const restoreSources = new Map<string, { markdown: string; sha256: string }>();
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
      const response = head.responseIdentity ?? identity;
      const result = { document: documentOf(response, head.id) as never, revision: revisionOf(response, head.id, head.markdown) as never };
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
      readEvidence: async () => ({}),
      restoreRevision: async (projectId, documentId, operation) => {
        const identity = { projectId, documentId };
        const call: ApiCall = {
          authorScope,
          identity,
          operation: operation as unknown as PersistenceDraftOperation,
          result: deferred(),
        };
        apiCalls.push(call);
        const outcome = await call.result.promise;
        if (outcome instanceof Error) throw outcome;
        if (outcome !== 'ok') throw new ApiError('conflict', outcome.status, 'CONFLICT');
        const revisionId = `rev-restore-${++ids}`;
        const source = restoreSources.get(operation.sourceRevisionId);
        const markdown = source?.markdown ?? 'restored';
        heads.set(documentKey(identity), { id: revisionId, markdown });
        return {
          document: documentOf(identity, revisionId) as never,
          revision: {
            ...revisionOf(identity, revisionId, markdown),
            parentRevisionId: operation.baseRevisionId,
            sha256: source?.sha256 ?? revisionId,
          } as never,
        };
      },
      classifyFailure: error =>
        error instanceof TypeError || (error instanceof ApiError && error.status >= 500)
          ? 'unknown'
          : error instanceof ApiError && error.status === 409
            ? 'conflict'
            : 'other',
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
      settle: async () => undefined,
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
  return { journal, heads, apiCalls, readGates, reads, flush, mount, headOf, restoreSources };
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

test('evidence followed through every keystroke is part of the typed text projection: one publication per interval, always the newest text', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const shown: Array<{ markdown: string | undefined; evidence: unknown }> = [];
  m.coordinator.subscribe(() => {
    const projection = m.coordinator.getSessionProjection();
    shown.push({ markdown: projection?.markdown, evidence: projection?.evidence });
  });
  // The editor's evidence extension reports first, then the change listener, for every keystroke.
  for (let index = 1; index <= 50; index += 1) {
    m.coordinator.replaceEvidence('doc-a', { moved: index });
    m.type(`base k${index}`);
  }
  await Promise.resolve();
  assert.equal(shown.length, 0, 'fifty keystrokes with evidence publish nothing in the middle of the burst');
  assert.equal(m.projectionTasks.length, 1, 'a single scheduled publication serves the burst');
  assert.equal(m.coordinator.readSession()?.markdown, 'base k50', 'the synchronous session is exact');
  m.runProjection();
  assert.deepEqual(shown, [{ markdown: 'base k50', evidence: { moved: 50 } }], 'one publication, with the newest text and its evidence');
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

// ── Session invalidation: the typed API transport reaches the coordinator through one receiver ──────────────────

function authLossWorld() {
  const w = world();
  const m = w.mount();
  let reconfirmations = 0;
  let blocks = 0;
  let reconfirming = false;
  const stop = receiveSessionInvalidation({
    coordinator: () => m.coordinator,
    reconfirming: () => reconfirming,
    block: () => {
      blocks += 1;
      m.coordinator.setSessionBlocked(true);
    },
    reconfirm: () => {
      reconfirmations += 1;
    },
  });
  const answer = (status: number) => async () => new Response(JSON.stringify({ error: 'no' }), { status });
  const call = (status: number, policy: { auth: 'api' | 'anonymous' | 'same-origin' } = { auth: 'api' }) =>
    requestApi((value): value is unknown => true, '/api/projects', {}, policy, answer(status) as never).catch(() => undefined);
  return {
    w,
    m,
    stop,
    call,
    counts: () => ({ blocks, reconfirmations }),
    setReconfirming: (value: boolean) => {
      reconfirming = value;
    },
  };
}

test('a 401 answered to a real API request stops unsent writes and keeps the recovery record', async () => {
  const { w, m, stop, call, counts } = authLossWorld();
  await m.open(docA);
  m.type('base edit');
  await w.flush();
  await call(401);
  assert.deepEqual(counts(), { blocks: 1, reconfirmations: 1 });
  m.clock.increment(AUTOSAVE_MS * 2);
  await w.flush();
  assert.equal(w.apiCalls.length, 0, 'the bound but unsent write is not sent');
  assert.equal(w.journal.draft(docA)?.markdown, 'base edit', 'the recovery record is kept');
  stop();
  m.coordinator.actor.stop();
});

test('403, a network failure and an anonymous or same-origin 401 are not authentication loss', async () => {
  const { w, m, stop, call, counts } = authLossWorld();
  await m.open(docA);
  await call(403);
  await requestApi((value): value is unknown => true, '/api/projects', {}, { auth: 'api' }, (async () => {
    throw new TypeError('network');
  }) as never).catch(() => undefined);
  await call(401, { auth: 'anonymous' });
  await call(401, { auth: 'same-origin' });
  assert.deepEqual(counts(), { blocks: 0, reconfirmations: 0 });
  assert.equal(m.coordinator.isSessionBlocked(), false);
  stop();
  m.coordinator.actor.stop();
  void w;
});

test('the composition root probing the session does not recurse into a new loss', async () => {
  const { m, stop, call, counts, setReconfirming } = authLossWorld();
  await m.open(docA);
  setReconfirming(true);
  await call(401);
  assert.deepEqual(counts(), { blocks: 0, reconfirmations: 0 });
  stop();
  m.coordinator.actor.stop();
});

test('an operation already sent when the session was lost is still reconciled by its receipt', async () => {
  const { w, m, stop, call } = authLossWorld();
  await m.open(docA);
  m.type('base sent');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  assert.equal(w.apiCalls.length, 1);
  await call(401);
  assert.equal(m.coordinator.isSessionBlocked(), true);
  w.apiCalls[0]?.result.resolve('ok');
  await w.flush();
  assert.equal(w.heads.get(documentKey(docA))?.markdown, 'base sent', 'the commit is not retracted');
  assert.ok(
    w.journal.writes.some(entry => entry.startsWith('ack:')),
    'the receipt is reconciled with the journal',
  );
  stop();
  m.coordinator.actor.stop();
});

// ── Lifecycle commands: project switch, restore, database adoption, Draft import ─────────────────────────────────

test('a project switch is protected first: composition and a failing journal keep the document open', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base typed');
  m.view.composing = true;
  const blocked = await m.coordinator.transitionTo({
    intent: m.coordinator.beginSelection(),
    selection: { projectId: 'project-2', documentId: '' },
  });
  assert.equal(blocked.transitioned, false);
  assert.equal(blocked.blocked, 'ime-composing');
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a');
  m.view.composing = false;
  w.journal.failWrites = new Error('quota');
  m.type('base typed again');
  const failing = await m.coordinator.transitionTo({
    intent: m.coordinator.beginSelection(),
    selection: { projectId: 'project-2', documentId: '' },
  });
  assert.equal(failing.transitioned, false);
  assert.equal(m.coordinator.readSession()?.markdown, 'base typed again');
  w.journal.failWrites = null;
  m.coordinator.retryProtection(docA);
  await w.flush();
  const intent = m.coordinator.beginSelection();
  const done = await m.coordinator.transitionTo({ intent, selection: { projectId: 'project-2', documentId: '' } });
  assert.equal(done.transitioned, true);
  assert.equal(m.coordinator.readSession(), null);
  assert.deepEqual(m.coordinator.selection(), { projectId: 'project-2', documentId: '' });
  assert.equal(w.journal.draft(docA)?.markdown, 'base typed again');
  m.coordinator.actor.stop();
});

test('a newer selection supersedes a project switch that is still protecting', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base typed');
  const first = m.coordinator.transitionTo({
    intent: m.coordinator.beginSelection(),
    selection: { projectId: 'project-2', documentId: '' },
  });
  m.coordinator.beginSelection();
  const result = await first;
  assert.equal(result.transitioned, false);
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a');
  m.coordinator.actor.stop();
});

test('a restore writes a new Revision only while the text is unchanged; typing during it keeps the author text', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const source = { ...revisionOf(docA, 'rev-old', 'old text'), sha256: 'sha-old' } as never;
  w.restoreSources.set('rev-old', { markdown: 'old text', sha256: 'sha-old' });
  const restoring = m.coordinator.restoreRevision(source);
  await w.flush();
  assert.equal(w.apiCalls.length, 1, 'the restore request was sent under one operation ID');
  m.type('base typed meanwhile');
  w.apiCalls[0]?.result.resolve('ok');
  const result = await restoring;
  assert.equal(result.kind, 'conflict', 'the restore is observed as a head the text does not rest on');
  assert.equal(m.coordinator.readSession()?.markdown, 'base typed meanwhile');
  m.coordinator.actor.stop();
});

test('a restore applies on an unchanged text, resends an unknown result under the same operation ID and releases its exclusivity', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const source = { ...revisionOf(docA, 'rev-old', 'old text'), sha256: 'sha-old' } as never;
  w.restoreSources.set('rev-old', { markdown: 'old text', sha256: 'sha-old' });
  const restoring = m.coordinator.restoreRevision(source);
  await w.flush();
  w.apiCalls[0]?.result.resolve(new TypeError('network'));
  await w.flush();
  assert.equal(w.apiCalls.length, 2, 'an unknown result is sent again');
  assert.equal(w.apiCalls[1]?.operation.idempotencyKey, w.apiCalls[0]?.operation.idempotencyKey);
  w.apiCalls[1]?.result.resolve('ok');
  const result = await restoring;
  assert.equal(result.kind, 'restored');
  assert.equal(m.coordinator.readSession()?.markdown, 'old text');
  assert.equal(m.coordinator.readProjection().dirty, false);
  assert.equal(m.coordinator.readProjection().exclusive, null);
  m.coordinator.actor.stop();
});

test('a restore never sends a write if the session was lost and resumed during protection', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const restoring = m.coordinator.restoreRevision(revisionOf(docA, 'rev-old', 'old text') as never);
  m.coordinator.setSessionBlocked(true);
  m.coordinator.setSessionBlocked(false);
  await w.flush();
  assert.equal(w.apiCalls.length, 0);
  assert.equal((await restoring).kind, 'refused');
  m.coordinator.actor.stop();
});

test('a restore that finishes after the document was switched is not applied to the new session', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const source = { ...revisionOf(docA, 'rev-old', 'old text'), sha256: 'sha-old' } as never;
  w.restoreSources.set('rev-old', { markdown: 'old text', sha256: 'sha-old' });
  const restoring = m.coordinator.restoreRevision(source);
  await w.flush();
  m.coordinator.closeDocument();
  await m.open(docB);
  w.apiCalls[0]?.result.resolve('ok');
  const result = await restoring;
  assert.notEqual(result.kind, 'restored');
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-b');
  assert.equal(m.coordinator.readSession()?.markdown, 'base');
  m.coordinator.actor.stop();
});

test('a restore is refused while the session is blocked, and a 409 is read back as a conflict', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const source = { ...revisionOf(docA, 'rev-old', 'old text'), sha256: 'sha-old' } as never;
  m.coordinator.setSessionBlocked(true);
  assert.equal((await m.coordinator.restoreRevision(source)).kind, 'refused');
  m.coordinator.setSessionBlocked(false);
  const restoring = m.coordinator.restoreRevision(source);
  await w.flush();
  w.heads.set(documentKey(docA), { id: 'rev-theirs', markdown: 'theirs' });
  w.apiCalls[0]?.result.resolve({ status: 409 });
  assert.equal((await restoring).kind, 'conflict');
  assert.equal(m.coordinator.readProjection().conflictRevisionId, 'rev-theirs');
  m.coordinator.actor.stop();
});

async function conflicted(w: ReturnType<typeof world>, m: ReturnType<ReturnType<typeof world>['mount']>) {
  await m.open(docA);
  m.type('base mine');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  w.heads.set(documentKey(docA), { id: 'rev-theirs', markdown: 'base theirs' });
  w.apiCalls[0]?.result.resolve({ status: 409 });
  await w.flush();
}

test('adopting the database head removes exactly the held draft and replaces the text; another tab keeps it', async () => {
  const w = world();
  const m = w.mount();
  await conflicted(w, m);
  const adopted = await m.coordinator.adoptDatabaseRevision();
  assert.equal(adopted.kind, 'adopted');
  assert.equal(m.coordinator.readSession()?.markdown, 'base theirs');
  assert.equal(m.coordinator.readProjection().conflictRevisionId, undefined);
  assert.equal(w.journal.draft(docA), undefined, 'the held draft is discarded explicitly');

  const other = world();
  const n = other.mount();
  await conflicted(other, n);
  other.journal.rejectNewer = false;
  const stored = other.journal.draft(docA);
  assert.ok(stored);
  other.journal.drafts.set(JSON.stringify(['author-1', documentKey(docA)]), { ...stored, generation: stored.generation + 5 });
  const refused = await n.coordinator.adoptDatabaseRevision();
  assert.equal(refused.kind, 'other-tab', 'a newer record from another tab is never discarded');
  assert.equal(n.coordinator.readSession()?.markdown, 'base mine');
  m.coordinator.actor.stop();
  n.coordinator.actor.stop();
});

test('a mismatched database response cannot discard the recovery draft or replace the open document', async () => {
  const w = world();
  const m = w.mount();
  await conflicted(w, m);
  w.heads.set(documentKey(docA), { id: 'rev-b', markdown: 'unrelated', responseIdentity: docB });
  assert.equal((await m.coordinator.adoptDatabaseRevision()).kind, 'failed');
  assert.equal(w.journal.draft(docA)?.markdown, 'base mine');
  assert.equal(m.coordinator.readSession()?.document.id, docA.documentId);
  assert.equal(m.coordinator.readProjection().conflictRevisionId, 'rev-theirs');
  m.coordinator.actor.stop();
});

test('a failed database adoption read is ignored after leaving the document', async () => {
  const w = world();
  const m = w.mount();
  await conflicted(w, m);
  const slow = gate(w, docA.documentId);
  const adopting = m.coordinator.adoptDatabaseRevision();
  m.coordinator.closeDocument();
  slow.reject(new Error('offline'));
  assert.equal((await adopting).kind, 'dropped');
  assert.equal(w.journal.draft(docA)?.markdown, 'base mine');
  m.coordinator.actor.stop();
});

test('adopting the database head is dropped when text is typed while it is read', async () => {
  const w = world();
  const m = w.mount();
  await conflicted(w, m);
  const slow = gate(w, 'doc-a');
  const adopting = m.coordinator.adoptDatabaseRevision();
  await w.flush();
  m.type('base mine and more');
  slow.resolve();
  const result = await adopting;
  assert.equal(result.kind, 'dropped');
  assert.equal(m.coordinator.readSession()?.markdown, 'base mine and more');
  m.coordinator.actor.stop();
});

test('an old Draft import replaces a settled text once; extra input, a protection failure and a changed document refuse it', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  assert.deepEqual(await m.coordinator.prepareLegacyImport(docA.projectId), { ok: true });
  const imported = await m.coordinator.importLegacyDraft('base from old draft', docA);
  assert.deepEqual(imported, { kind: 'imported', dirty: true });
  assert.equal(m.coordinator.readSession()?.markdown, 'base from old draft');
  assert.equal(w.journal.draft(docA)?.markdown, 'base from old draft');
  assert.equal(m.coordinator.readProjection().exclusive, null);
  assert.equal((await m.coordinator.importLegacyDraft('again', docA)).kind, 'changed-after-preview', 'the preview is consumed');
  await w.flush();

  const x = world();
  const n = x.mount();
  await n.open(docA);
  assert.deepEqual(await n.coordinator.prepareLegacyImport(docA.projectId), { ok: true });
  n.type('base typed after preview');
  assert.equal((await n.coordinator.importLegacyDraft('old', docA)).kind, 'changed-after-preview');
  assert.equal(n.coordinator.readSession()?.markdown, 'base typed after preview');

  const y = world();
  const k = y.mount();
  await k.open(docA);
  assert.deepEqual(await k.coordinator.prepareLegacyImport(docA.projectId), { ok: true });
  y.journal.failWrites = new Error('quota');
  const failed = await k.coordinator.importLegacyDraft('old text', docA);
  assert.equal(failed.kind, 'protection-failed');
  assert.equal(k.coordinator.readSession()?.markdown, 'base', 'the previous text is put back');
  m.coordinator.actor.stop();
  n.coordinator.actor.stop();
  k.coordinator.actor.stop();
});

test('an old Draft import cannot be prepared over unsent text or an unsynchronised editor', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base unsent');
  await w.flush();
  const unsettled = await m.coordinator.prepareLegacyImport(docA.projectId);
  assert.deepEqual(unsettled, { ok: false, reason: 'unsettled' });
  assert.equal((await m.coordinator.prepareLegacyImport('other-project')).ok, false);
  m.coordinator.actor.stop();
});

test('an old Draft import refused during a composition says why, so the view can show it', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.view.composing = true;
  assert.deepEqual(await m.coordinator.prepareLegacyImport(docA.projectId), {
    ok: false,
    reason: 'not-protected',
    blocked: 'ime-composing',
  });
  m.coordinator.actor.stop();
});

test('requests that still fail while the session is blocked do not start another reconfirmation', async () => {
  const { m, stop, call, counts } = authLossWorld();
  await m.open(docA);
  await call(401);
  await call(401);
  await call(401);
  assert.deepEqual(counts(), { blocks: 1, reconfirmations: 1 });
  stop();
  m.coordinator.actor.stop();
});

test('a document selection cannot carry its protection across session loss and resumption', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const selecting = m.select(docB);
  m.coordinator.setSessionBlocked(true);
  m.coordinator.setSessionBlocked(false);
  const result = await selecting;
  assert.equal(result.opened, false);
  assert.equal(result.current, false);
  assert.deepEqual(w.reads, [docA.documentId]);
  m.coordinator.actor.stop();
});

test('a project switch whose protection finishes after the session was lost protects the text but does not leave the document', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base typed');
  await w.flush();
  const gateWrite = deferred<void>();
  const put = w.journal.putPersistenceDraft.bind(w.journal);
  w.journal.putPersistenceDraft = async entry => {
    await gateWrite.promise;
    return put(entry);
  };
  m.type('base typed more');
  const switching = m.coordinator.transitionTo({
    intent: m.coordinator.beginSelection(),
    selection: { projectId: 'project-2', documentId: '' },
  });
  await w.flush();
  m.coordinator.setSessionBlocked(true);
  gateWrite.resolve();
  const result = await switching;
  assert.equal(result.transitioned, false, 'protection succeeded, but the transition is not granted to a blocked session');
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a');
  assert.equal(w.journal.draft(docA)?.markdown, 'base typed more', 'protecting the draft is still allowed while the session is blocked');
  assert.deepEqual(m.coordinator.selection(), { projectId: 'project-1', documentId: 'doc-a' });
  m.coordinator.actor.stop();
});

test('a project switch is not granted after the coordinator was disposed or a newer selection began while protecting', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  m.type('base typed');
  const disposing = m.coordinator.transitionTo({
    intent: m.coordinator.beginSelection(),
    selection: { projectId: 'project-2', documentId: '' },
  });
  m.coordinator.dispose();
  assert.equal((await disposing).transitioned, false);
  const x = world();
  const n = x.mount();
  await n.open(docA);
  n.type('base typed');
  const first = n.coordinator.transitionTo({
    intent: n.coordinator.beginSelection(),
    selection: { projectId: 'project-2', documentId: '' },
  });
  n.coordinator.beginSelection();
  assert.equal((await first).transitioned, false);
  n.coordinator.actor.stop();
});

test('a guard or read from before the loss stays dead after the same author resumes', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const guard = m.coordinator.capture();
  const slowB = gate(w, 'doc-b');
  const selecting = m.select(docB);
  await w.flush();
  m.coordinator.setSessionBlocked(true);
  m.coordinator.setSessionBlocked(false);
  assert.equal(guard.isCurrent(), false, 'resuming does not revive what was asked before the loss');
  assert.equal(m.coordinator.capture().isCurrent(), true, 'a guard captured after the resume is valid');
  slowB.resolve();
  const result = await selecting;
  assert.equal(result.opened, false, 'a read that arrives after the resume is not applied');
  assert.equal(m.coordinator.readSession()?.document.id, 'doc-a');
  m.coordinator.actor.stop();
});

test('a 401 answered to a request sent before the session was confirmed again is not a new loss', async () => {
  let losses = 0;
  const { stop, m } = (() => {
    const w = world();
    const mounted = w.mount();
    return {
      stop: receiveSessionInvalidation({
        coordinator: () => mounted.coordinator,
        reconfirming: () => false,
        block: () => {
          losses += 1;
        },
        reconfirm: () => undefined,
      }),
      m: mounted,
    };
  })();
  const slow = deferred<Response>();
  const pending = requestApi(
    (value): value is unknown => true,
    '/api/projects',
    {},
    { auth: 'api' },
    (async () => slow.promise) as never,
  ).catch(() => undefined);
  markApiSessionConfirmed();
  slow.resolve(new Response(JSON.stringify({ error: 'no' }), { status: 401 }));
  await pending;
  assert.equal(losses, 0, 'the request was sent under the previous authentication');
  await requestApi(
    (value): value is unknown => true,
    '/api/projects',
    {},
    { auth: 'api' },
    (async () => new Response('{}', { status: 401 })) as never,
  ).catch(() => undefined);
  assert.equal(losses, 1, 'a request sent after the confirmation is a loss');
  stop();
  m.coordinator.actor.stop();
});

test('a revalidation started before a save cannot turn the previous head into a conflict with new typing', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const slow = gate(w, docA.documentId);
  const checking = m.coordinator.revalidateOpenDocument(new AbortController().signal);
  m.type('base saved');
  await w.flush();
  m.clock.increment(AUTOSAVE_MS);
  await w.flush();
  w.apiCalls[0]?.result.resolve('ok');
  await w.flush();
  assert.notEqual(m.coordinator.readSession()?.revision.id, 'rev-1');
  m.type('base saved more');
  slow.resolve();
  assert.equal((await checking).kind, 'dropped');
  assert.equal(m.coordinator.readProjection().conflictRevisionId, undefined);
  m.coordinator.actor.stop();
});

test('revalidation of the open document: an unchanged head is quiet, a moved head over clean text asks for a re-read, and over unsent text it is held as a conflict', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  const signal = new AbortController().signal;
  assert.deepEqual(await m.coordinator.revalidateOpenDocument(signal), { kind: 'unchanged' });

  w.heads.set(documentKey(docA), { id: 'rev-remote-1', markdown: 'remote 1' });
  assert.deepEqual(await m.coordinator.revalidateOpenDocument(signal), { kind: 'head-moved' });
  assert.equal(m.coordinator.readSession()?.revision.id, 'rev-1', 'the caller reads the document again; revalidation changes no text');

  m.type('base typed');
  w.heads.set(documentKey(docA), { id: 'rev-remote-2', markdown: 'remote 2' });
  assert.deepEqual(await m.coordinator.revalidateOpenDocument(signal), { kind: 'conflict' });
  assert.equal(m.coordinator.readSession()?.remoteHead?.id, 'rev-remote-2');
  assert.equal(m.coordinator.readSession()?.markdown, 'base typed', 'unsent text is kept');
  m.coordinator.actor.stop();
});

test('a revalidation answer is dropped when the selection intent, the signal or the document session changed while it was read', async () => {
  const w = world();
  const m = w.mount();
  await m.open(docA);
  w.heads.set(documentKey(docA), { id: 'rev-remote-1', markdown: 'remote 1' });

  // A newer selection began while the head was read: the answer is not applied, observed or held.
  const gateIntent = gate(w, 'doc-a');
  const pendingIntent = m.coordinator.revalidateOpenDocument(new AbortController().signal);
  m.coordinator.beginSelection();
  gateIntent.resolve();
  assert.deepEqual(await pendingIntent, { kind: 'dropped' });
  assert.equal(m.coordinator.readSession()?.remoteHead ?? null, null, 'a superseded answer holds no remote head');
  assert.equal(m.coordinator.readProjection().conflictRevisionId, undefined, 'the machine was told nothing');
  assert.equal(m.coordinator.readSession()?.revision.id, 'rev-1');

  const aborted = new AbortController();
  const gateA = gate(w, 'doc-a');
  const pendingAbort = m.coordinator.revalidateOpenDocument(aborted.signal);
  aborted.abort();
  gateA.resolve();
  assert.deepEqual(await pendingAbort, { kind: 'dropped' });

  const gateB = gate(w, 'doc-a');
  const pendingClose = m.coordinator.revalidateOpenDocument(new AbortController().signal);
  m.coordinator.closeDocument();
  gateB.resolve();
  assert.deepEqual(await pendingClose, { kind: 'dropped' }, 'a closed session receives no answer');
  assert.deepEqual(await m.coordinator.revalidateOpenDocument(new AbortController().signal), { kind: 'dropped' }, 'nothing is open');
  m.coordinator.actor.stop();
});

for (const phase of ['before import', 'during editor settlement']) {
  test(`a resumed session refuses an old Draft prepared before session loss (${phase})`, async () => {
    const w = world();
    const m = w.mount();
    await m.open(docA);
    assert.deepEqual(await m.coordinator.prepareLegacyImport(docA.projectId), { ok: true });
    const start = () => m.coordinator.importLegacyDraft('old text', docA);
    const pending = phase === 'before import' ? undefined : start();
    m.coordinator.setSessionBlocked(true);
    m.coordinator.setSessionBlocked(false);
    assert.equal((await (pending ?? start())).kind, 'changed-after-preview');
    assert.equal(m.coordinator.readSession()?.markdown, 'base');
    assert.equal(m.coordinator.readProjection().exclusive, null);
    m.coordinator.actor.stop();
  });
}
