import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChangeOperation } from '@codexia/contracts';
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

test('proposal recovery entries refuse each mismatch with its own reason', async () => {
  const { proposalOperationEntry, JournalError } = await import('./storage/journal');
  const op = { ...operation('operation-a', 1), writes: [{ path: 'a.md', revision: null, content: 'draft' }] };
  const proposal = { id: 'proposal-1', source: 'module' as const, snapshot: { projectId, projectVersion: 1 }, operations: [op] };
  const mismatch = 'The proposal operation does not match its projectId or complete payload.';
  const rejects = (action: () => unknown, message: string) =>
    assert.throws(action, (error: unknown) => error instanceof JournalError && error.message === message, message);
  rejects(() => proposalOperationEntry(projectId, '', proposal, op), 'The proposal has no author identity scope.');
  rejects(() => proposalOperationEntry('other-project', 'author-1', proposal, op), mismatch);
  rejects(
    () => proposalOperationEntry(projectId, 'author-1', { ...proposal, snapshot: { projectId: 'other-project', projectVersion: 1 } }, op),
    mismatch,
  );
  rejects(() => proposalOperationEntry(projectId, 'author-1', proposal, { ...op, baseProjectVersion: 2 }), mismatch);
  rejects(() => proposalOperationEntry(projectId, 'author-1', { ...proposal, operations: [] }, op), mismatch);
  rejects(() => proposalOperationEntry(projectId, 'author-1', proposal, { ...op, message: 'changed' }), mismatch);
  rejects(() => proposalOperationEntry('', 'author-1', proposal, op), 'The recovery record has no project identity.');
  const applied = proposalOperationEntry(projectId, 'author-1', proposal, op, 'applied', {
    operationId: op.id,
    generation: 1,
    projectVersion: 2,
    revisions: [{ path: 'a.md', revision: 'revision-2' }],
  });
  assert.equal(applied.state, 'applied');
  rejects(
    () =>
      proposalOperationEntry(projectId, 'author-1', proposal, op, 'applied', {
        operationId: op.id,
        generation: 1,
        projectVersion: 1,
        revisions: [{ path: 'a.md', revision: 'revision-2' }],
      }),
    'The application receipt does not match the exact operation and write set.',
  );
});

test('application receipt rejects each unconfirmed or ambiguous revision', async () => {
  const { assertApplicationReceipt, JournalError } = await import('./storage/journal');
  const op = {
    ...operation('operation-a', 1),
    writes: [
      { path: 'a.md', revision: null, content: 'x' },
      { path: 'b.md', revision: null, content: 'y' },
    ],
  };
  const receipt = {
    operationId: op.id,
    generation: 1,
    projectVersion: 2,
    revisions: [
      { path: 'a.md', revision: 'r1' },
      { path: 'b.md', revision: null },
    ],
  };
  assert.doesNotThrow(() => assertApplicationReceipt(receipt, op));
  const message = 'The application receipt does not match the exact operation and write set.';
  const invalid = [
    { ...receipt, operationId: 'other' },
    { ...receipt, projectVersion: 1.5 },
    { ...receipt, projectVersion: Number.NaN },
    { ...receipt, revisions: 'x' },
    { ...receipt, revisions: [receipt.revisions[0]] },
    { ...receipt, revisions: [receipt.revisions[0], receipt.revisions[0]] },
    { ...receipt, revisions: [receipt.revisions[0], { path: 'c.md', revision: 'r' }] },
    { ...receipt, revisions: [receipt.revisions[0], { path: 'b.md', revision: '' }] },
    { ...receipt, revisions: [receipt.revisions[0], { path: 'b.md', revision: 1 }] },
  ];
  for (const bad of invalid) {
    assert.throws(
      () => assertApplicationReceipt(bad as never, op),
      (error: unknown) => error instanceof JournalError && error.message === message,
    );
  }
});

test('the browser journal refuses to open without IndexedDB', async () => {
  const { BrowserJournal } = await import('./storage/journal');
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Reflect.deleteProperty(globalThis, 'indexedDB');
  try {
    await assert.rejects(BrowserJournal.open(), {
      name: 'JournalError',
      message: 'This browser does not provide IndexedDB recovery storage.',
    });
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor);
  }
});
