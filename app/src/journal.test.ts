import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChangeOperation } from '@codexia/contracts';
import type { JournalProposal } from './storage/journal';
import { documentKey, journalEntryKey, projectKey } from './storage/journal';

const projectId = 'project-1';

function operation(id: string, generation: number): ChangeOperation {
  return {
    id,
    generation,
    projectId,
    baseProjectVersion: 1,
    effect: 'manuscript',
    reads: [],
    writes: [],
    message: 'test',
  };
}

test('journal keys isolate author scopes and retain each operation generation', () => {
  const pathKey = documentKey(projectId, 'manuscript/scene.md');
  const generationOne = journalEntryKey({ documentKey: pathKey, authorScope: 'owner', operation: operation('operation-a', 1) });
  const generationTwo = journalEntryKey({ documentKey: pathKey, authorScope: 'owner', operation: operation('operation-a', 2) });
  const otherAuthor = journalEntryKey({ documentKey: pathKey, authorScope: 'guest', operation: operation('operation-a', 1) });

  assert.notEqual(generationOne, generationTwo);
  assert.notEqual(generationOne, otherAuthor);
});

test('project document keys cannot collide across projects or paths', () => {
  assert.throws(() => projectKey(''), /project identity/u);
  assert.notEqual(projectKey(projectId), projectKey('project-2'));
  assert.notEqual(documentKey(projectId, 'a'), documentKey('project-2', 'a'));
  assert.notEqual(documentKey(projectId, 'a'), documentKey(projectId, 'b'));
});

test('proposal recovery binds complete operation payload and project revision', async () => {
  const { proposalOperationEntry } = await import('./storage/journal');
  const op = { ...operation('operation-a', 1), writes: [{ path: 'a.md', revision: null, content: 'draft' }] };
  const proposal = { id: 'proposal-1', source: 'module' as const, snapshot: { projectId, projectVersion: 1 }, operations: [op] };
  const entry = proposalOperationEntry(projectId, 'author-1', proposal, op);
  assert.equal(entry.projectId, projectId);
  assert.equal(entry.authorScope, 'author-1');
  assert.throws(() => proposalOperationEntry('other-project', 'author-1', proposal, op), /match/u);
  assert.throws(() => proposalOperationEntry(projectId, '', proposal, op), /author/u);
  assert.throws(() => proposalOperationEntry(projectId, 'author-1', proposal, { ...op, baseProjectVersion: 2 }), /match/u);
  assert.throws(() => proposalOperationEntry(projectId, 'author-1', proposal, { ...op, message: 'changed payload' }), /match/u);
});

test('application receipt must confirm the exact generation, advancing project version and full write set', async () => {
  const { assertApplicationReceipt } = await import('./storage/journal');
  const op = { ...operation('operation-a', 1), writes: [{ path: 'a.md', revision: null, content: 'draft' }] };
  const receipt = { operationId: op.id, generation: 1, projectVersion: 2, revisions: [{ path: 'a.md', revision: 'revision-2' }] };
  assert.doesNotThrow(() => assertApplicationReceipt(receipt, op));
  for (const invalid of [
    { ...receipt, generation: 2 },
    { ...receipt, projectVersion: 1 },
    { ...receipt, revisions: [] },
    { ...receipt, revisions: [{ path: 'other.md', revision: 'revision-2' }] },
  ])
    assert.throws(() => assertApplicationReceipt(invalid, op), /receipt/u);
});

/** Just enough IndexedDB for one proposal store: requests settle on a later turn, then the transaction completes. */
async function memoryJournal(records: Map<string, JournalProposal>) {
  const { BrowserJournal } = await import('./storage/journal');
  const transaction = () => {
    const current: { oncomplete?: () => void; objectStore: () => unknown } = {
      objectStore: () => ({
        get: (key: string) => {
          const request: { result?: JournalProposal; onsuccess?: () => void } = {};
          setTimeout(() => {
            request.result = structuredClone(records.get(key));
            request.onsuccess?.();
            setTimeout(() => current.oncomplete?.());
          });
          return request;
        },
        put: (value: JournalProposal) => records.set(value.key, structuredClone(value)),
      }),
    };
    return current;
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const request: { result: unknown; onsuccess?: () => void } = { result: { transaction } };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open: () => request } });
  const opened = BrowserJournal.open();
  request.onsuccess?.();
  if (original) Object.defineProperty(globalThis, 'indexedDB', original);
  else delete (globalThis as { indexedDB?: unknown }).indexedDB;
  return opened;
}

test('proposal identity ignores form-only differences and rejects changed content', async () => {
  const op: ChangeOperation = {
    ...operation('operation-a', 1),
    readDocumentSets: [{ kind: 'scene', parentId: 'chapter-1', documentIds: ['scene-b', 'scene-a'] }],
    writes: [{ path: 'a.md', revision: null, content: 'draft' }],
  };
  const local = { id: 'proposal-1', source: 'author' as const, snapshot: { projectId, projectVersion: 1 }, operations: [op], evidence: [] };
  // The shape Core returns: no empty evidence and sorted document-set identities.
  const server = {
    id: local.id,
    source: local.source,
    snapshot: local.snapshot,
    operations: [{ ...op, readDocumentSets: [{ kind: 'scene' as const, parentId: 'chapter-1', documentIds: ['scene-a', 'scene-b'] }] }],
  };
  const status = {
    proposal: server,
    state: 'proposed' as const,
    approvedOperationIds: [],
    applications: [],
    appliedOperationIds: [],
    stale: false,
  };

  const records = new Map<string, JournalProposal>();
  const journal = await memoryJournal(records);
  const inserted = await journal.putProposal(projectId, 'author-1', local);
  assert.deepEqual(inserted?.proposal, server);

  // A record saved before normalization keeps its stored payload.
  const [stored] = [...records.values()];
  assert.ok(stored);
  records.set(stored.key, { ...stored, proposal: local });
  assert.equal(await journal.putProposal(projectId, 'author-1', server, status), null);
  assert.deepEqual(records.get(stored.key)?.proposal, local);
  assert.deepEqual(records.get(stored.key)?.status, status);

  const changed = { ...server, operations: server.operations.map(item => ({ ...item, message: 'changed payload' })) };
  await assert.rejects(journal.putProposal(projectId, 'author-1', changed), /reused/u);
});

test('a journal record is reused only for the reviewed operation, not another one with the same identity', async () => {
  const { approvalStarted, journaledOperation, proposalOperationEntry } = await import('./storage/journal');
  const snapshot = { projectId, projectVersion: 1 };
  const reviewed = (path: string, content: string): ChangeOperation => ({
    ...operation('fix-1', 0),
    reads: [{ path, revision: null }],
    writes: [{ path, revision: null, content }],
  });
  const first = reviewed('bible/a.yaml', 'A');
  const entry = proposalOperationEntry(
    projectId,
    'owner',
    { id: 'first', snapshot, operations: [first], source: 'author' },
    first,
    'applied',
  );

  assert.equal(journaledOperation([entry], structuredClone(first)), entry);
  assert.equal(journaledOperation([entry], reviewed('bible/b.yaml', 'B')), undefined);
  assert.equal(journaledOperation([entry], reviewed('bible/a.yaml', 'B')), undefined);
  assert.equal(approvalStarted([entry], { id: 'first', snapshot, operations: [first], source: 'author' }), true);
  assert.equal(approvalStarted([entry], { id: 'copy', snapshot, operations: [first], source: 'author' }), false);
});
