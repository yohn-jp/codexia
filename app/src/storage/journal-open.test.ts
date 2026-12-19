import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { BrowserJournal } from './journal';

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
      open: () => {
        const request = new FakeRequest();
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

test('upgrade never deletes stores, so a rollback to the previous UI can still open the journal', async () => {
  install();
  const opened = BrowserJournal.open();
  const request = firstRequest();
  const stores = new Set(['pgApplications']);
  let deleted = 0;
  const store = { createIndex: () => undefined };
  Object.assign(request.result, {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => {
      stores.add(name);
      return store;
    },
    deleteObjectStore: () => {
      deleted += 1;
    },
  });
  request.onupgradeneeded?.();
  request.onsuccess?.();
  await opened;
  assert.equal(deleted, 0);
  assert.equal(stores.has('pgApplications'), true);
});
