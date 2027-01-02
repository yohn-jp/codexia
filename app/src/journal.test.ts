import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChangeOperation } from '@codexia/contracts';
import { documentKey, JournalError, journalEntryKey, projectKey } from './storage/journal';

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
  assert.throws(() => projectKey(''), JournalError);
  assert.notEqual(projectKey(projectId), projectKey('project-2'));
  assert.notEqual(documentKey(projectId, 'a'), documentKey('project-2', 'a'));
  assert.notEqual(documentKey(projectId, 'a'), documentKey(projectId, 'b'));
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
    assert.throws(() => assertApplicationReceipt(invalid, op), JournalError);
});

/** Just enough IndexedDB for one proposal store: requests settle on a later turn, then the transaction completes. */
