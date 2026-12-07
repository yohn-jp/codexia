import assert from 'node:assert/strict';
import test from 'node:test';
import { assertChangeOperation, createDocumentSource, type SnapshotReader } from './index.js';

const rev = 'a'.repeat(64);
const base = {
  id: 'op-1',
  generation: 0,
  projectId: 'p',
  baseProjectVersion: 1,
  effect: 'manuscript',
  message: 'm',
  reads: [],
  writes: [{ path: 'manuscript/a.md', revision: null, content: 'x' }],
};

function rejects(overrides: Record<string, unknown>, message: string): void {
  assert.throws(() => assertChangeOperation({ ...base, ...overrides }), { name: 'ContractError', message });
}

test('a change operation is rejected for each distinct precondition defect', () => {
  assertChangeOperation(base);
  assertChangeOperation({ ...base, readScopes: [{ prefix: 'manuscript', revision: rev }], readKnowledgeRevision: rev });
  for (const value of [
    null,
    'x',
    { ...base, id: 'bad id' },
    { ...base, writes: [] },
    { ...base, reads: 'x' },
    { ...base, effect: 'other' },
    { ...base, message: ' ' },
  ]) {
    assert.throws(() => assertChangeOperation(value), { name: 'ContractError', message: 'Invalid change operation' });
  }
  rejects({ readScopes: 'x' }, 'Invalid scope preconditions');
  rejects(
    { readScopes: Array.from({ length: 33 }, (_, index) => ({ prefix: `m${index}`, revision: rev })) },
    'Invalid scope preconditions',
  );
  rejects({ readScopes: [null] }, 'Invalid scope precondition');
  rejects({ readScopes: [{ prefix: 'manuscript', revision: 'short' }] }, 'Invalid scope revision');
  rejects(
    {
      readScopes: [
        { prefix: 'manuscript', revision: rev },
        { prefix: 'manuscript', revision: rev },
      ],
    },
    'Invalid scope revision',
  );
  rejects({ readKnowledgeRevision: 'short' }, 'Invalid Knowledge projection revision');
  rejects({ readKnowledgeRevision: 5 }, 'Invalid Knowledge projection revision');
  const set = { kind: 'scene', parentId: 'c1', documentIds: ['a', 'b'] };
  assertChangeOperation({ ...base, readDocumentSets: [set, { kind: 'volume', parentId: null, documentIds: [] }] });
  rejects({ readDocumentSets: 'x' }, 'Invalid document-set preconditions');
  rejects(
    { readDocumentSets: Array.from({ length: 33 }, (_, index) => ({ ...set, parentId: `c${index}` })) },
    'Invalid document-set preconditions',
  );
  for (const bad of [
    null,
    { ...set, kind: 'book' },
    { ...set, parentId: null },
    { ...set, kind: 'volume' },
    { ...set, documentIds: 'x' },
    { ...set, documentIds: [''] },
  ]) {
    rejects({ readDocumentSets: [bad] }, 'Invalid document-set precondition');
  }
  rejects({ readDocumentSets: [{ ...set, documentIds: ['a', 'a'] }] }, 'Duplicate document in document-set precondition');
  rejects({ readDocumentSets: [set, { ...set, documentIds: ['z'] }] }, 'Duplicate document-set precondition');
  rejects({ reads: [null] }, 'Invalid file precondition');
  rejects({ reads: [{ path: 'manuscript/a.md', revision: 'short' }] }, 'Invalid file revision');
  rejects({ writes: [{ path: 'manuscript/a.md', revision: null, content: 1 }] }, 'Invalid recoverable content');
  rejects({ writes: [{ path: 'manuscript/a.md', revision: null, content: 'x', encoding: 'latin1' }] }, 'Invalid encoding');
  rejects({ writes: [base.writes[0], base.writes[0]] }, 'Duplicate write path');
  rejects(
    { writes: [{ path: 'manuscript/a.md', revision: null, content: 'x'.repeat(8 * 1024 * 1024 + 1) }] },
    'Operation payload exceeds limit',
  );
});

test('manuscript text changes require ordered UTF-16 ranges for a manuscript effect', () => {
  const write = (textChanges: unknown, extra: Record<string, unknown> = {}) => ({
    path: 'manuscript/a.md',
    revision: null,
    content: 'x',
    textChanges,
    ...extra,
  });
  const ok = [
    { fromUtf16: 0, toUtf16: 1, insert: 'y' },
    { fromUtf16: 1, toUtf16: 1, insert: 'z' },
  ];
  assertChangeOperation({ ...base, writes: [write(ok)] });
  for (const bad of ['x', [], Array.from({ length: 257 }, () => ({ fromUtf16: 0, toUtf16: 0, insert: '' }))]) {
    rejects({ writes: [write(bad)] }, 'Invalid manuscript text changes');
  }
  rejects({ effect: 'metadata', writes: [write(ok)] }, 'Invalid manuscript text changes');
  rejects({ writes: [write(ok, { content: null })] }, 'Invalid manuscript text changes');
  rejects({ writes: [write(ok, { encoding: 'base64' })] }, 'Invalid manuscript text changes');
  for (const bad of [
    null,
    { fromUtf16: 0.5, toUtf16: 1, insert: '' },
    { fromUtf16: 0, toUtf16: 1.5, insert: '' },
    { fromUtf16: 2, toUtf16: 1, insert: '' },
    { fromUtf16: 0, toUtf16: 1, insert: 1 },
  ]) {
    rejects({ writes: [write([bad])] }, 'Invalid manuscript text change range');
  }
  rejects(
    {
      writes: [
        write([
          { fromUtf16: 0, toUtf16: 2, insert: '' },
          { fromUtf16: 1, toUtf16: 3, insert: '' },
        ]),
      ],
    },
    'Invalid manuscript text change range',
  );
});

const snapshot = { projectId: 'p', projectVersion: 1 };
const file = (revision: unknown = rev) => ({ content: 'c', revision }) as { content: string; revision: string };

test('document source rejects each malformed reader result with its own reason', async () => {
  const listed = (paths: string[], read: (path: string) => unknown = () => file()): SnapshotReader =>
    ({ snapshot, list: async () => paths, read: async (path: string) => read(path) }) as unknown as SnapshotReader;
  await assert.rejects(createDocumentSource(listed(['manuscript/a.md'], () => null)).enumerate('manuscript'), {
    message: 'Snapshot document is unavailable',
  });
  await assert.rejects(createDocumentSource(listed(['manuscript/a.md'], () => file('bad'))).enumerate('manuscript'), {
    message: 'Snapshot document has an invalid revision',
  });
  const revisions = (items: unknown[]): SnapshotReader =>
    ({ ...listed([]), listRevisions: async () => items }) as unknown as SnapshotReader;
  await assert.rejects(createDocumentSource(revisions([null])).enumerate('manuscript'), { message: 'Invalid snapshot document listing' });
  await assert.rejects(createDocumentSource(revisions([{ path: 'manuscript/a.md', revision: 'bad' }])).enumerate('manuscript'), {
    message: 'Snapshot document has an invalid revision',
  });
  const duplicate = { path: 'manuscript/a.md', revision: rev };
  await assert.rejects(createDocumentSource(revisions([duplicate, duplicate])).enumerate('manuscript'), {
    message: 'Snapshot document listing contains duplicate paths',
  });
  const sorted = await createDocumentSource(revisions([{ path: 'manuscript/b.md', revision: null }, duplicate])).enumerate('manuscript');
  assert.deepEqual(
    sorted.map(item => item.path),
    ['manuscript/a.md', 'manuscript/b.md'],
  );

  const reader = listed([]);
  await assert.rejects(createDocumentSource(reader).readMany(['manuscript/a.md', 'manuscript/a.md']), {
    message: 'Snapshot document read contains duplicate paths',
  });
  await assert.rejects(createDocumentSource(listed([], () => null)).readMany(['manuscript/a.md']), {
    message: 'Snapshot document is unavailable',
  });
  await assert.rejects(createDocumentSource(listed([], () => file('bad'))).readMany(['manuscript/a.md']), {
    message: 'Snapshot document has an invalid revision',
  });
  const batch = (files: unknown[]) => ({ ...reader, readMany: async () => files }) as unknown as SnapshotReader;
  await assert.rejects(createDocumentSource(batch([])).readMany(['manuscript/a.md']), { message: 'Invalid snapshot document batch' });
  await assert.rejects(createDocumentSource(batch([null])).readMany(['manuscript/a.md']), { message: 'Snapshot document is unavailable' });
  assert.deepEqual(await createDocumentSource(batch([file()])).readMany(['manuscript/a.md']), [
    { path: 'manuscript/a.md', content: 'c', revision: rev },
  ]);
});

test('document source rejects malformed previous listings but ignores entries outside the scope', async () => {
  const source = createDocumentSource({
    snapshot,
    list: async () => ['manuscript/a.md'],
    read: async () => file(),
  } as unknown as SnapshotReader);
  const previous = (items: unknown[], prefix?: string) => source.changes(items as never, prefix);
  await assert.rejects(previous([null]), { message: 'Invalid previous snapshot document' });
  await assert.rejects(previous([{ path: 'manuscript/a.md', revision: 5 }]), { message: 'Invalid previous snapshot document revision' });
  const entry = { path: 'manuscript/a.md', revision: rev };
  await assert.rejects(previous([entry, entry]), { message: 'Previous snapshot document listing contains duplicate paths' });
  const unchanged = await previous(
    [entry, { path: 'meta/other.md', revision: 'not-checked' }, { path: 'meta/other.md', revision: 'not-checked' }],
    'manuscript',
  );
  assert.deepEqual(unchanged, { upserted: [], removed: [] });
  assert.deepEqual(await previous([{ path: 'manuscript/gone.md', revision: null }]), {
    upserted: [{ path: 'manuscript/a.md', revision: rev }],
    removed: ['manuscript/gone.md'],
  });
});

test('snapshot scope revision rejects unsafe prefixes and malformed file listings', async () => {
  const { snapshotScopeRevision } = await import('./index.js');
  const reader = (files: unknown[]) =>
    ({ snapshot, list: async () => [], read: async () => null, listRevisions: async () => files }) as unknown as SnapshotReader;
  await assert.rejects(snapshotScopeRevision(reader([]), '../x'));
  await assert.rejects(snapshotScopeRevision(reader([null]), 'manuscript'), { message: 'Invalid snapshot scope listing' });
});
