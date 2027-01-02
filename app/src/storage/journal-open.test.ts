import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { BrowserJournal, documentKey, type JournalEntry, JournalError, journaledOperation, projectKey } from './journal';

type Handler = (() => void) | null;

/** A deterministic IDBOpenDBRequest whose outcome the test drives by hand. */
class FakeDatabase {
  closed = false;
  onversionchange: Handler = null;
  onclose: Handler = null;
  close() {
    this.closed = true;
  }
}
class FakeRequest {
  constructor(readonly version: number) {}
  onblocked: Handler = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
  result = new FakeDatabase();
  error = null;
}

const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
const requests: FakeRequest[] = [];
function install() {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open: (_name: string, version: number) => {
        const request = new FakeRequest(version);
        requests.push(request);
        return request;
      },
    },
  });
}
function firstRequest(): FakeRequest {
  const request = requests[0];
  if (!request) throw new Error('indexedDB.open was not called');
  return request;
}
afterEach(() => {
  requests.length = 0;
  if (original) Object.defineProperty(globalThis, 'indexedDB', original);
  else delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

test('old tab held: blocked is reported, then release adopts the connection', async () => {
  install();
  let blocked = 0;
  const opened = BrowserJournal.open({
    onBlocked: () => {
      blocked += 1;
    },
  });
  const request = firstRequest();
  request.onblocked?.();
  assert.equal(blocked, 1);
  request.onsuccess?.();
  const journal = await opened;
  assert.equal(request.onblocked, null);
  assert.equal(journal.closedByHost, false);
  journal.close();
  assert.equal(request.result.closed, true);
});

test('abandoned open: a late success is closed and never adopted, with no blocked callback', async () => {
  install();
  const abort = new AbortController();
  let blocked = 0;
  const opened = BrowserJournal.open({
    signal: abort.signal,
    onBlocked: () => {
      blocked += 1;
    },
  });
  const request = firstRequest();
  abort.abort();
  request.onblocked?.();
  request.onsuccess?.();
  await assert.rejects(opened);
  assert.equal(blocked, 0);
  assert.equal(request.result.closed, true);
});

test('versionchange closes the connection once and notifies the owner', async () => {
  install();
  let closed = 0;
  const opened = BrowserJournal.open({
    onClosed: () => {
      closed += 1;
    },
  });
  const request = firstRequest();
  request.onsuccess?.();
  const journal = await opened;
  const database = request.result;
  database.onversionchange?.();
  assert.equal(database.closed, true);
  assert.equal(journal.closedByHost, true);
  assert.equal(closed, 1);
  assert.equal(database.onversionchange, null);
  assert.equal(database.onclose, null);
});

test('closing the journal ourselves does not report a host close', async () => {
  install();
  let closed = 0;
  const opened = BrowserJournal.open({
    onClosed: () => {
      closed += 1;
    },
  });
  const request = firstRequest();
  request.onsuccess?.();
  const journal = await opened;
  journal.close();
  assert.equal(request.result.onclose, null);
  assert.equal(closed, 0);
});

test('draft cleanup preserves an operation bound by another tab even when generation and text match', async () => {
  install();
  const opened = BrowserJournal.open();
  const request = firstRequest();
  request.onsuccess?.();
  const journal = await opened;
  const content = { baseRevisionId: 'r', baseMarkdown: 'a', markdown: 'ab' };
  const read = { result: { ...content, generation: 1, pendingSave: { idempotencyKey: 'save-1' } }, onsuccess: null as Handler };
  let deleted = false;
  const transaction = {
    oncomplete: null as Handler,
    objectStore: () => ({
      get: () => read,
      delete: () => {
        deleted = true;
      },
    }),
  };
  Object.assign(request.result, { transaction: () => transaction });
  const removing = journal.removePersistenceDraft('p', 'd', 'author', 1, content);
  read.onsuccess?.();
  await Promise.resolve();
  transaction.oncomplete?.();
  assert.equal(await removing, false);
  assert.equal(deleted, false);
  journal.close();
});

test('journal retries and state changes use the exact normalized operation identity', async () => {
  install();
  const opened = BrowserJournal.open();
  const request = firstRequest();
  request.onsuccess?.();
  const journal = await opened;
  const entry: JournalEntry = {
    version: 1,
    key: '',
    projectKey: projectKey('p'),
    documentKey: documentKey('p', 'a.md'),
    authorScope: 'author',
    projectId: 'p',
    documentPath: 'a.md',
    sceneId: 'a',
    snapshot: { projectId: 'p', projectVersion: 1 },
    text: 'draft',
    baseText: '',
    state: 'draft',
    updatedAt: 0,
    operation: {
      id: 'op',
      generation: 1,
      projectId: 'p',
      baseProjectVersion: 1,
      effect: 'manuscript',
      reads: [],
      readDocumentSets: [{ kind: 'scene', parentId: 'chapter', documentIds: ['v2', 'v1'] }],
      writes: [{ path: 'a.md', revision: null, content: 'draft' }],
      message: 'draft',
    },
  };
  let stored = entry;
  let writes = 0;
  Object.assign(request.result, {
    transaction: () => {
      const read = { result: stored, onsuccess: null as Handler };
      const transaction = {
        oncomplete: null as Handler,
        objectStore: () => ({
          get: () => {
            setImmediate(() => {
              read.onsuccess?.();
              setImmediate(() => transaction.oncomplete?.());
            });
            return read;
          },
          put: (value: JournalEntry) => {
            stored = value;
            writes += 1;
          },
        }),
      };
      return transaction;
    },
  });
  const reordered = {
    ...entry,
    operation: { ...entry.operation, readDocumentSets: [{ kind: 'scene' as const, parentId: 'chapter', documentIds: ['v1', 'v2'] }] },
  };
  assert.equal(journaledOperation([stored], reordered.operation), stored);
  await journal.put(reordered);
  assert.equal(writes, 0);
  assert.equal((await journal.updateState(reordered, 'applying')).state, 'applying');
  assert.equal(writes, 1);
  const changed = { ...reordered, operation: { ...reordered.operation, writes: [{ path: 'a.md', revision: null, content: 'different' }] } };
  await assert.rejects(journal.put(changed), JournalError);
  await assert.rejects(journal.updateState(changed, 'applied'), JournalError);
  assert.equal(writes, 1);
  assert.deepEqual(stored.operation, entry.operation);
  journal.close();
});
