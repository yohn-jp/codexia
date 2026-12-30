import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { SnapshotReader } from '@codexia/contracts';
import { SNAPSHOT_READ_MANY_LIMIT } from '@codexia/contracts';
import type {
  AssertionId,
  DocumentId,
  EvidenceId,
  JsonObject,
  JsonValue,
  KnowledgeAliasId,
  KnowledgeNodeId,
  KnowledgeRelationId,
  Persistence,
  PersistenceReader,
  PersistenceTransaction,
  ProjectId,
} from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import YAML from 'yaml';
import { CoreStore, SNAPSHOT_PROJECTION_EPOCH } from './index.js';

function present<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for Core PostgreSQL snapshot reuse tests');
const persistence = createPostgresPersistence(connectionString);
const core = new CoreStore({ persistence });

before(() => initializeFreshPostgresSchema(connectionString));
after(() => persistence.close());

async function createProject() {
  return core.createProject({ title: `Snapshot reuse ${randomUUID()}` });
}

function countSnapshotReads(base: Persistence, afterSnapshotMiss: () => Promise<void>) {
  const counts: Record<string, number> = {
    transactions: 0,
    listDocuments: 0,
    getDocumentHeadRevisions: 0,
    getDocumentHeadRevisionHashes: 0,
    listModuleRecords: 0,
    snapshotMisses: 0,
    partReadsWhilePersisting: 0,
  };
  const instrumented = new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'read') {
        return <T>(work: (reader: PersistenceReader) => Promise<T>) =>
          target.read(reader => {
            const trackedReader = new Proxy(reader, {
              get(readerTarget, readerProperty, readerReceiver) {
                const method = Reflect.get(readerTarget, readerProperty, readerReceiver);
                if (typeof method !== 'function') return method;
                if (readerProperty === 'getModuleRecord') {
                  return async (...args: Parameters<PersistenceReader['getModuleRecord']>) => {
                    const record = await readerTarget.getModuleRecord(...args);
                    if (args[1] === 'core.authority.snapshots' && !record) {
                      counts.snapshotMisses = (counts.snapshotMisses ?? 0) + 1;
                      await afterSnapshotMiss();
                    }
                    return record;
                  };
                }
                if (
                  readerProperty === 'listDocuments' ||
                  readerProperty === 'getDocumentHeadRevisions' ||
                  readerProperty === 'getDocumentHeadRevisionHashes' ||
                  readerProperty === 'listModuleRecords'
                ) {
                  return (...args: unknown[]) => {
                    const key = String(readerProperty);
                    counts[key] = (counts[key] ?? 0) + 1;
                    return Reflect.apply(method, readerTarget, args);
                  };
                }
                return method.bind(readerTarget);
              },
            });
            return work(trackedReader);
          });
      }
      if (property === 'transaction') {
        return <T>(work: (transaction: PersistenceTransaction) => Promise<T>) => {
          counts.transactions = (counts.transactions ?? 0) + 1;
          return target.transaction(transaction =>
            work(
              new Proxy(transaction, {
                get(writer, key) {
                  if (key === 'getModuleRecords') {
                    return (...args: Parameters<PersistenceTransaction['getModuleRecords']>) => {
                      if (args[1] === 'core.authority.snapshots') {
                        counts.partReadsWhilePersisting = (counts.partReadsWhilePersisting ?? 0) + 1;
                      }
                      return writer.getModuleRecords(...args);
                    };
                  }
                  const method = Reflect.get(writer, key);
                  return typeof method === 'function' ? method.bind(writer) : method;
                },
              }),
            ),
          );
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Persistence;
  return { persistence: instrumented, counts };
}

test('current reads reuse the durable snapshot, concurrent cold builders agree, and pinned reads survive restart', async () => {
  const project = await createProject();
  let releaseMisses!: () => void;
  const bothMisses = new Promise<void>(resolve => {
    releaseMisses = resolve;
  });
  let observedMisses = 0;
  const instrumented = countSnapshotReads(persistence, async () => {
    observedMisses++;
    if (observedMisses === 2) releaseMisses();
    await bothMisses;
  });
  const store = new CoreStore({ persistence: instrumented.persistence });
  const concurrent = await Promise.all([store.readTreeSnapshot(project.id), store.readTreeSnapshot(project.id)]);
  assert.deepEqual(concurrent[0], concurrent[1]);
  assert.equal(instrumented.counts.snapshotMisses, 3);
  assert.equal(instrumented.counts.partReadsWhilePersisting, 1);
  const durable = await persistence.read(reader =>
    reader.getModuleRecord(
      project.id as ProjectId,
      'core.authority.snapshots',
      `snapshot:${present(concurrent[0]).snapshot.projectVersion}`,
    ),
  );
  assert.ok(durable);

  const beforeWarm = { ...instrumented.counts };
  assert.deepEqual(await store.readTreeSnapshot(project.id), concurrent[0]);
  assert.equal((await store.writingStatsSnapshot(project.id)).stats.totalCharCount, 0);
  for (const key of [
    'transactions',
    'listDocuments',
    'getDocumentHeadRevisions',
    'getDocumentHeadRevisionHashes',
    'listModuleRecords',
  ] as const) {
    assert.equal(instrumented.counts[key], beforeWarm[key], `warm current reads must not repeat ${key}`);
  }

  await persistence.transaction(transaction =>
    transaction.updateProject({
      projectId: project.id as ProjectId,
      expectedVersion: present(concurrent[0]).snapshot.projectVersion,
      title: 'Updated snapshot title',
    }),
  );
  const current = await store.readTreeSnapshot(project.id);
  assert.equal(current.snapshot.projectVersion, present(concurrent[0]).snapshot.projectVersion + 1);
  assert.equal(current.tree.title, 'Updated snapshot title');

  const restartedPersistence = createPostgresPersistence(connectionString);
  try {
    const restartedStore = new CoreStore({ persistence: restartedPersistence });
    assert.deepEqual(await restartedStore.readTreeSnapshot(project.id, present(concurrent[0]).snapshot), concurrent[0]);
    assert.deepEqual(await restartedStore.readTreeSnapshot(project.id), current);
  } finally {
    await restartedPersistence.close();
  }
});

test('body references avoid cold hydration and keep old and new pins readable after soft deletion and restart', async () => {
  const project = await createProject();
  const archivedMarkdown = '旧固定版 😀 \r\n';
  const currentMarkdown = '新固定版 e\u0301 😀\n';
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
  const { document, revision } = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: project.id,
      kind: 'scene',
      title: 'Pinned',
      orderKey: '1',
      markdown: archivedMarkdown,
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const path = `documents/${document.id}.md`;
  const oldProject = await persistence.read(reader => reader.getProject(project.id));
  assert.ok(oldProject);
  const old = { projectId: project.id, projectVersion: oldProject.version };
  const authority = 'core.authority.snapshots';
  const oldFiles = { [path]: { content: archivedMarkdown, encoding: 'utf8', revision: digest(archivedMarkdown), documentId: document.id } };
  const archivedRecord = await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: project.id,
      moduleId: authority,
      key: `snapshot:${old.projectVersion}`,
      expectedVersion: null,
      value: { snapshot: old, project: oldProject, documents: [document], files: oldFiles } as unknown as JsonObject,
    }),
  );
  const changed = await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: project.id,
      documentId: document.id,
      baseRevisionId: revision.id,
      changes: [{ fromUtf16: 0, toUtf16: archivedMarkdown.length, insert: currentMarkdown }],
      resultingSha256: digest(currentMarkdown),
      clientId: 'test',
      idempotencyKey: randomUUID(),
      authorId: 'author',
    }),
  );
  const tracked = countSnapshotReads(persistence, async () => {});
  const store = new CoreStore({ persistence: tracked.persistence });
  const { snapshot } = await store.readTreeSnapshot(project.id);
  const reader = await store.reader(project.id, snapshot);
  assert.deepEqual(await reader.listRevisions?.(path), [{ path, revision: digest(currentMarkdown) }]);
  assert.equal(tracked.counts.getDocumentHeadRevisionHashes, 1);
  assert.equal(tracked.counts.getDocumentHeadRevisions, 0);
  const durable = await persistence.read(source => source.getModuleRecord(project.id, authority, `snapshot:${snapshot.projectVersion}`));
  assert.ok(durable);
  const fileParts = await persistence.read(source =>
    source.getModuleRecords(project.id, authority, (durable.value.parts as { files: string[] }).files),
  );
  const files = Object.fromEntries(fileParts.flatMap(part => part.value.items as [string, JsonObject][]));
  assert.deepEqual(files[path], { documentId: document.id, revisionId: changed.revision.id, revision: digest(currentMarkdown) });

  const result = await present(reader.readMany).call(reader, [path, 'documents/unknown.md', path], 'base64');
  const body = {
    content: Buffer.from(currentMarkdown).toString('base64'),
    revision: digest(currentMarkdown),
    revisionId: changed.revision.id,
    documentKind: 'scene',
    documentOrder: 0,
  };
  assert.deepEqual(result, [body, null, body]);
  assert.equal(tracked.counts.getDocumentHeadRevisions, 1);
  await assert.rejects(present(reader.readMany).call(reader, Array(SNAPSHOT_READ_MANY_LIMIT + 1).fill(path)), {
    code: 'invalid_snapshot_batch',
  });
  await assert.rejects(present(reader.readMany).call(reader, [path, '../unsafe']), { code: 'invalid_contract' });
  assert.equal(tracked.counts.getDocumentHeadRevisions, 1);

  await persistence.transaction(tx =>
    tx.deleteDocument({
      projectId: project.id,
      documentId: document.id,
      expectedVersion: changed.document.version,
    }),
  );
  const restartedPersistence = createPostgresPersistence(connectionString);
  try {
    const restarted = new CoreStore({ persistence: restartedPersistence });
    assert.equal(await (await restarted.reader(project.id)).read(path), null);
    assert.deepEqual(await (await restarted.reader(project.id, snapshot)).read(path, 'base64'), body);
    const archived = await restarted.reader(project.id, old);
    const { revisionId: _revisionId, ...inlineBody } = body;
    assert.deepEqual(await archived.read(path, 'base64'), {
      ...inlineBody,
      content: Buffer.from(archivedMarkdown).toString('base64'),
      revision: digest(archivedMarkdown),
    });
    assert.deepEqual(
      await restartedPersistence.read(source => source.getModuleRecord(project.id, authority, `snapshot:${old.projectVersion}`)),
      archivedRecord,
    );
  } finally {
    await restartedPersistence.close();
  }
});

test('a pinned snapshot rejects missing or malformed part lists instead of returning an empty projection', async () => {
  const project = await createProject();
  const { snapshot } = await core.readTreeSnapshot(project.id);
  const moduleId = 'core.authority.snapshots';
  const key = `snapshot:${snapshot.projectVersion}`;
  const head = present(await persistence.read(reader => reader.getModuleRecord(project.id, moduleId, key)));
  const original = head.value.parts as JsonObject;
  const replaceHead = async (value: JsonObject) => {
    await persistence.transaction(async tx => {
      const current = present(await tx.getModuleRecord(project.id, moduleId, key));
      await tx.saveModuleRecord({ ...current, value, expectedVersion: current.version });
    });
    await assert.rejects(core.reader(project.id, snapshot), { code: 'snapshot_unavailable', status: 409 });
  };
  const replaceParts = (parts: JsonValue) => replaceHead({ ...head.value, parts });
  for (const field of ['files', 'documents', 'documentMappings', 'entries']) {
    const incomplete = { ...original };
    delete incomplete[field];
    await replaceParts(incomplete);
  }
  await replaceParts(null);
  await replaceParts({ ...original, documents: 'not a list' });
  await replaceParts({ ...original, files: [null] });
  const withoutKnowledge = { ...head.value };
  delete withoutKnowledge.knowledge;
  await replaceHead(withoutKnowledge);
  for (const knowledge of [null, false, []]) await replaceHead({ ...head.value, knowledge });
});

test('a later version stores only the parts that changed and earlier versions read unchanged', async () => {
  const project = await createProject();
  const authority = 'core.authority.snapshots';
  const scenes = await persistence.transaction(async tx => {
    const created: Awaited<ReturnType<typeof tx.createDocument>>[] = [];
    for (let index = 0; index < 200; index++)
      created.push(
        await tx.createDocument({
          projectId: project.id,
          kind: 'scene',
          title: `Scene ${index}`,
          orderKey: String(index).padStart(4, '0'),
          markdown: `body ${index}`,
          authorId: 'author',
          idempotencyKey: randomUUID(),
        }),
      );
    return created;
  });
  const partKeys = async () =>
    (await persistence.read(reader => reader.listModuleRecords(project.id, authority)))
      .map(record => record.key)
      .filter(key => key.startsWith('part:'));
  const first = await core.readTreeSnapshot(project.id);
  const firstParts = await partKeys();
  const { document, revision } = present(scenes[0]);
  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: project.id,
      documentId: document.id,
      baseRevisionId: revision.id,
      changes: [{ fromUtf16: 0, toUtf16: revision.markdown.length, insert: 'changed' }],
      resultingSha256: createHash('sha256').update('changed').digest('hex'),
      clientId: 'test',
      idempotencyKey: randomUUID(),
      authorId: 'author',
    }),
  );
  await core.readTreeSnapshot(project.id);
  // One file part and one document part hold the saved scene; every other part is shared.
  assert.equal((await partKeys()).length, firstParts.length + 2);
  assert.ok(firstParts.length > 4);
  const path = `documents/${document.id}.md`;
  assert.equal((await (await core.reader(project.id, first.snapshot)).read(path))?.content, 'body 0');
  assert.deepEqual(await core.readTreeSnapshot(project.id, first.snapshot), first);

  // A part whose content no longer matches its key, or has no items, is not read as the pinned version.
  const alterPart = (alter: (items: JsonValue[]) => JsonObject) =>
    persistence.transaction(async tx => {
      const moduleId = 'core.authority.snapshots';
      const head = await tx.getModuleRecord(project.id, moduleId, `snapshot:${first.snapshot.projectVersion}`);
      assert.ok(head);
      const { files } = head.value.parts as { files: string[] };
      const [part] = await tx.getModuleRecords(project.id, moduleId, files.slice(0, 1));
      assert.ok(part);
      await tx.saveModuleRecord({ ...part, value: alter(part.value.items as JsonValue[]), expectedVersion: part.version });
    });
  const readPinned = () => new CoreStore({ persistence }).readTreeSnapshot(project.id, first.snapshot);
  await alterPart(items => ({ items: items.slice(1) }));
  await assert.rejects(readPinned(), { code: 'snapshot_unavailable' });
  await alterPart(() => ({}));
  await assert.rejects(readPinned(), { code: 'snapshot_unavailable' });
});

test("project presentation reads the selected project's public title and subtitle", async () => {
  const project = await core.createProject({
    title: 'Author title',
    settings: {
      title: '  Published title  ',
      name: 'Fallback title',
      subtitle: '  Volume One ',
      internalOnly: 'Not projected',
    },
  });
  const selected = await core.reader(project.id);
  assert.deepEqual(selected.projectPresentation, { title: 'Published title', subtitle: 'Volume One' });
  assert.equal(await selected.read('meta/project.yaml'), null);

  await persistence.transaction(tx =>
    tx.updateProject({
      projectId: project.id,
      expectedVersion: project.version,
      settings: { title: null, name: '  New display title ', subtitle: '  ' },
    }),
  );
  const current = await core.reader(project.id);
  assert.deepEqual(current.projectPresentation, { title: 'New display title' });
  assert.ok(!(await current.list('')).includes('meta/project.yaml'));
  assert.deepEqual((await core.reader(project.id, selected.snapshot)).projectPresentation, {
    title: 'Published title',
    subtitle: 'Volume One',
  });
  assert.equal((await core.readTreeSnapshot(project.id)).tree.title, 'Author title');
});

test('Publishing reads approved native records at the selected version without exposing files', async () => {
  const project = await createProject();
  const key = 'share-grants';
  const oldPath = 'meta/scriptorium/modules/publishing/share-grants.jsonl';
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: project.id,
      moduleId: 'core.artifacts',
      key: oldPath,
      value: { content: 'Legacy state retained for maintenance', encoding: 'utf8' },
      expectedVersion: null,
    }),
  );
  const old = await core.reader(project.id);
  assert.equal(await old.read(oldPath), null);
  assert.equal(await core.readPublishingSnapshotRecord(project.id, old.snapshot, key), undefined);
  await assert.rejects(core.readPublishingSnapshotRecord(project.id, old.snapshot, 'unexpected'), { code: 'invalid_publishing_record' });
  const input = { key, value: { version: 1, grants: [] }, expectedVersion: null, idempotencyKey: randomUUID() };
  const submit = (snapshot = old.snapshot) => core.proposePublishingSnapshotRecord(project.id, snapshot, input, 'author');
  const reference = await submit();
  const persisted = () => persistence.read(reader => reader.getModuleRecord(project.id, 'publishing', key));
  assert.equal(await persisted(), undefined);
  const changeSet = await persistence.read(reader =>
    reader.getChangeSet(project.id, reference.id as import('@codexia/persistence-contracts').ChangeSetId),
  );
  assert.ok(changeSet);
  const apply = (version: number) =>
    persistence.transaction(tx =>
      tx.applyChangeSet({
        projectId: project.id,
        changeSetId: changeSet.id,
        expectedVersion: version,
      }),
    );
  await assert.rejects(apply(changeSet.version), { code: 'invalid_change_set_state' });
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: project.id,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    }),
  );
  const applied = await apply(approved.version);
  const current = await core.reader(project.id);
  assert.notEqual(current.snapshot.projectVersion, old.snapshot.projectVersion);
  assert.equal(await current.read(oldPath), null);
  assert.ok(!(await current.list('')).includes(oldPath));
  assert.deepEqual(await core.readPublishingSnapshotRecord(project.id, current.snapshot, key), { value: input.value, version: 1 });
  assert.equal(await core.readPublishingSnapshotRecord(project.id, old.snapshot, key), undefined);
  assert.deepEqual(await submit(current.snapshot), reference);
  assert.deepEqual(await apply(approved.version), { ...applied, replayed: true });
  await assert.rejects(
    core.proposePublishingSnapshotRecord(
      project.id,
      current.snapshot,
      {
        ...input,
        idempotencyKey: randomUUID(),
      },
      'author',
    ),
    { code: 'conflict' },
  );
});

test('native hierarchy creation rejects an older project version without materializing a snapshot', async () => {
  const project = await createProject();
  await persistence.transaction(tx =>
    tx.updateProject({
      projectId: project.id,
      expectedVersion: project.version,
      title: 'Later version',
    }),
  );
  const { snapshot } = await core.observe(project.id);
  const input = { kind: 'volume', id: 'v', title: '新巻' } as const;
  const options = { actorId: 'author', idempotencyKey: randomUUID() };
  await assert.rejects(core.proposeHierarchyCreate(project.id, input, { ...options, projectVersion: project.version }), {
    code: 'conflict',
  });
  const proposed = await core.proposeHierarchyCreate(project.id, input, { ...options, projectVersion: snapshot.projectVersion });
  assert.equal(proposed.changeSet.status, 'proposed');
  assert.equal(
    await persistence.read(reader => reader.getModuleRecord(project.id, 'core.authority.snapshots', `snapshot:${snapshot.projectVersion}`)),
    undefined,
  );
});

test('every persisted snapshot dependency advances the project version, while authority records do not', async () => {
  const project = await createProject();
  let currentVersion = project.version;
  const commitDependency = async <T>(write: (transaction: PersistenceTransaction) => Promise<T>): Promise<T> => {
    const result = await persistence.transaction(write);
    const savedProject = await persistence.read(reader => reader.getProject(project.id as ProjectId));
    assert.equal(savedProject?.version, currentVersion + 1);
    currentVersion = present(savedProject).version;
    const snapshot = await core.reader(project.id);
    assert.equal(snapshot.snapshot.projectVersion, currentVersion);
    assert.equal(
      (await persistence.read(reader => reader.getProject(project.id as ProjectId)))?.version,
      currentVersion,
      'saving the immutable snapshot must not advance the content version',
    );
    return result;
  };
  const createDocument = (
    transaction: PersistenceTransaction,
    kind: string,
    parentId: DocumentId | null,
    title: string,
    markdown: string,
  ) =>
    transaction.createDocument({
      projectId: project.id as ProjectId,
      kind,
      parentId,
      title,
      orderKey: '0000000001',
      markdown,
      authorId: 'synthetic-author',
      idempotencyKey: randomUUID(),
    });

  const volume = await commitDependency(transaction => createDocument(transaction, 'volume', null, 'Volume', ''));
  const chapter = await commitDependency(transaction => createDocument(transaction, 'chapter', volume.document.id, 'Chapter', ''));
  const scene = await commitDependency(transaction => createDocument(transaction, 'scene', chapter.document.id, 'Scene', '東京 😀\n'));

  await commitDependency(transaction =>
    transaction.updateProject({
      projectId: project.id as ProjectId,
      expectedVersion: currentVersion,
      title: 'Changed project metadata',
    }),
  );
  await commitDependency(transaction =>
    transaction.updateDocument({
      projectId: project.id as ProjectId,
      documentId: scene.document.id,
      expectedVersion: scene.document.version,
      title: 'Changed scene title',
    }),
  );
  const pathRecord = await commitDependency(transaction =>
    transaction.saveModuleRecord({
      projectId: project.id as ProjectId,
      moduleId: 'core.document-paths',
      key: scene.document.id,
      value: {
        metadataPath: 'plot/volumes/v1/chapters/c1/scenes/s1.yaml',
        manuscriptPath: 'manuscript/v1/c1/s1.md',
        metadata: { id: 'scene-logical' },
      },
      expectedVersion: null,
    }),
  );
  assert.equal((await (await core.reader(project.id)).read('manuscript/v1/c1/s1.md'))?.content, '東京 😀\n');
  await commitDependency(transaction =>
    transaction.saveModuleRecord({
      projectId: project.id as ProjectId,
      moduleId: 'core.document-paths',
      key: scene.document.id,
      value: {
        metadataPath: 'plot/volumes/v1/chapters/c1/scenes/s1.yaml',
        manuscriptPath: 'manuscript/v1/c1/s1.md',
        metadata: { id: 'scene-logical-updated' },
      },
      expectedVersion: pathRecord.version,
    }),
  );

  const nextMarkdown = '新しい東京 😀\n';
  const saved = await commitDependency(transaction =>
    transaction.saveDocument({
      projectId: project.id as ProjectId,
      documentId: scene.document.id,
      baseRevisionId: scene.revision.id,
      changes: [{ fromUtf16: 0, toUtf16: scene.revision.markdown.length, insert: nextMarkdown }],
      resultingSha256: createHash('sha256').update(nextMarkdown).digest('hex'),
      authorId: 'synthetic-author',
      clientId: 'snapshot-reuse-test',
      idempotencyKey: randomUUID(),
    }),
  );
  const artifactRecord = await commitDependency(transaction =>
    transaction.saveModuleRecord({
      projectId: project.id as ProjectId,
      moduleId: 'core.artifacts',
      key: 'assets/synthetic.txt',
      value: { content: 'Synthetic artifact' },
      expectedVersion: null,
    }),
  );
  assert.equal((await (await core.reader(project.id)).read('assets/synthetic.txt'))?.content, 'Synthetic artifact');
  await commitDependency(transaction =>
    transaction.saveModuleRecord({
      projectId: project.id as ProjectId,
      moduleId: 'core.artifacts',
      key: 'assets/synthetic.txt',
      value: { content: 'Updated synthetic artifact' },
      expectedVersion: artifactRecord.version,
    }),
  );

  const nodeId = randomUUID() as KnowledgeNodeId;
  const otherNodeId = randomUUID() as KnowledgeNodeId;
  const node = await commitDependency(transaction =>
    transaction.saveKnowledgeNode({
      projectId: project.id as ProjectId,
      id: nodeId,
      type: 'lore',
      name: 'Synthetic node',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  await commitDependency(transaction =>
    transaction.saveKnowledgeNode({
      projectId: project.id as ProjectId,
      id: otherNodeId,
      type: 'lore',
      name: 'Other synthetic node',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  await commitDependency(transaction =>
    transaction.saveKnowledgeNode({
      projectId: project.id as ProjectId,
      id: nodeId,
      type: 'lore',
      name: 'Updated synthetic node',
      attributes: {},
      status: 'confirmed',
      expectedVersion: node.version,
    }),
  );
  const aliasId = randomUUID() as KnowledgeAliasId;
  await commitDependency(transaction =>
    transaction.saveKnowledgeAlias({
      projectId: project.id as ProjectId,
      id: aliasId,
      nodeId,
      surface: 'Synthetic alias',
      normalized: 'synthetic alias',
      scope: null,
      status: 'confirmed',
    }),
  );
  await commitDependency(transaction =>
    transaction.saveKnowledgeAlias({
      projectId: project.id as ProjectId,
      id: aliasId,
      nodeId,
      surface: 'Updated synthetic alias',
      normalized: 'updated synthetic alias',
      scope: null,
      status: 'confirmed',
    }),
  );
  const relationId = randomUUID() as KnowledgeRelationId;
  const relation = await commitDependency(transaction =>
    transaction.saveKnowledgeRelation({
      projectId: project.id as ProjectId,
      id: relationId,
      sourceId: nodeId,
      targetId: otherNodeId,
      type: 'related',
      attributes: {},
      validity: {},
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  await commitDependency(transaction =>
    transaction.saveKnowledgeRelation({
      projectId: project.id as ProjectId,
      id: relationId,
      sourceId: nodeId,
      targetId: otherNodeId,
      type: 'associated',
      attributes: {},
      validity: {},
      status: 'confirmed',
      expectedVersion: relation.version,
    }),
  );
  const evidenceId = randomUUID() as EvidenceId;
  const anchor = await commitDependency(transaction =>
    transaction.saveEvidenceAnchor({
      projectId: project.id as ProjectId,
      id: evidenceId,
      documentId: scene.document.id,
      revisionId: saved.revision.id,
      fromUtf16: 0,
      toUtf16: 2,
      quoteSha256: createHash('sha256').update('新し').digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  await commitDependency(transaction =>
    transaction.saveMentionLink({
      projectId: project.id as ProjectId,
      evidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    }),
  );
  await commitDependency(transaction =>
    transaction.saveMentionLink({
      projectId: project.id as ProjectId,
      evidenceId,
      nodeId,
      status: 'proposed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    }),
  );
  await commitDependency(transaction =>
    transaction.saveEvidenceAnchor({
      projectId: project.id as ProjectId,
      id: evidenceId,
      documentId: scene.document.id,
      revisionId: saved.revision.id,
      fromUtf16: 0,
      toUtf16: 2,
      quoteSha256: anchor.quoteSha256,
      status: 'needs_review',
      expectedVersion: anchor.version,
    }),
  );
  const assertionId = randomUUID() as AssertionId;
  const assertion = await commitDependency(transaction =>
    transaction.saveAssertion({
      projectId: project.id as ProjectId,
      id: assertionId,
      proposition: { text: 'Synthetic assertion' },
      modality: 'stated',
      perspective: 'author',
      narrativeTime: {},
      confidence: 1,
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  await commitDependency(transaction =>
    transaction.saveAssertion({
      projectId: project.id as ProjectId,
      id: assertionId,
      proposition: { text: 'Updated synthetic assertion' },
      modality: 'stated',
      perspective: 'author',
      narrativeTime: {},
      confidence: 1,
      status: 'confirmed',
      expectedVersion: assertion.version,
    }),
  );
  await commitDependency(transaction =>
    transaction.linkAssertionEvidence({
      projectId: project.id as ProjectId,
      assertionId,
      evidenceId,
      role: 'supports',
    }),
  );
  await commitDependency(transaction =>
    transaction.linkAssertionEvidence({
      projectId: project.id as ProjectId,
      assertionId,
      evidenceId,
      role: 'context',
    }),
  );

  await commitDependency(transaction =>
    transaction.deleteDocument({
      projectId: project.id as ProjectId,
      documentId: scene.document.id,
      expectedVersion: saved.document.version,
    }),
  );
  assert.equal(await (await core.reader(project.id)).read('manuscript/v1/c1/s1.md'), null);

  const beforeAuthority = present(await persistence.read(reader => reader.getProject(project.id as ProjectId))).version;
  await persistence.transaction(transaction =>
    transaction.saveModuleRecord({
      projectId: project.id as ProjectId,
      moduleId: 'core.authority.proposals',
      key: `proposal:${randomUUID()}`,
      value: { state: 'proposed' },
      expectedVersion: null,
    }),
  );
  assert.equal((await persistence.read(reader => reader.getProject(project.id as ProjectId)))?.version, beforeAuthority);
});

test('explicit maintenance certifies equivalent legacy snapshots and transitions only incompatible current projections', async () => {
  const legacyModule = 'core.authority.snapshots';
  async function seedLegacy(compatible: boolean, retiredFacets: JsonObject = {}) {
    const project = await createProject();
    const snapshot = { projectId: project.id, projectVersion: project.version };
    const file = (content: string) => ({ content, encoding: 'utf8', revision: createHash('sha256').update(content).digest('hex') });
    const knowledgePath = 'meta/scriptorium/knowledge-context/v1.json';
    const emptyKnowledge = { documentMappings: [], entries: [], nodeLimitReached: false };
    const legacyKnowledge = JSON.stringify({ version: 1, projectId: project.id, ...emptyKnowledge });
    // Freeze the historical identity bytes independently of today's projection builder.
    const legacyIdentity = `{"data":{"documentMappings":[],"entries":[],"nodeLimitReached":false},"projectId":${JSON.stringify(project.id)}}`;
    const knowledge = {
      ...emptyKnowledge,
      source: { kind: 'knowledge-projection', snapshot, revision: createHash('sha256').update(legacyIdentity).digest('hex') },
    };
    const files: Record<string, ReturnType<typeof file>> = compatible
      ? {}
      : {
          'meta/project.yaml': file(YAML.stringify({ title: project.title, ...project.settings })),
          [knowledgePath]: file(legacyKnowledge),
        };
    const currentFacets = compatible ? { publishingRecords: {}, knowledge } : {};
    await persistence.transaction(tx =>
      tx.saveModuleRecord({
        projectId: project.id,
        moduleId: legacyModule,
        key: `snapshot:${project.version}`,
        value: { snapshot, project, documents: [], files, ...currentFacets, ...retiredFacets } as unknown as JsonObject,
        expectedVersion: null,
      }),
    );
    return { project, snapshot, knowledgePath, legacyKnowledge, knowledge };
  }
  const compatible = await seedLegacy(true);
  const incompatible = await seedLegacy(false);
  // Differs from the current projection only by the retired NLP settings facet and file.
  const retiredNlp = await seedLegacy(true, { nlpFeatureSettings: null });
  const retiredPath = 'meta/scriptorium/modules/nlp/feature-settings.json';
  const retiredValue = { content: '{"externalEnabled":{}}', encoding: 'utf8' };
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: retiredNlp.project.id,
      moduleId: 'core.artifacts',
      key: retiredPath,
      value: retiredValue,
      expectedVersion: null,
    }),
  );
  const store = new CoreStore({ persistence });
  // Exercise the packaged CLI's pending-proof query using a read-only session.
  const readOnly = createPostgresPersistence({ connectionString, options: '-c default_transaction_read_only=on' });
  try {
    for (const item of [compatible, incompatible]) {
      assert.deepEqual(await readOnly.findUnprovenCurrentSnapshotProjectIds(SNAPSHOT_PROJECTION_EPOCH, { projectId: item.project.id }), [
        item.project.id,
      ]);
      assert.equal((await store.observe(item.project.id)).snapshot.projectVersion, item.project.version);
      assert.equal(
        await persistence.read(reader =>
          reader.getModuleRecord(
            item.project.id,
            legacyModule,
            `proof:projection:${SNAPSHOT_PROJECTION_EPOCH}:snapshot:${item.project.version}`,
          ),
        ),
        undefined,
      );
    }
  } finally {
    await readOnly.close();
  }
  for (const item of [compatible, incompatible]) {
    await assert.rejects(store.reader(item.project.id), { code: 'snapshot_unavailable' });
    assert.equal((await store.observe(item.project.id)).snapshot.projectVersion, item.project.version);
    assert.equal(
      await persistence.read(reader =>
        reader.getModuleRecord(
          item.project.id,
          legacyModule,
          `proof:projection:${SNAPSHOT_PROJECTION_EPOCH}:snapshot:${item.project.version}`,
        ),
      ),
      undefined,
    );
  }
  const exactFiles = async (reader: SnapshotReader) =>
    Promise.all((await reader.list('')).map(async path => ({ path, file: await reader.read(path, 'base64') })));
  const compatibleFiles = await exactFiles(await store.reader(compatible.project.id, compatible.snapshot));
  const oldPinned = await store.reader(incompatible.project.id, incompatible.snapshot);
  const oldFiles = await exactFiles(oldPinned);
  assert.equal((await oldPinned.read('meta/project.yaml'))?.content, YAML.stringify({ title: incompatible.project.title }));
  await assert.rejects(store.readPublishingSnapshotRecord(incompatible.project.id, incompatible.snapshot, 'episodes'), {
    code: 'snapshot_unavailable',
  });
  assert.equal(oldPinned.knowledge, undefined);
  assert.equal((await oldPinned.read(incompatible.knowledgePath))?.content, incompatible.legacyKnowledge);
  await store.prepareSnapshotReuse(compatible.project.id);
  const certified = await store.reader(compatible.project.id);
  assert.deepEqual(certified.snapshot, compatible.snapshot);
  assert.deepEqual(certified.knowledge, compatible.knowledge);
  assert.deepEqual(await exactFiles(certified), compatibleFiles);
  assert.equal((await store.observe(incompatible.project.id)).snapshot.projectVersion, incompatible.project.version);
  let release!: () => void;
  const both = new Promise<void>(resolve => {
    release = resolve;
  });
  let misses = 0;
  const instrumented = countSnapshotReads(persistence, async () => {
    if (++misses === 2) release();
    await both;
  });
  const competing = new CoreStore({ persistence: instrumented.persistence });
  await Promise.all([competing.prepareSnapshotReuse(incompatible.project.id), competing.prepareSnapshotReuse(incompatible.project.id)]);
  assert.ok(misses >= 2);
  const current = await store.reader(incompatible.project.id);
  assert.equal(current.snapshot.projectVersion, incompatible.project.version + 1);
  assert.deepEqual(current.knowledge?.source.snapshot, current.snapshot);
  assert.equal(await current.read(incompatible.knowledgePath), null);
  assert.equal(await current.read('meta/project.yaml'), null);
  assert.deepEqual(await exactFiles(await store.reader(incompatible.project.id, incompatible.snapshot)), oldFiles);
  await store.prepareSnapshotReuse(incompatible.project.id);
  assert.equal((await store.observe(incompatible.project.id)).snapshot.projectVersion, incompatible.project.version + 1);
  await store.prepareSnapshotReuse(retiredNlp.project.id);
  const withoutNlp = await store.reader(retiredNlp.project.id);
  assert.equal(withoutNlp.snapshot.projectVersion, retiredNlp.project.version + 1);
  assert.equal(await withoutNlp.read(retiredPath), null);
  const preserved = await persistence.read(reader => reader.getModuleRecord(retiredNlp.project.id, 'core.artifacts', retiredPath));
  assert.deepEqual(preserved?.value, retiredValue);
  const restarted = new CoreStore({ persistence });
  assert.deepEqual((await restarted.reader(incompatible.project.id)).snapshot, current.snapshot);
  assert.deepEqual(await exactFiles(await restarted.reader(incompatible.project.id, incompatible.snapshot)), oldFiles);
});

test('writing statistics include root scenes once without changing chapter and volume subtotals', async () => {
  const project = await createProject();
  const { root, empty, nested, chapter, volume } = await persistence.transaction(async tx => {
    const create = async (kind: string, title: string, markdown: string, parentId: DocumentId | null = null) =>
      (
        await tx.createDocument({
          projectId: project.id,
          kind,
          title,
          markdown,
          parentId,
          orderKey: '01',
          authorId: 'synthetic-author',
          idempotencyKey: randomUUID(),
        })
      ).document;
    const root = await create('scene', '直下', `${'𠮷'.repeat(400)}\n`);
    const empty = await create('scene', '空', '');
    const volume = await create('volume', '巻', '巻のメモ');
    const chapter = await create('chapter', '章', '章のメモ', volume.id);
    const nested = await create('scene', '階層下', ' 夜 ', chapter.id);
    await create('note', 'ノート', '統計対象外');
    return { root, empty, nested, chapter, volume };
  });
  const pinned = (await core.reader(project.id)).snapshot;
  const result = await core.writingStatsSnapshot(project.id, pinned);
  const nestedStats = { sceneId: nested.id, charCount: 1, pages400: 1 };
  assert.deepEqual(result.snapshot, pinned);
  assert.deepEqual(result.stats, {
    totalCharCount: 401,
    totalPages400: 2,
    sceneById: {
      [root.id]: { sceneId: root.id, charCount: 400, pages400: 1 },
      [empty.id]: { sceneId: empty.id, charCount: 0, pages400: 0 },
      [nested.id]: nestedStats,
    },
    volumes: [
      {
        volumeId: volume.id,
        charCount: 1,
        pages400: 1,
        chapters: [{ chapterId: chapter.id, charCount: 1, pages400: 1, scenes: [nestedStats] }],
      },
    ],
  });
});

test('writing statistics aggregate physical scenes once when logical identities collide', async () => {
  const project = await createProject();
  const created = await persistence.transaction(async tx => {
    const create = (kind: string, parentId: DocumentId | null, title: string, markdown: string, orderKey = '01') =>
      tx.createDocument({
        projectId: project.id,
        kind,
        parentId,
        title,
        markdown,
        orderKey,
        authorId: 'synthetic-author',
        idempotencyKey: randomUUID(),
      });
    const note = await create('note', null, 'Note', '補足 😀', '00');
    const volume = await create('volume', null, 'Volume', '');
    const chapter = await create('chapter', volume.document.id, 'Chapter', '');
    const first = await create('scene', chapter.document.id, 'First', '一二三');
    const second = await create('scene', chapter.document.id, 'Second', '四五六七八', '02');
    for (const [document, kind] of [
      [note.document, 'note'],
      [first.document, 'first'],
      [second.document, 'second'],
    ] as const) {
      await tx.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.document-paths',
        key: document.id,
        value: { metadataPath: `metadata/${kind}.yaml`, manuscriptPath: `manuscript/${kind}.md`, metadata: { id: 'shared-logical' } },
        expectedVersion: null,
      });
    }
    return { first, second };
  });
  const initial = await core.writingStatsSnapshot(project.id);
  const { stats } = initial;
  const one = { sceneId: 'shared-logical', charCount: 3, pages400: 1 };
  const two = { sceneId: 'shared-logical', charCount: 5, pages400: 1 };
  // The representative follows the public first-match lookup among Scenes and is never merged with the Note or other Scene.
  assert.deepEqual(stats.sceneById, { 'shared-logical': one });
  assert.equal(stats.totalCharCount, 8);
  assert.equal(stats.totalPages400, 1);
  assert.deepEqual(
    stats.volumes.map(volume => volume.chapters.map(chapter => ({ charCount: chapter.charCount, scenes: chapter.scenes }))),
    [[{ charCount: 8, scenes: [one, two] }]],
  );
  assert.equal(present(stats.volumes[0]).charCount, stats.totalCharCount);
  // Update then delete keep an independent expectation per physical Scene, and a pinned Snapshot stays unchanged.
  const edited = '一二三四';
  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: project.id,
      documentId: created.first.document.id,
      baseRevisionId: created.first.revision.id,
      changes: [{ fromUtf16: 0, toUtf16: 3, insert: edited }],
      resultingSha256: createHash('sha256').update(edited).digest('hex'),
      authorId: 'synthetic-author',
      clientId: 'test',
      idempotencyKey: randomUUID(),
    }),
  );
  const updated = (await core.writingStatsSnapshot(project.id)).stats;
  assert.deepEqual(updated.sceneById, { 'shared-logical': { sceneId: 'shared-logical', charCount: 4, pages400: 1 } });
  assert.equal(updated.totalCharCount, 9);
  const current = await persistence.read(reader => reader.getDocument(project.id, created.first.document.id));
  await persistence.transaction(tx =>
    tx.deleteDocument({ projectId: project.id, documentId: created.first.document.id, expectedVersion: present(current).version }),
  );
  const deleted = (await core.writingStatsSnapshot(project.id)).stats;
  assert.deepEqual(deleted.sceneById, { 'shared-logical': two });
  assert.equal(deleted.totalCharCount, 5);
  assert.deepEqual(present(present(deleted.volumes[0]).chapters[0]).scenes, [two]);
  assert.deepEqual((await core.writingStatsSnapshot(project.id, initial.snapshot)).stats, stats);
});

for (const aFirst of [true, false]) {
  test(`writing statistics key sceneById by projection ID when a physical ID equals another Scene logical ID (${aFirst ? 'A first' : 'B first'})`, async () => {
    const project = await createProject();
    const { a } = await persistence.transaction(async tx => {
      const create = (title: string, markdown: string, orderKey: string, parentId: DocumentId | null = null, kind = 'scene') =>
        tx.createDocument({
          projectId: project.id,
          kind,
          parentId,
          title,
          markdown,
          orderKey,
          authorId: 'synthetic-author',
          idempotencyKey: randomUUID(),
        });
      const a = await create('A', '一二三', aFirst ? '01' : '02');
      const b = await create('B', '四五六七八', aFirst ? '02' : '01');
      // A keeps physical ID x and gets logical ID 'a'; B gets physical ID y and logical ID x.
      for (const [document, logical] of [
        [a.document, 'a'],
        [b.document, a.document.id],
      ] as const) {
        await tx.saveModuleRecord({
          projectId: project.id,
          moduleId: 'core.document-paths',
          key: document.id,
          value: { metadataPath: `metadata/${logical}.yaml`, manuscriptPath: `manuscript/${logical}.md`, metadata: { id: logical } },
          expectedVersion: null,
        });
      }
      return { a: a.document.id };
    });
    const { stats } = await core.writingStatsSnapshot(project.id);
    const three = (sceneId: string) => ({ sceneId, charCount: 3, pages400: 1 });
    const five = (sceneId: string) => ({ sceneId, charCount: 5, pages400: 1 });
    // The public lookup resolves x to the earlier Scene; its physical totals are kept while sceneId follows the projection key.
    assert.deepEqual(stats.sceneById, aFirst ? { a: three('a'), [a]: three(a) } : { a: three('a'), [a]: five(a) });
    assert.equal(stats.totalCharCount, 8);
  });
}

test('native hierarchy deletion retains its ordered operations after restart', async () => {
  const project = await createProject();
  const { volume, chapter, scene } = await persistence.transaction(async tx => {
    const create = (kind: string, parentId: DocumentId | null) =>
      tx.createDocument({
        projectId: project.id,
        kind,
        parentId,
        title: kind,
        markdown: '本文',
        orderKey: '01',
        authorId: 'synthetic-author',
        idempotencyKey: randomUUID(),
      });
    const volume = await create('volume', null);
    const chapter = await create('chapter', volume.document.id);
    const scene = await create('scene', chapter.document.id);
    return { volume, chapter, scene };
  });
  const target = { kind: 'volume', id: volume.document.id } as const;
  const { snapshot } = await core.observe(project.id);
  const options = { projectVersion: snapshot.projectVersion, actorId: 'author', idempotencyKey: randomUUID() };
  const first = await core.proposeHierarchyDelete(project.id, target, options);
  assert.deepEqual(
    first.changeSet.operations.map(operation => operation.type === 'document.delete' && operation.command.documentId),
    [scene.document.id, chapter.document.id, volume.document.id],
  );
  const restartedPersistence = createPostgresPersistence(connectionString);
  try {
    const restarted = new CoreStore({ persistence: restartedPersistence });
    assert.deepEqual(await restarted.proposeHierarchyDelete(project.id, target, options), { changeSet: first.changeSet, replayed: true });
  } finally {
    await restartedPersistence.close();
  }
});

test('concurrent reads of an unsaved version construct it once, and a failed construction is retried', async () => {
  const project = await createProject();
  let constructions = 0;
  let failing = true;
  const bound = <T extends object>(target: T, key: string | symbol) => {
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const counted = new Proxy(persistence, {
    get: (target, key) =>
      key === 'read'
        ? (work: Parameters<Persistence['read']>[0]) =>
            target.read(reader =>
              work(
                new Proxy(reader, {
                  get: (source, name) =>
                    name === 'listDocuments'
                      ? async (...input: Parameters<PersistenceReader['listDocuments']>) => {
                          if (input[1] === undefined) constructions += 1;
                          // Holds the construction open until the other requests have joined it.
                          await new Promise(resolve => setTimeout(resolve, 100));
                          if (failing) throw new Error('construction failed');
                          return source.listDocuments(...input);
                        }
                      : bound(source, name),
                }),
              ),
            )
        : bound(target, key),
  });
  const shared = new CoreStore({ persistence: counted });
  const concurrently = () => Promise.allSettled(Array.from({ length: 4 }, () => shared.reader(project.id)));

  assert.ok((await concurrently()).every(result => result.status === 'rejected'));
  assert.equal(constructions, 1);
  failing = false;
  constructions = 0;
  const readers = await concurrently();
  assert.ok(readers.every(result => result.status === 'fulfilled'));
  assert.equal(constructions, 1);
  constructions = 0;
  await shared.reader(project.id);
  assert.equal(constructions, 0);
});

test('a delayed initial snapshot miss reuses the version already persisted by another reader', { timeout: 15_000 }, async () => {
  const project = await createProject();
  let reached!: () => void;
  let resume!: () => void;
  const initialReadFinished = new Promise<void>(resolve => {
    reached = resolve;
  });
  const release = new Promise<void>(resolve => {
    resume = resolve;
  });
  const counted = countSnapshotReads(persistence, async () => {});
  let delay = true;
  const delayed = new Proxy(counted.persistence, {
    get(target, key) {
      if (key !== 'read') {
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async <T>(work: (reader: PersistenceReader) => Promise<T>) => {
        const shouldDelay = delay;
        delay = false;
        const value = await target.read(work);
        if (shouldDelay) {
          reached();
          await release;
        }
        return value;
      };
    },
  });
  const store = new CoreStore({ persistence: delayed });
  const late = store.readTreeSnapshot(project.id);
  try {
    await initialReadFinished;
    const first = await store.readTreeSnapshot(project.id);
    const constructions = counted.counts.listDocuments;
    resume();
    assert.deepEqual(await late, first);
    assert.equal(counted.counts.listDocuments, constructions);
  } finally {
    resume();
    await late;
  }
});
