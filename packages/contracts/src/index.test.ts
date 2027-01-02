import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertChangeOperation,
  type ChangeOperation,
  createDocumentSource,
  nextOrderKey,
  SNAPSHOT_READ_MANY_LIMIT,
  type SnapshotReader,
  snapshotKey,
  snapshotScopeRevision,
} from './index.js';
import { NARRATIVE_SOURCE_JSON_BYTES, narrativeChangeSetSchema } from './narrative-change-set.js';

test('new decimal order keys sort after padded, unpadded, and reordered siblings', () => {
  const first = nextOrderKey([]);
  assert.match(first, /^\d+$/u);
  for (const existing of [[first], ['0000000009'], ['9'], ['0000000001', '0000000000'], ['0000000000', '0000000009']]) {
    const next = nextOrderKey(existing);
    assert.match(next, /^\d+$/u);
    for (const key of existing) assert.ok(next > key, `${next} must sort after ${key} as text`);
    assert.equal(nextOrderKey([...existing].reverse()), next, 'sibling enumeration order does not change the new key');
  }
});

const operation: ChangeOperation = {
  id: 'op-1',
  generation: 2,
  projectId: '12',
  baseProjectVersion: 11,
  effect: 'manuscript',
  reads: [],
  writes: [{ path: 'manuscripts/一.md', revision: null, content: '日本語' }],
  message: 'Write scene',
};
test('a saved operation retains its exact identity and Unicode write during validation', () => {
  const recovered: unknown = JSON.parse(`{
    "id": "offline-save-42",
    "generation": 7,
    "projectId": "archive-work",
    "baseProjectVersion": 15,
    "effect": "manuscript",
    "reads": [],
    "writes": [{"path":"manuscript/序章.md","revision":null,"content":"前文 😀"}],
    "message": "Recover an earlier save"
  }`);
  assertChangeOperation(recovered);
  assert.deepEqual(
    {
      id: recovered.id,
      generation: recovered.generation,
      projectId: recovered.projectId,
      baseProjectVersion: recovered.baseProjectVersion,
    },
    { id: 'offline-save-42', generation: 7, projectId: 'archive-work', baseProjectVersion: 15 },
  );
  assert.deepEqual(recovered.writes, [{ path: 'manuscript/序章.md', revision: null, content: '前文 😀' }]);
  assert.throws(() => assertChangeOperation({ ...recovered, generation: '7' }), { name: 'ContractError' });
  assert.throws(() => assertChangeOperation({ ...recovered, generation: 2 ** 31 }), { name: 'ContractError' });
  assert.throws(() => assertChangeOperation({ ...recovered, baseProjectVersion: undefined }), { name: 'ContractError' });
});

test('snapshot keys bind project and version independently', () => {
  const key = snapshotKey({ projectId: 'archive-work', projectVersion: 15 });
  assert.equal(snapshotKey({ projectVersion: 15, projectId: 'archive-work' }), key);
  assert.notEqual(snapshotKey({ projectId: 'archive-work', projectVersion: 16 }), key);
  assert.notEqual(snapshotKey({ projectId: 'another-work', projectVersion: 15 }), key);
});

test('untrusted recovery rejects traversal, duplicate writes and missing preconditions', () => {
  for (const path of ['../secret', '/absolute', 'x/.GIT/config', 'x\\y', 'x//y']) {
    assert.throws(() => assertChangeOperation({ ...operation, writes: [{ ...operation.writes[0], path }] }));
  }
  assert.throws(() => assertChangeOperation({ ...operation, writes: [...operation.writes, ...operation.writes] }));
  assert.throws(() => assertChangeOperation({ ...operation, writes: [{ path: 'x', content: 'x' }] }));
});

test('exact manuscript changes validate ordered UTF-16 ranges and remain optional for legacy operations', () => {
  const [firstWrite] = operation.writes;
  assert.ok(firstWrite);
  const ranged = { ...operation, writes: [{ ...firstWrite, textChanges: [{ fromUtf16: 1, toUtf16: 3, insert: '日本語' }] }] };
  assert.doesNotThrow(() => assertChangeOperation(ranged));
  assert.doesNotThrow(() => assertChangeOperation(operation), 'legacy full-document operations remain valid');
  for (const textChanges of [
    [{ fromUtf16: -1, toUtf16: 0, insert: 'x' }],
    [{ fromUtf16: 3, toUtf16: 2, insert: 'x' }],
    [
      { fromUtf16: 0, toUtf16: 2, insert: 'x' },
      { fromUtf16: 1, toUtf16: 1, insert: 'y' },
    ],
    [{ fromUtf16: 0.5, toUtf16: 1, insert: 'x' }],
  ]) {
    assert.throws(() => assertChangeOperation({ ...operation, writes: [{ ...firstWrite, textChanges }] }));
  }
  assert.throws(() =>
    assertChangeOperation({
      ...operation,
      effect: 'metadata',
      writes: [{ ...firstWrite, textChanges: [{ fromUtf16: 0, toUtf16: 0, insert: 'x' }] }],
    }),
  );
});

test('document-set preconditions bind exact canonical hierarchy membership', () => {
  const set = { kind: 'scene' as const, parentId: 'chapter-id', documentIds: ['scene-a', 'scene-b'] };
  assert.doesNotThrow(() => assertChangeOperation({ ...operation, readDocumentSets: [set] }));
  assert.throws(() => assertChangeOperation({ ...operation, readDocumentSets: [{ ...set, documentIds: ['scene-a', 'scene-a'] }] }));
  assert.throws(() => assertChangeOperation({ ...operation, readDocumentSets: [{ ...set, parentId: '' }] }));
});

test('scope guards bind unseen insertions, deletions and file revisions independent of listing order', async () => {
  const files = new Map([
    ['bible/a.yaml', 'a'.repeat(64)],
    ['bible/b.yaml', 'b'.repeat(64)],
  ]);
  let reverse = false;
  const reader: SnapshotReader = {
    snapshot: { projectId: operation.projectId, projectVersion: operation.baseProjectVersion },
    async list() {
      const paths = [...files.keys()];
      return reverse ? paths.reverse() : paths;
    },
    async read(path) {
      const revision = files.get(path);
      return revision ? { content: '', revision } : null;
    },
  };
  const initial = await snapshotScopeRevision(reader, 'bible');
  const hashOnly: SnapshotReader = {
    ...reader,
    async list() {
      assert.fail('Hash-only scope enumeration should use its revision list');
    },
    async read() {
      assert.fail('A hash-only scope should not read manuscript contents');
    },
    async listRevisions() {
      return [...files].reverse().map(([path, revision]) => ({ path, revision }));
    },
  };
  assert.equal(await snapshotScopeRevision(hashOnly, 'bible'), initial);
  for (const path of ['manuscript/outside.md', 'bible/../outside.md']) {
    await assert.rejects(
      snapshotScopeRevision(
        {
          ...hashOnly,
          async listRevisions() {
            return [{ path, revision: 'a'.repeat(64) }];
          },
        },
        'bible',
      ),
    );
  }
  await assert.rejects(
    snapshotScopeRevision(
      {
        ...hashOnly,
        async listRevisions() {
          return [{ path: 'bible/a.yaml', revision: null }];
        },
      },
      'bible',
    ),
  );
  reverse = true;
  assert.equal(await snapshotScopeRevision(reader, 'bible'), initial);
  files.set('bible/new.yaml', 'c'.repeat(64));
  assert.notEqual(await snapshotScopeRevision(reader, 'bible'), initial);
  files.delete('bible/new.yaml');
  files.set('bible/a.yaml', 'd'.repeat(64));
  assert.notEqual(await snapshotScopeRevision(reader, 'bible'), initial);
  files.delete('bible/a.yaml');
  assert.notEqual(await snapshotScopeRevision(reader, 'bible'), initial);
  assert.doesNotThrow(() => assertChangeOperation({ ...operation, readScopes: [{ prefix: 'bible', revision: initial }] }));
  for (const readScopes of [
    [{ prefix: '../secret', revision: initial }],
    [{ prefix: 'bible', revision: null }],
    [
      { prefix: 'bible', revision: initial },
      { prefix: 'bible', revision: initial },
    ],
  ]) {
    assert.throws(() => assertChangeOperation({ ...operation, readScopes }));
  }
  await assert.rejects(
    snapshotScopeRevision(
      {
        ...reader,
        async list() {
          return ['manuscript/outside.md'];
        },
      },
      'bible',
    ),
  );
});

test('document source keeps snapshot paths, uses revision metadata, and reports scoped deltas', async () => {
  const snapshot = { projectId: operation.projectId, projectVersion: operation.baseProjectVersion };
  const files = new Map([
    ['manuscript/scene.md', { content: 'Scene text', revision: 'a'.repeat(64) }],
    ['manuscript/removed.md', { content: 'Old text', revision: 'b'.repeat(64) }],
    ['meta/other.md', { content: 'Outside scope', revision: 'c'.repeat(64) }],
  ]);
  const calls: string[] = [];
  const reader: SnapshotReader = {
    snapshot,
    async list(prefix) {
      calls.push(`list:${prefix}`);
      return [...files.keys()].filter(path => !prefix || path === prefix || path.startsWith(`${prefix}/`)).reverse();
    },
    async listRevisions(prefix) {
      calls.push(`revisions:${prefix}`);
      return [...files.entries()]
        .filter(([path]) => !prefix || path === prefix || path.startsWith(`${prefix}/`))
        .map(([path, file]) => ({ path, revision: file.revision }));
    },
    async read(path) {
      calls.push(`read:${path}`);
      return files.get(path) ?? null;
    },
  };
  const source = createDocumentSource(reader);
  assert.equal(source.version, 1);
  assert.deepEqual(source.snapshot, snapshot);
  assert.deepEqual(await source.enumerate('manuscript'), [
    { path: 'manuscript/removed.md', revision: 'b'.repeat(64) },
    { path: 'manuscript/scene.md', revision: 'a'.repeat(64) },
  ]);
  assert.deepEqual(calls, ['revisions:manuscript'], 'metadata-backed enumeration does not read document contents');
  assert.deepEqual(await source.readMany(['manuscript/scene.md']), [
    { path: 'manuscript/scene.md', content: 'Scene text', revision: 'a'.repeat(64) },
  ]);

  files.set('manuscript/scene.md', { content: 'Updated text', revision: 'd'.repeat(64) });
  files.delete('manuscript/removed.md');
  files.set('manuscript/new.md', { content: 'New text', revision: 'e'.repeat(64) });
  const delta = await source.changes(
    [
      { path: 'manuscript/scene.md', revision: 'a'.repeat(64) },
      { path: 'manuscript/removed.md', revision: 'b'.repeat(64) },
      { path: 'manuscript/new.md', revision: null },
      { path: 'meta/other.md', revision: 'c'.repeat(64) },
    ],
    'manuscript',
  );
  assert.deepEqual(delta, {
    upserted: [
      { path: 'manuscript/new.md', revision: 'e'.repeat(64) },
      { path: 'manuscript/scene.md', revision: 'd'.repeat(64) },
    ],
    removed: ['manuscript/removed.md'],
  });
});

test('document source rejects unsafe and out-of-scope snapshot paths', async () => {
  const reader: SnapshotReader = {
    snapshot: { projectId: operation.projectId, projectVersion: operation.baseProjectVersion },
    async list() {
      return ['manuscript/../secret.md'];
    },
    async read() {
      return { content: '', revision: 'a'.repeat(64) };
    },
  };
  const source = createDocumentSource(reader);
  await assert.rejects(source.enumerate('manuscript'));
  await assert.rejects(source.readMany(['.git/config']));

  const outsideReader: SnapshotReader = {
    ...reader,
    async listRevisions() {
      return [{ path: 'meta/other.md', revision: 'a'.repeat(64) }];
    },
  };
  await assert.rejects(createDocumentSource(outsideReader).enumerate('manuscript'));
});

test('document source uses bounded native body batches in input order', async () => {
  const paths = Array.from({ length: SNAPSHOT_READ_MANY_LIMIT + 1 }, (_, index) => `documents/${index}.md`).reverse();
  const sizes: number[] = [];
  const reader: SnapshotReader = {
    snapshot: { projectId: operation.projectId, projectVersion: operation.baseProjectVersion },
    async list() {
      return paths;
    },
    async read() {
      assert.fail('Native batching must not open individual reads');
    },
    async readMany(batch) {
      sizes.push(batch.length);
      return batch.map(path => ({ content: path, revision: 'a'.repeat(64) }));
    },
  };
  assert.deepEqual(
    (await createDocumentSource(reader).readMany(paths)).map(({ path, content }) => [path, content]),
    paths.map(path => [path, path]),
  );
  assert.deepEqual(sizes, [SNAPSHOT_READ_MANY_LIMIT, 1]);
  await assert.rejects(
    createDocumentSource({
      ...reader,
      async readMany() {
        return [];
      },
    }).readMany(paths.slice(0, 1)),
  );
});

test('vocabulary limits count Unicode code points', async () => {
  const { vocabularyExpression, vocabularyMemo } = await import('./vocabulary.js');
  assert.equal(vocabularyExpression.safeParse('𠮷'.repeat(1000)).success, true);
  assert.equal(vocabularyExpression.safeParse('𠮷'.repeat(1001)).success, false);
  assert.equal(vocabularyMemo.safeParse('😀'.repeat(2000)).success, true);
  assert.equal(vocabularyMemo.safeParse('😀'.repeat(2001)).success, false);
});

test('narrative source limit counts the UTF-8 bytes of the whole source JSON', () => {
  const source = (notes: string[]) => ({
    schemaVersion: 1,
    id: 'ncs-bytes',
    projectId: 'project',
    goal: '𠮷の"引用"\n\\',
    status: 'proposed',
    assessment: { confidence: 0.8, risk: 'low' },
    operations: [
      {
        id: 'update',
        kind: 'entity.update',
        precondition: { kind: 'revision', value: 'r1' },
        target: { entityId: 'hero' },
        changes: { name: '名前', notes },
        evidenceIds: [],
        assessment: { confidence: 0.8, risk: 'low' },
      },
    ],
    evidence: [],
    diagnostics: { before: null, after: null },
  });
  const filled = (bytes: number) => {
    const notes = Array.from({ length: 10 }, () => 'a'.repeat(99_000));
    const used = Buffer.byteLength(JSON.stringify(source([...notes, ''])), 'utf8');
    return source([...notes, 'a'.repeat(bytes - used)]);
  };
  for (const [bytes, accepted] of [
    [NARRATIVE_SOURCE_JSON_BYTES - 1, true],
    [NARRATIVE_SOURCE_JSON_BYTES, true],
    [NARRATIVE_SOURCE_JSON_BYTES + 1, false],
  ] as const) {
    const input = filled(bytes);
    assert.equal(Buffer.byteLength(JSON.stringify(input), 'utf8'), bytes);
    assert.equal(narrativeChangeSetSchema.safeParse(input).success, accepted);
  }
});
