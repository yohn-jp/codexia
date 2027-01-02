import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type ChangeSet,
  type ChangeSetOperation,
  type ChangeSetResource,
  type CreateDocumentCommand,
  type DocumentId,
  type EvidenceId,
  HIERARCHY_CREATE_SOURCE,
  type KnowledgeAliasId,
  type KnowledgeNode,
  type KnowledgeNodeId,
  type KnowledgeNodeSearch,
  type KnowledgeProjectionBatch,
  type ModuleRecord,
  PersistenceError,
  type PersistenceReader,
  type PersistenceTransaction,
  type ProjectId,
  type ProjectPageCursor,
  type RevisionId,
  type SaveDocumentCommand,
} from '@codexia/persistence-contracts';
import { Client, Pool } from 'pg';
import { operationWriteTargets } from './change-set-validation.js';
import {
  assertPostgresSchemaConverged,
  createHostDatabasePool,
  createPostgresPersistence,
  initializeFreshPostgresSchema,
  inspectPostgresSchema,
  POSTGRES_WAIT_BUDGET,
  packagedSchemaFingerprint,
} from './index.js';
import { applyKnowledgeMerge, planKnowledgeMerge } from './knowledge-merge.js';

/** Narrows a value the fixture requires, failing the test when it is absent. */
function present<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

function searchNodes(reader: PersistenceReader, projectId: ProjectId, search: KnowledgeNodeSearch) {
  assert.ok(reader.searchKnowledgeNodes);
  return reader.searchKnowledgeNodes(projectId, search);
}

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL integration tests');

const persistence = createPostgresPersistence(connectionString);
const directPool = new Pool({ connectionString });

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function createProject(title: string) {
  return persistence.transaction(transaction => transaction.createProject({ title }));
}

async function createDocument(projectId: ProjectId, markdown: string, idempotencyKey = randomUUID()) {
  return persistence.transaction(transaction =>
    transaction.createDocument({
      projectId,
      kind: 'scene',
      title: 'Scene',
      orderKey: '0001',
      markdown,
      authorId: 'author',
      idempotencyKey,
    }),
  );
}

function saveCommand(
  projectId: ProjectId,
  documentId: DocumentId,
  baseRevisionId: RevisionId,
  markdown: string,
  changes: SaveDocumentCommand['changes'],
  idempotencyKey: string = randomUUID(),
): SaveDocumentCommand {
  return {
    projectId,
    documentId,
    baseRevisionId,
    changes,
    resultingSha256: sha256(markdown),
    authorId: 'author',
    clientId: 'test-client',
    idempotencyKey,
  };
}

before(async () => {
  // Ordinary persistence tests need a converged database; initialization and its repetition are proved by the dedicated tests.
  if ((await inspectPostgresSchema(connectionString)).state !== 'converged') await initializeFreshPostgresSchema(connectionString);
});

after(async () => {
  await persistence.close();
  await directPool.end();
});

test('runtime host pool uses bounded waits and handles idle client errors', { timeout: 15_000 }, async () => {
  const pool = createHostDatabasePool(connectionString);
  try {
    assert.equal(pool.options.connectionTimeoutMillis, POSTGRES_WAIT_BUDGET.connectionTimeoutMillis);
    assert.ok(pool.listenerCount('error') > 0, 'idle PostgreSQL disconnect must not be unhandled');
    const idle = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const disconnected = new Promise<void>(resolve => pool.once('error', () => resolve()));
    assert.equal((await directPool.query('SELECT pg_terminate_backend($1) AS terminated', [idle.rows[0]?.pid])).rows[0]?.terminated, true);
    await disconnected;
    const recovered = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    assert.notEqual(recovered.rows[0]?.pid, idle.rows[0]?.pid);
  } finally {
    await pool.end();
  }
});

test('fresh schema initialization is repeatable and rejects untracked database objects', async t => {
  const db = `codexia_fresh_${randomUUID().replaceAll('-', '')}`;
  await directPool.query(`CREATE DATABASE "${db}"`);
  const target = new URL(connectionString);
  target.pathname = `/${db}`;
  const pool = new Pool({ connectionString: target.toString() });
  t.after(async () => {
    await pool.end();
    // Let PostgreSQL wait for the just-closed connections instead of forcibly
    // terminating sockets that pg is still finishing asynchronously.
    await directPool.query(`DROP DATABASE "${db}"`);
  });
  assert.deepEqual(await inspectPostgresSchema(target.toString()), {
    state: 'pristine',
    fingerprint: await packagedSchemaFingerprint(),
  });
  await pool.query('CREATE TABLE public.untracked (value text)');
  await assert.rejects(initializeFreshPostgresSchema(target.toString()));
  assert.equal((await inspectPostgresSchema(target.toString())).state, 'unconverged');
  assert.equal(
    (await pool.query("SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding")).rows[0].binding,
    'standard public schema',
  );
  await pool.query('DROP TABLE public.untracked');
  await pool.query('CREATE COLLATION public.untracked FROM "C"');
  await assert.rejects(initializeFreshPostgresSchema(target.toString()));
  assert.equal(
    (await pool.query("SELECT obj_description('public'::regnamespace, 'pg_namespace') AS binding")).rows[0].binding,
    'standard public schema',
  );
  await pool.query('DROP COLLATION public.untracked');
  const applied = await initializeFreshPostgresSchema(target.toString());
  assert.ok(applied.length > 0);
  assert.deepEqual(await initializeFreshPostgresSchema(target.toString()), []);
  assert.deepEqual(await inspectPostgresSchema(target.toString()), {
    state: 'converged',
    fingerprint: await packagedSchemaFingerprint(),
  });
  await pool.query("COMMENT ON SCHEMA public IS 'operator note'");
  assert.equal(await assertPostgresSchemaConverged(target.toString()), await packagedSchemaFingerprint());
});

test('candidate schema fingerprint works without a database and physical assertion checks the live catalog', () => {
  const cli = fileURLToPath(new URL('../dist/schema.js', import.meta.url));
  const packaged = execFileSync(process.execPath, [cli, '--fingerprint'], {
    encoding: 'utf8',
    env: { ...process.env, CODEXIA_DATABASE_URL: '' },
  });
  assert.match(packaged, /^sha256:[a-f0-9]{64}\n$/u);
  const verified = execFileSync(process.execPath, [cli, '--assert-converged'], {
    encoding: 'utf8',
    env: { ...process.env, CODEXIA_DATABASE_URL: connectionString },
  });
  assert.equal(verified, packaged);
});

test('[TEST-DATA-004-001] schema convergence uses the live catalog and ignores schema comments', async t => {
  const db = `codexia_direct_schema_${randomUUID().replaceAll('-', '')}`;
  await directPool.query(`CREATE DATABASE "${db}"`);
  const target = new URL(connectionString);
  target.pathname = `/${db}`;
  const pool = new Pool({ connectionString: target.toString() });
  t.after(async () => {
    await pool.end();
    await directPool.query(`DROP DATABASE "${db}"`);
  });
  await assert.rejects(assertPostgresSchemaConverged(target.toString()));
  await initializeFreshPostgresSchema(target.toString());
  await assertPostgresSchemaConverged(target.toString());
  await pool.query("COMMENT ON SCHEMA public IS 'operator note'");
  await assertPostgresSchemaConverged(target.toString());
  await pool.query('ALTER TABLE public.project ADD COLUMN unreviewed_drift text');
  await assert.rejects(assertPostgresSchemaConverged(target.toString()));
});

test('[TEST-DATA-002-001] migrations are repeatable and document revisions stay immutable', async () => {
  const project = await persistence.transaction(transaction =>
    transaction.createProject({
      title: `migration-${randomUUID()}`,
      settings: { language: 'ja' },
    }),
  );
  assert.deepEqual((await persistence.read(reader => reader.getProject(project.id)))?.settings, { language: 'ja' });
  const initial = await createDocument(project.id, '章😀\uFE0F e\u0301\r\n');
  assert.equal(initial.revision.sha256, sha256(initial.revision.markdown));

  await assert.rejects(
    directPool.query("UPDATE document_revision SET markdown = 'changed' WHERE project_id = $1 AND id = $2", [
      project.id,
      initial.revision.id,
    ]),
    (error: unknown) => Boolean(error && typeof error === 'object' && 'code' in error && error.code === '55000'),
  );
});

test('document head revisions are fetched as an ordered exact-key set within project scope', async () => {
  const firstProject = await createProject(`head-batch-a-${randomUUID()}`);
  const secondProject = await createProject(`head-batch-b-${randomUUID()}`);
  const first = await createDocument(firstProject.id, 'First head');
  const second = await createDocument(firstProject.id, 'Second head 𠮷');

  const keys = [
    { documentId: second.document.id, revisionId: second.revision.id },
    { documentId: first.document.id, revisionId: second.revision.id },
    { documentId: first.document.id, revisionId: first.revision.id },
    { documentId: second.document.id, revisionId: second.revision.id },
  ];
  const lookups = await persistence.read(reader => reader.getDocumentHeadRevisions(firstProject.id, keys));

  assert.deepEqual(
    lookups.map(({ documentId, revisionId, revision }) => ({
      documentId,
      revisionId,
      markdown: revision?.markdown ?? null,
    })),
    [
      { documentId: second.document.id, revisionId: second.revision.id, markdown: 'Second head 𠮷' },
      { documentId: first.document.id, revisionId: second.revision.id, markdown: null },
      { documentId: first.document.id, revisionId: first.revision.id, markdown: 'First head' },
      { documentId: second.document.id, revisionId: second.revision.id, markdown: 'Second head 𠮷' },
    ],
  );
  assert.deepEqual(
    await persistence.read(reader =>
      reader.getDocumentHeadRevisions(secondProject.id, [{ documentId: first.document.id, revisionId: first.revision.id }]),
    ),
    [{ documentId: first.document.id, revisionId: first.revision.id, revision: null }],
  );
  assert.deepEqual(await persistence.read(reader => reader.getDocumentHeadRevisions(firstProject.id, [])), []);
  assert.equal(await persistence.read(reader => reader.getDocumentHeadMarkdownBytes(firstProject.id, keys)), null);
  assert.equal(
    await persistence.read(reader =>
      reader.getDocumentHeadMarkdownBytes(firstProject.id, [present(keys[0]), present(keys[2]), present(keys[3])]),
    ),
    Buffer.byteLength('Second head 𠮷First headSecond head 𠮷', 'utf8'),
  );
  assert.equal(await persistence.read(reader => reader.getDocumentHeadMarkdownBytes(secondProject.id, [present(keys[0])])), null);
  assert.equal(await persistence.read(reader => reader.getDocumentHeadMarkdownBytes(firstProject.id, [])), 0);

  assert.deepEqual(await persistence.read(reader => reader.getDocumentHeadRevisionHashes(firstProject.id, keys)), [
    { ...keys[0], sha256: sha256('Second head 𠮷') },
    { ...keys[1], sha256: null },
    { ...keys[2], sha256: sha256('First head') },
    { ...keys[3], sha256: sha256('Second head 𠮷') },
  ]);
  assert.deepEqual(await persistence.read(reader => reader.getDocumentHeadRevisionHashes(secondProject.id, [present(keys[0])])), [
    { ...keys[0], sha256: null },
  ]);
  assert.deepEqual(await persistence.read(reader => reader.getDocumentHeadRevisionsContaining(firstProject.id, keys, '𠮷')), [
    { ...keys[0], sha256: sha256('Second head 𠮷'), markdown: 'Second head 𠮷' },
    { ...keys[1], sha256: null, markdown: null },
    { ...keys[2], sha256: sha256('First head'), markdown: null },
    { ...keys[3], sha256: sha256('Second head 𠮷'), markdown: 'Second head 𠮷' },
  ]);
});

test('project revision history is globally bounded, metadata only and pinned to exact heads', async () => {
  const project = await createProject('Bounded revision history');
  const foreign = await createProject('Foreign history');
  const first = await createDocument(project.id, 'first');
  const second = await createDocument(project.id, 'second');
  const other = await createDocument(foreign.id, 'foreign');
  const next = await persistence.transaction(tx =>
    tx.saveDocument(saveCommand(project.id, first.document.id, first.revision.id, 'first!', [{ fromUtf16: 5, toUtf16: 5, insert: '!' }])),
  );
  const heads = [
    { documentId: first.document.id, revisionId: first.revision.id },
    { documentId: second.document.id, revisionId: second.revision.id },
    { documentId: other.document.id, revisionId: other.revision.id },
  ];
  const rows = await persistence.read(reader => reader.listProjectRevisionHistory(project.id, heads, 2));
  assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map(row => row.id)), new Set([first.revision.id, second.revision.id]));
  assert.ok(rows.every(row => !('markdown' in row)));
  assert.ok(!rows.some(row => row.id === next.revision.id));
  const bounded = await persistence.read(reader => reader.listProjectRevisionHistory(project.id, heads, 1));
  assert.deepEqual(bounded, rows.slice(0, 1));
});

test('PostgreSQL health checks and Knowledge lists use the canonical project records', async () => {
  const project = await createProject(`knowledge-list-${randomUUID()}`);
  const nodeIds = [randomUUID() as KnowledgeNodeId, randomUUID() as KnowledgeNodeId];
  await persistence.transaction(async transaction => {
    await transaction.saveKnowledgeNode({
      projectId: project.id,
      id: present(nodeIds[0]),
      type: 'character',
      name: 'Zebra',
      attributes: {},
      status: 'proposed',
      expectedVersion: null,
    });
    await transaction.saveKnowledgeNode({
      projectId: project.id,
      id: present(nodeIds[1]),
      type: 'character',
      name: 'Apple',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
  });

  await persistence.checkHealth();
  const nodes = await persistence.read(reader => reader.listKnowledgeNodes(project.id));
  assert.deepEqual(
    nodes.map(node => node.name),
    ['Apple', 'Zebra'],
  );
  assert.deepEqual(
    (await persistence.read(reader => reader.listKnowledgeNodes(project.id, 1))).map(node => node.name),
    ['Apple'],
  );
});

test('Knowledge browse searches literals and aliases, pages 501 nodes in stable order, and stays project scoped', async () => {
  const project = await createProject(`knowledge-browse-${randomUUID()}`);
  const otherProject = await createProject(`knowledge-browse-decoy-${randomUUID()}`);
  const ids = Array.from({ length: 501 }, () => randomUUID() as KnowledgeNodeId);
  await persistence.transaction(async transaction => {
    for (let index = 0; index < ids.length; index += 1) {
      await transaction.saveKnowledgeNode({
        projectId: project.id,
        id: present(ids[index]),
        type: index % 2 ? 'person' : 'place',
        name: `Browse ${String(index).padStart(4, '0')}`,
        attributes: {},
        status: index % 2 ? 'confirmed' : 'proposed',
        expectedVersion: null,
      });
    }
    await transaction.saveKnowledgeAlias({
      projectId: project.id,
      id: randomUUID() as KnowledgeAliasId,
      nodeId: present(ids[500]),
      surface: 'Literal%_!Alias',
      normalized: 'literal%_!alias',
      scope: null,
      status: 'confirmed',
    });
    const decoyId = randomUUID() as KnowledgeNodeId;
    await transaction.saveKnowledgeNode({
      projectId: otherProject.id,
      id: decoyId,
      type: 'person',
      name: 'Unrelated',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveKnowledgeAlias({
      projectId: otherProject.id,
      id: randomUUID() as KnowledgeAliasId,
      nodeId: decoyId,
      surface: 'Literal%_!Alias',
      normalized: 'literal%_!alias',
      scope: null,
      status: 'confirmed',
    });
  });

  const loaded: string[] = [];
  let after: { name: string; id: KnowledgeNodeId } | undefined;
  for (const expectedCount of [101, 101, 101, 101, 97]) {
    const page = await persistence.read(reader => searchNodes(reader, project.id, { limit: 101, after }));
    assert.equal(page.length, expectedCount);
    loaded.push(...page.map(node => node.id));
    const last = present(page.at(-1));
    after = { name: last.name, id: last.id };
  }
  assert.deepEqual(await persistence.read(reader => searchNodes(reader, project.id, { limit: 101, after })), []);
  assert.deepEqual(loaded, ids);
  const literal = await persistence.read(reader => searchNodes(reader, project.id, { query: '%_!', limit: 10 }));
  assert.deepEqual(
    literal.map(node => node.id),
    [ids[500]],
  );
  const alias = await persistence.read(reader => searchNodes(reader, project.id, { query: 'literal%_!alias', limit: 10 }));
  assert.deepEqual(
    alias.map(node => node.id),
    [ids[500]],
  );
  const scoped = await persistence.read(reader => searchNodes(reader, project.id, { query: 'Unrelated', limit: 10 }));
  assert.deepEqual(scoped, []);
  const filtered = await persistence.read(reader => searchNodes(reader, project.id, { type: 'person', status: 'confirmed', limit: 10 }));
  assert.ok(filtered.length > 0);
  assert.ok(filtered.every(node => node.type === 'person' && node.status === 'confirmed'));
});

test('Knowledge search returns retired nodes only for the explicit retired filter', async () => {
  const project = await createProject(`knowledge-retired-${randomUUID()}`);
  const nodes: KnowledgeNode[] = [];
  for (const name of ['Retired Ada One', 'Retired Ada Two']) {
    const id = randomUUID() as KnowledgeNodeId;
    await persistence.transaction(transaction =>
      transaction.saveKnowledgeNode({
        projectId: project.id,
        id,
        type: 'person',
        name,
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      }),
    );
    const current = await persistence.read(reader => reader.getKnowledgeNode(project.id, id));
    await persistence.transaction(transaction =>
      transaction.saveKnowledgeNode({
        projectId: project.id,
        id,
        type: 'person',
        name,
        attributes: {},
        status: 'retired',
        expectedVersion: present(current).version,
      }),
    );
    const retiredNode = await persistence.read(reader => reader.getKnowledgeNode(project.id, id));
    assert.ok(retiredNode);
    nodes.push(retiredNode);
  }
  const firstPage = await persistence.read(reader => searchNodes(reader, project.id, { status: 'retired', query: 'Ada', limit: 1 }));
  assert.equal(firstPage.length, 1);
  const secondPage = await persistence.read(reader =>
    searchNodes(reader, project.id, {
      status: 'retired',
      query: 'Ada',
      limit: 10,
      after: { name: present(firstPage[0]).name, id: present(firstPage[0]).id },
    }),
  );
  assert.deepEqual(
    [firstPage[0], ...secondPage].map(node => node.id),
    nodes.map(node => node.id),
  );
  assert.deepEqual(await persistence.read(reader => searchNodes(reader, project.id, { status: 'confirmed', limit: 10 })), []);
  assert.deepEqual(await persistence.read(reader => searchNodes(reader, project.id, { limit: 10 })), []);
});

test('Knowledge keyset cursors use PostgreSQL lower semantics and preserve custom node types', async () => {
  const project = await createProject(`knowledge-unicode-${randomUUID()}`);
  const names = ['İstanbul', 'istanbul', 'Istanbul', 'ıstanbul'];
  const ids = names.map(() => randomUUID() as KnowledgeNodeId);
  await persistence.transaction(async transaction => {
    for (let index = 0; index < names.length; index += 1) {
      await transaction.saveKnowledgeNode({
        projectId: project.id,
        id: present(ids[index]),
        type: 'my_custom_type',
        name: present(names[index]),
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
    }
  });
  const all = await persistence.read(reader => searchNodes(reader, project.id, { limit: 10 }));
  assert.deepEqual(
    all.map(node => node.type),
    names.map(() => 'my_custom_type'),
  );
  const paged: KnowledgeNodeId[] = [];
  let after: { name: string; id: KnowledgeNodeId } | undefined;
  for (let count = 0; count < names.length; count++) {
    const page = await persistence.read(reader => searchNodes(reader, project.id, { limit: 1, after }));
    assert.equal(page.length, 1);
    const last = present(page[0]);
    paged.push(last.id);
    after = { name: last.name, id: last.id };
  }
  assert.deepEqual(await persistence.read(reader => searchNodes(reader, project.id, { limit: 1, after })), []);
  assert.deepEqual(
    paged,
    all.map(node => node.id),
  );
  assert.deepEqual(new Set(paged), new Set(ids));
  const custom = await persistence.read(reader => searchNodes(reader, project.id, { type: 'my_custom_type', limit: 10 }));
  assert.equal(custom.length, names.length);
});

test('[TEST-DATA-003-001] database foreign keys prevent Knowledge relations from crossing projects', async () => {
  const firstProject = await createProject(`scope-a-${randomUUID()}`);
  const secondProject = await createProject(`scope-b-${randomUUID()}`);
  const firstNodeId = randomUUID() as KnowledgeNodeId;
  const secondNodeId = randomUUID() as KnowledgeNodeId;
  await persistence.transaction(async transaction => {
    await transaction.saveKnowledgeNode({
      projectId: firstProject.id,
      id: firstNodeId,
      type: 'character',
      name: 'First',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveKnowledgeNode({
      projectId: secondProject.id,
      id: secondNodeId,
      type: 'character',
      name: 'Second',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
  });

  await assert.rejects(
    directPool.query(
      `INSERT INTO knowledge_relation(project_id, id, source_id, target_id, type, attributes, validity, status)
       VALUES ($1, $2, $3, $4, 'knows', '{}'::jsonb, '{}'::jsonb, 'proposed')`,
      [firstProject.id, randomUUID(), firstNodeId, secondNodeId],
    ),
    (error: unknown) => Boolean(error && typeof error === 'object' && 'code' in error && error.code === '23503'),
  );
});

test('[TEST-DATA-002-002] UTF-16 edits, idempotency, revision restoration and stale-head conflicts', async () => {
  const project = await createProject(`revision-${randomUUID()}`);
  const originalMarkdown = '前😀\uFE0F章 e\u0301\r\n';
  const initial = await createDocument(project.id, originalMarkdown);
  const insertionPoint = originalMarkdown.indexOf('章');
  const editedMarkdown = `${originalMarkdown.slice(0, insertionPoint)}改${originalMarkdown.slice(insertionPoint)}`;
  const command = saveCommand(
    project.id,
    initial.document.id,
    initial.revision.id,
    editedMarkdown,
    [{ fromUtf16: insertionPoint, toUtf16: insertionPoint, insert: '改' }],
    'save-once',
  );

  const saved = await persistence.transaction(transaction => transaction.saveDocument(command));
  const replay = await persistence.transaction(transaction => transaction.saveDocument(command));
  assert.equal(saved.revision.markdown, editedMarkdown);
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision.id, saved.revision.id);
  assert.equal(replay.document.headRevisionId, saved.revision.id);

  const badOffset = editedMarkdown.indexOf('😀') + 1;
  const invalidCommand = saveCommand(
    project.id,
    initial.document.id,
    saved.revision.id,
    `${editedMarkdown.slice(0, badOffset)}?${editedMarkdown.slice(badOffset)}`,
    [{ fromUtf16: badOffset, toUtf16: badOffset, insert: '?' }],
    'split-surrogate',
  );
  await assert.rejects(
    persistence.transaction(transaction => transaction.saveDocument(invalidCommand)),
    (error: unknown) => error instanceof PersistenceError && error.code === 'validation',
  );
  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.createDocument({
        projectId: project.id,
        kind: 'scene',
        title: 'Lone surrogate',
        orderKey: '2',
        markdown: 'x\ud800y',
        authorId: 'author',
        idempotencyKey: 'create-lone-surrogate',
      }),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'validation',
  );
  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.saveDocument(
        saveCommand(
          project.id,
          initial.document.id,
          saved.revision.id,
          `${editedMarkdown}!`,
          [{ fromUtf16: editedMarkdown.length, toUtf16: editedMarkdown.length, insert: '!' }],
          'k'.repeat(4000) + randomBytes(4000).toString('hex'),
        ),
      ),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'validation',
    'a key beyond the index row limit is a client error',
  );

  const restored = await persistence.transaction(transaction =>
    transaction.restoreDocumentRevision({
      projectId: project.id,
      documentId: initial.document.id,
      baseRevisionId: saved.revision.id,
      sourceRevisionId: initial.revision.id,
      authorId: 'author',
      idempotencyKey: 'restore-once',
    }),
  );
  assert.equal(restored.revision.markdown, originalMarkdown);
  assert.equal(restored.revision.parentRevisionId, saved.revision.id);
  assert.notEqual(restored.revision.id, initial.revision.id);

  const replayAfterRestore = await persistence.transaction(transaction => transaction.saveDocument(command));
  assert.equal(replayAfterRestore.replayed, true);
  assert.equal(replayAfterRestore.document.headRevisionId, saved.revision.id);
  assert.equal(
    (await persistence.read(reader => reader.getDocument(project.id, initial.document.id)))?.headRevisionId,
    restored.revision.id,
  );

  const firstPage = await persistence.read(reader => reader.listRevisions(project.id, initial.document.id, 1));
  assert.equal(firstPage.revisions.length, 1);
  assert.ok(firstPage.nextBefore);
  const secondPage = await persistence.read(reader =>
    reader.listRevisions(project.id, initial.document.id, 1, firstPage.nextBefore ?? undefined),
  );
  assert.equal(secondPage.revisions.length, 1);
  assert.notEqual(firstPage.revisions[0]?.id, secondPage.revisions[0]?.id);

  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.saveDocument({ ...command, idempotencyKey: 'save-once', changes: [], resultingSha256: sha256('') }),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'idempotency_conflict',
  );
});

test('evidence anchor updates reject a different document without treating its version as stale', async () => {
  const project = await createProject(`anchor-document-binding-${randomUUID()}`);
  const first = await createDocument(project.id, 'ABCDEF');
  const other = await createDocument(project.id, 'ABCDEF');
  const evidenceId = randomUUID() as EvidenceId;
  const original = await persistence.transaction(transaction =>
    transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: first.document.id,
      revisionId: first.revision.id,
      fromUtf16: 1,
      toUtf16: 3,
      quoteSha256: sha256('BC'),
      status: 'proposed',
      expectedVersion: null,
    }),
  );
  const changedDocument = {
    projectId: project.id,
    id: evidenceId,
    documentId: other.document.id,
    revisionId: other.revision.id,
    fromUtf16: 1,
    toUtf16: 3,
    quoteSha256: sha256('BC'),
    status: 'confirmed' as const,
    expectedVersion: original.version,
  };
  await assert.rejects(
    persistence.transaction(transaction => transaction.saveEvidenceAnchor(changedDocument)),
    (error: unknown) => error instanceof PersistenceError && error.code === 'not_found',
  );
  assert.equal((await persistence.read(reader => reader.getEvidenceAnchor(project.id, evidenceId)))?.documentId, first.document.id);
  assert.equal((await persistence.read(reader => reader.listEvidenceHistory(project.id, evidenceId))).length, 1);

  const updated = await persistence.transaction(transaction =>
    transaction.saveEvidenceAnchor({
      ...changedDocument,
      documentId: first.document.id,
      revisionId: first.revision.id,
    }),
  );
  assert.equal(updated.version, original.version + 1);
  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.saveEvidenceAnchor({
        ...changedDocument,
        documentId: first.document.id,
        revisionId: first.revision.id,
      }),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict',
  );
  assert.equal((await persistence.read(reader => reader.listEvidenceHistory(project.id, evidenceId))).length, 2);
});

test('native restore of identical text keeps confirmed evidence and mentions', async () => {
  const project = await createProject(`native-restore-anchor-${randomUUID()}`);
  const initial = await createDocument(project.id, 'ABCDEF');
  const evidenceId = randomUUID() as EvidenceId;
  const nodeId = randomUUID() as KnowledgeNodeId;
  await persistence.transaction(async transaction => {
    await transaction.saveKnowledgeNode({
      projectId: project.id,
      id: nodeId,
      type: 'character',
      name: 'Entity',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: initial.document.id,
      revisionId: initial.revision.id,
      fromUtf16: 1,
      toUtf16: 3,
      quoteSha256: sha256('BC'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveMentionLink({
      projectId: project.id,
      evidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    });
  });
  const duplicate = await persistence.transaction(transaction =>
    transaction.saveDocument(saveCommand(project.id, initial.document.id, initial.revision.id, 'ABCDEF', [], 'native-identical-save')),
  );
  const restored = await persistence.transaction(transaction =>
    transaction.restoreDocumentRevision({
      projectId: project.id,
      documentId: initial.document.id,
      baseRevisionId: duplicate.revision.id,
      sourceRevisionId: initial.revision.id,
      authorId: 'author',
      idempotencyKey: 'native-identical-restore',
    }),
  );
  const state = await persistence.read(async reader => ({
    anchor: await reader.getEvidenceAnchor(project.id, evidenceId),
    links: await reader.listMentionLinks(project.id, evidenceId),
    history: await reader.listEvidenceHistory(project.id, evidenceId),
  }));
  assert.equal(restored.revision.markdown, 'ABCDEF');
  assert.equal(state.anchor?.revisionId, restored.revision.id);
  assert.equal(state.anchor?.fromUtf16, 1);
  assert.equal(state.anchor?.toUtf16, 3);
  assert.equal(state.anchor?.quoteSha256, sha256('BC'));
  assert.equal(state.anchor?.status, 'confirmed');
  assert.equal(state.links[0]?.status, 'confirmed');
  assert.equal(state.history.length, 3);

  const changedSource = await createDocument(project.id, 'ABXDEF');
  const changed = await persistence.transaction(transaction =>
    transaction.saveDocument(
      saveCommand(
        project.id,
        changedSource.document.id,
        changedSource.revision.id,
        'ABCDEF',
        [{ fromUtf16: 2, toUtf16: 3, insert: 'C' }],
        'native-changed-save',
      ),
    ),
  );
  const changedEvidence = randomUUID() as EvidenceId;
  const changedNode = randomUUID() as KnowledgeNodeId;
  await persistence.transaction(async transaction => {
    await transaction.saveKnowledgeNode({
      projectId: project.id,
      id: changedNode,
      type: 'character',
      name: 'Changed entity',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: changedEvidence,
      documentId: changedSource.document.id,
      revisionId: changed.revision.id,
      fromUtf16: 1,
      toUtf16: 3,
      quoteSha256: sha256('BC'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveMentionLink({
      projectId: project.id,
      evidenceId: changedEvidence,
      nodeId: changedNode,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    });
  });
  const changedRestore = await persistence.transaction(transaction =>
    transaction.restoreDocumentRevision({
      projectId: project.id,
      documentId: changedSource.document.id,
      baseRevisionId: changed.revision.id,
      sourceRevisionId: changedSource.revision.id,
      authorId: 'author',
      idempotencyKey: 'native-changed-restore',
    }),
  );
  const changedState = await persistence.read(async reader => ({
    anchor: await reader.getEvidenceAnchor(project.id, changedEvidence),
    links: await reader.listMentionLinks(project.id, changedEvidence),
  }));
  assert.equal(changedRestore.revision.markdown, 'ABXDEF');
  assert.equal(changedState.anchor?.status, 'needs_review');
  assert.equal(changedState.links[0]?.status, 'proposed');
});

test('native restore retains confirmed evidence across an unambiguous edit outside its range', async () => {
  const project = await createProject(`native-restore-unaffected-${randomUUID()}`);
  const initial = await createDocument(project.id, '😀文🧭証拠');
  const edited = await persistence.transaction(transaction =>
    transaction.saveDocument(
      saveCommand(project.id, initial.document.id, initial.revision.id, '😁🪶文🧭証拠', [{ fromUtf16: 0, toUtf16: 2, insert: '😁🪶' }]),
    ),
  );
  const evidenceId = randomUUID() as EvidenceId;
  const editedEvidenceId = randomUUID() as EvidenceId;
  const nodeId = randomUUID() as KnowledgeNodeId;
  await persistence.transaction(async transaction => {
    await transaction.saveKnowledgeNode({
      projectId: project.id,
      id: nodeId,
      type: 'character',
      name: 'Entity',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: initial.document.id,
      revisionId: edited.revision.id,
      fromUtf16: 5,
      toUtf16: 9,
      quoteSha256: sha256('🧭証拠'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: editedEvidenceId,
      documentId: initial.document.id,
      revisionId: edited.revision.id,
      fromUtf16: 2,
      toUtf16: 4,
      quoteSha256: sha256('🪶'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveMentionLink({
      projectId: project.id,
      evidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    });
  });

  const restored = await persistence.transaction(transaction =>
    transaction.restoreDocumentRevision({
      projectId: project.id,
      documentId: initial.document.id,
      baseRevisionId: edited.revision.id,
      sourceRevisionId: initial.revision.id,
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const state = await persistence.read(async reader => ({
    anchor: await reader.getEvidenceAnchor(project.id, evidenceId),
    editedAnchor: await reader.getEvidenceAnchor(project.id, editedEvidenceId),
    link: await reader.getMentionLink(project.id, evidenceId, nodeId),
    history: await reader.listEvidenceHistory(project.id, evidenceId),
  }));
  assert.equal(restored.revision.markdown, '😀文🧭証拠');
  assert.equal(state.anchor?.revisionId, restored.revision.id);
  assert.equal(state.anchor?.fromUtf16, 3);
  assert.equal(state.anchor?.toUtf16, 7);
  assert.equal(state.anchor?.quoteSha256, sha256('🧭証拠'));
  assert.equal(state.anchor?.status, 'confirmed');
  assert.equal(state.link?.status, 'confirmed');
  assert.equal(state.history.length, 2);
  assert.equal(state.history[1]?.revisionId, restored.revision.id);
  assert.equal(state.history[1]?.status, 'confirmed');
  assert.equal(state.editedAnchor?.status, 'needs_review');
  assert.equal(state.editedAnchor?.fromUtf16, 0);
  assert.equal(state.editedAnchor?.toUtf16, 2);
  assert.equal(state.editedAnchor?.quoteSha256, sha256('😀'));
});

test('native restore requires review when repeating text makes the retained anchor ambiguous', async () => {
  const project = await createProject(`native-restore-ambiguous-${randomUUID()}`);
  const initial = await createDocument(project.id, '前🧭後');
  const edited = await persistence.transaction(transaction =>
    transaction.saveDocument(
      saveCommand(project.id, initial.document.id, initial.revision.id, '前🧭🧭後', [{ fromUtf16: 3, toUtf16: 3, insert: '🧭' }]),
    ),
  );
  const evidenceId = randomUUID() as EvidenceId;
  await persistence.transaction(transaction =>
    transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: initial.document.id,
      revisionId: edited.revision.id,
      fromUtf16: 1,
      toUtf16: 3,
      quoteSha256: sha256('🧭'),
      status: 'confirmed',
      expectedVersion: null,
    }),
  );

  const restored = await persistence.transaction(transaction =>
    transaction.restoreDocumentRevision({
      projectId: project.id,
      documentId: initial.document.id,
      baseRevisionId: edited.revision.id,
      sourceRevisionId: initial.revision.id,
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const anchor = await persistence.read(reader => reader.getEvidenceAnchor(project.id, evidenceId));
  assert.equal(anchor?.revisionId, restored.revision.id);
  assert.equal(anchor?.status, 'needs_review');
  assert.equal(anchor?.fromUtf16, 1);
  assert.equal(anchor?.toUtf16, 3);
});

test('retired nodes and deleted documents take no new confirmed links while history stays', async () => {
  const project = await createProject(`retired-links-${randomUUID()}`);
  const { document, revision } = await createDocument(project.id, 'ABCDEF');
  const evidenceId = randomUUID() as EvidenceId;
  const sourceId = randomUUID() as KnowledgeNodeId;
  const targetId = randomUUID() as KnowledgeNodeId;
  const aliasId = randomUUID() as KnowledgeAliasId;
  const link = (nodeId: KnowledgeNodeId, status: 'confirmed' | 'proposed' | 'rejected') => ({
    projectId: project.id,
    evidenceId,
    nodeId,
    status,
    source: 'author',
    confidence: null,
    extractorVersion: null,
  });
  const alias = (nodeId: KnowledgeNodeId, status: 'confirmed' | 'proposed' | 'retired') => ({
    projectId: project.id,
    id: aliasId,
    nodeId,
    surface: 'Alias',
    normalized: 'alias',
    scope: null,
    status,
  });
  await persistence.transaction(async tx => {
    for (const id of [sourceId, targetId])
      await tx.saveKnowledgeNode({
        projectId: project.id,
        id,
        type: 'character',
        name: id,
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
    await tx.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: document.id,
      revisionId: revision.id,
      fromUtf16: 1,
      toUtf16: 3,
      quoteSha256: sha256('BC'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveMentionLink(link(sourceId, 'confirmed'));
    await tx.deleteDocument({ projectId: project.id, documentId: document.id, expectedVersion: document.version });
  });
  const rejected = (write: (tx: PersistenceTransaction) => Promise<unknown>) =>
    assert.rejects(persistence.transaction(write), (error: unknown) => error instanceof PersistenceError && error.code === 'validation');
  await rejected(tx => tx.saveMentionLink(link(targetId, 'confirmed')));

  // The merge relocates the historical mention of the deleted document and keeps the source row.
  await persistence.transaction(async tx => {
    const plan = await planKnowledgeMerge(tx, project.id, sourceId, targetId);
    await applyKnowledgeMerge(tx, project.id, sourceId, targetId, plan.projectVersion, plan.previewDigest, 'author');
  });
  await rejected(tx => tx.saveMentionLink(link(sourceId, 'confirmed')));
  await rejected(tx => tx.saveKnowledgeAlias(alias(sourceId, 'confirmed')));
  const statuses = () =>
    persistence.read(async reader =>
      Promise.all([sourceId, targetId].map(async id => (await reader.getMentionLink(project.id, evidenceId, id))?.status)),
    );
  assert.deepEqual(await statuses(), ['confirmed', 'confirmed']);
  await persistence.transaction(async tx => {
    await tx.saveMentionLink(link(sourceId, 'rejected'));
    await tx.saveKnowledgeAlias(alias(sourceId, 'proposed'));
    await tx.saveKnowledgeAlias(alias(sourceId, 'retired'));
  });
  assert.deepEqual(await statuses(), ['rejected', 'confirmed']);
});

test('document saves advance persistent anchors atomically and revoke stale mention confirmation', async () => {
  const project = await createProject(`anchor-follow-${randomUUID()}`);
  const initial = await createDocument(project.id, '前文 東京 の後文');
  const quoteStart = initial.revision.markdown.indexOf('東京');
  const nodeId = randomUUID() as KnowledgeNodeId;
  const evidenceId = randomUUID() as EvidenceId;
  await persistence.transaction(async transaction => {
    await transaction.saveKnowledgeNode({
      projectId: project.id,
      id: nodeId,
      type: 'character',
      name: '東京',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: initial.document.id,
      revisionId: initial.revision.id,
      fromUtf16: quoteStart,
      toUtf16: quoteStart + '東京'.length,
      quoteSha256: sha256('東京'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveMentionLink({
      projectId: project.id,
      evidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    });
  });

  const prefix = '😀追記';
  const afterPrefix = `${prefix}${initial.revision.markdown}`;
  const prefixSave = saveCommand(
    project.id,
    initial.document.id,
    initial.revision.id,
    afterPrefix,
    [{ fromUtf16: 0, toUtf16: 0, insert: prefix }],
    'anchor-shift',
  );
  const shifted = await persistence.transaction(transaction => transaction.saveDocument(prefixSave));
  let evidence = await persistence.read(async reader => ({
    anchor: await reader.getEvidenceAnchor(project.id, evidenceId),
    links: await reader.listMentionLinks(project.id, evidenceId),
    history: await reader.listEvidenceHistory(project.id, evidenceId),
    documentAnchors: await reader.listDocumentEvidence(project.id, initial.document.id, shifted.revision.id),
  }));
  assert.equal(evidence.anchor?.revisionId, shifted.revision.id);
  assert.equal(evidence.anchor?.fromUtf16, quoteStart + prefix.length);
  assert.equal(evidence.anchor?.toUtf16, quoteStart + prefix.length + '東京'.length);
  assert.equal(evidence.anchor?.status, 'confirmed');
  assert.equal(evidence.links[0]?.status, 'confirmed');
  assert.equal(evidence.history.length, 2);

  const range = { fromUtf16: present(evidence.anchor).fromUtf16, toUtf16: present(evidence.anchor).toUtf16 };
  const afterReplacement = `${afterPrefix.slice(0, range.fromUtf16)}大阪${afterPrefix.slice(range.toUtf16)}`;
  const replacementSave = saveCommand(
    project.id,
    initial.document.id,
    shifted.revision.id,
    afterReplacement,
    [{ ...range, insert: '大阪' }],
    'anchor-needs-review',
  );
  const reviewed = await persistence.transaction(transaction => transaction.saveDocument(replacementSave));
  evidence = await persistence.read(async reader => ({
    anchor: await reader.getEvidenceAnchor(project.id, evidenceId),
    links: await reader.listMentionLinks(project.id, evidenceId),
    history: await reader.listEvidenceHistory(project.id, evidenceId),
    documentAnchors: await reader.listDocumentEvidence(project.id, initial.document.id, reviewed.revision.id),
  }));
  assert.equal(evidence.anchor?.revisionId, reviewed.revision.id);
  assert.equal(evidence.anchor?.status, 'needs_review');
  assert.equal(evidence.anchor?.quoteSha256, sha256('大阪'));
  assert.equal(evidence.links[0]?.status, 'proposed');
  assert.equal(evidence.history.length, 3);

  const approved = await persistence.transaction(async tx => {
    const { changeSet } = await tx.createChangeSet({
      projectId: project.id,
      authorId: 'author',
      idempotencyKey: 'confirm-stale-mention',
      operations: [
        {
          type: 'evidence.mention.save',
          command: {
            projectId: project.id,
            evidenceId,
            nodeId,
            status: 'confirmed',
            source: 'author',
            confidence: 1,
            extractorVersion: null,
          },
        },
      ],
      readSet: [],
      writeSet: [{ resource: 'mention_link', id: `${evidenceId}:${nodeId}` }],
      provenance: {
        source: 'native-knowledge-service',
        actorId: 'author',
        details: { projectVersion: present(await tx.getProject(project.id)).version },
      },
    });
    return tx.approveChangeSet({
      projectId: project.id,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    });
  });
  await assert.rejects(
    persistence.transaction(tx =>
      tx.applyChangeSet({ projectId: project.id, changeSetId: approved.id, expectedVersion: approved.version }),
    ),
    { code: 'ANCHOR_REQUIRES_AUTHOR_CONFIRMATION' },
  );
  assert.equal((await persistence.read(tx => tx.getMentionLink(project.id, evidenceId, nodeId)))?.status, 'proposed');

  const currentAnchor = present(evidence.anchor);
  const afterDelete = `${afterReplacement.slice(0, currentAnchor.fromUtf16)}${afterReplacement.slice(currentAnchor.toUtf16)}`;
  const deleteSave = saveCommand(
    project.id,
    initial.document.id,
    reviewed.revision.id,
    afterDelete,
    [{ fromUtf16: currentAnchor.fromUtf16, toUtf16: currentAnchor.toUtf16, insert: '' }],
    'anchor-orphaned',
  );
  const deleted = await persistence.transaction(transaction => transaction.saveDocument(deleteSave));
  evidence = await persistence.read(async reader => ({
    anchor: await reader.getEvidenceAnchor(project.id, evidenceId),
    links: await reader.listMentionLinks(project.id, evidenceId),
    history: await reader.listEvidenceHistory(project.id, evidenceId),
    documentAnchors: await reader.listDocumentEvidence(project.id, initial.document.id, deleted.revision.id),
  }));
  assert.equal(evidence.anchor?.revisionId, deleted.revision.id);
  assert.equal(evidence.anchor?.status, 'orphaned');
  assert.equal(evidence.anchor?.fromUtf16, evidence.anchor?.toUtf16);
  assert.equal(evidence.history.length, 4);
  assert.equal(evidence.documentAnchors[0]?.status, 'orphaned');
});

test('later saves do not record empty history for evidence that is already orphaned', async () => {
  const project = await createProject(`orphan-history-${randomUUID()}`);
  const initial = await createDocument(project.id, '東京。');
  const evidenceId = randomUUID() as EvidenceId;
  await persistence.transaction(tx =>
    tx.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: initial.document.id,
      revisionId: initial.revision.id,
      fromUtf16: 0,
      toUtf16: 2,
      quoteSha256: sha256('東京'),
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  const deleted = await persistence.transaction(tx =>
    tx.saveDocument(saveCommand(project.id, initial.document.id, initial.revision.id, '。', [{ fromUtf16: 0, toUtf16: 2, insert: '' }])),
  );
  // An orphaned anchor may still select text; its positions stay on record until the range becomes empty.
  const selectingId = randomUUID() as EvidenceId;
  await persistence.transaction(tx =>
    tx.saveEvidenceAnchor({
      projectId: project.id,
      id: selectingId,
      documentId: initial.document.id,
      revisionId: deleted.revision.id,
      fromUtf16: 0,
      toUtf16: 1,
      quoteSha256: sha256('。'),
      status: 'orphaned',
      expectedVersion: null,
    }),
  );
  const appended = await persistence.transaction(tx =>
    tx.saveDocument(
      saveCommand(project.id, initial.document.id, deleted.revision.id, '。後', [{ fromUtf16: 1, toUtf16: 1, insert: '後' }]),
    ),
  );
  const state = await persistence.read(async reader => ({
    anchor: await reader.getEvidenceAnchor(project.id, evidenceId),
    history: await reader.listEvidenceHistory(project.id, evidenceId),
  }));
  assert.equal(state.anchor?.revisionId, appended.revision.id);
  assert.equal(state.anchor?.status, 'orphaned');
  assert.deepEqual(
    state.history.map(item => item.revisionId),
    [initial.revision.id, deleted.revision.id],
  );

  const emptied = await persistence.transaction(tx =>
    tx.saveDocument(saveCommand(project.id, initial.document.id, appended.revision.id, '後', [{ fromUtf16: 0, toUtf16: 1, insert: '' }])),
  );
  await persistence.transaction(tx =>
    tx.saveDocument(
      saveCommand(project.id, initial.document.id, emptied.revision.id, '後。', [{ fromUtf16: 1, toUtf16: 1, insert: '。' }]),
    ),
  );
  const selecting = await persistence.read(reader => reader.listEvidenceHistory(project.id, selectingId));
  assert.deepEqual(
    selecting.map(item => [item.revisionId, item.toUtf16 - item.fromUtf16]),
    [
      [deleted.revision.id, 1],
      [appended.revision.id, 1],
      [emptied.revision.id, 0],
    ],
  );
});

test('one save advances every anchor by its own outcome without a statement per anchor', async t => {
  const project = await createProject('batched evidence advance');
  const nodeId = randomUUID() as KnowledgeNodeId;
  await persistence.transaction(tx =>
    tx.saveKnowledgeNode({
      projectId: project.id,
      id: nodeId,
      type: 'character',
      name: '人物',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  const query = t.mock.method(Client.prototype, 'query');
  const saveWithAnchors = async (starts: readonly number[]) => {
    const initial = await createDocument(project.id, 'abcdefgh');
    const ids = starts.map(() => randomUUID() as EvidenceId);
    await persistence.transaction(async tx => {
      for (const [index, evidenceId] of ids.entries()) {
        const fromUtf16 = present(starts[index]);
        await tx.saveEvidenceAnchor({
          projectId: project.id,
          id: evidenceId,
          documentId: initial.document.id,
          revisionId: initial.revision.id,
          fromUtf16,
          toUtf16: fromUtf16 + 2,
          quoteSha256: sha256('abcdefgh'.slice(fromUtf16, fromUtf16 + 2)),
          status: 'confirmed',
          expectedVersion: null,
        });
        await tx.saveMentionLink({
          projectId: project.id,
          evidenceId,
          nodeId,
          status: 'confirmed',
          source: 'author',
          confidence: 1,
          extractorVersion: null,
        });
      }
    });
    const command = saveCommand(project.id, initial.document.id, initial.revision.id, 'abXfgh新', [
      { fromUtf16: 2, toUtf16: 4, insert: '' },
      { fromUtf16: 4, toUtf16: 5, insert: 'X' },
      { fromUtf16: 8, toUtf16: 8, insert: '新' },
    ]);
    const before = query.mock.callCount();
    const saved = await persistence.transaction(tx => tx.saveDocument(command));
    const statements = query.mock.callCount() - before;
    const outcomes = await persistence.read(async reader => {
      const result: unknown[] = [];
      for (const id of ids) {
        const anchor = present(await reader.getEvidenceAnchor(project.id, id));
        const history = await reader.listEvidenceHistory(project.id, id);
        const latest = present(history.at(-1));
        assert.equal(anchor.revisionId, saved.revision.id);
        assert.equal(anchor.version, 2);
        assert.deepEqual(
          history.map(item => item.revisionId),
          [initial.revision.id, saved.revision.id],
        );
        assert.deepEqual([latest.fromUtf16, latest.toUtf16, latest.status], [anchor.fromUtf16, anchor.toUtf16, anchor.status]);
        const mention = await reader.getMentionLink(project.id, id, nodeId);
        result.push([anchor.fromUtf16, anchor.toUtf16, anchor.quoteSha256, anchor.status, mention?.status]);
      }
      return result;
    });
    return { statements, outcomes };
  };

  const touchedOnly = await saveWithAnchors([4]);
  const mixed = await saveWithAnchors([6, 4, 0, 2]);
  assert.deepEqual(mixed.outcomes, [
    [4, 6, sha256('gh'), 'confirmed', 'confirmed'],
    [2, 4, sha256('Xf'), 'needs_review', 'proposed'],
    [0, 2, sha256('ab'), 'confirmed', 'confirmed'],
    [2, 2, sha256('cd'), 'orphaned', 'proposed'],
  ]);
  assert.equal(mixed.statements, touchedOnly.statements);
});

test('compound edits keep adjacent replacements outside the evidence they delete or revise', async () => {
  const project = await createProject('adjacent evidence edits');
  for (const replacement of ['', '新']) {
    const initial = await createDocument(project.id, 'abc');
    const id = randomUUID() as EvidenceId;
    await persistence.transaction(tx =>
      tx.saveEvidenceAnchor({
        projectId: project.id,
        id,
        documentId: initial.document.id,
        revisionId: initial.revision.id,
        fromUtf16: 1,
        toUtf16: 2,
        quoteSha256: sha256('b'),
        status: 'confirmed',
        expectedVersion: null,
      }),
    );
    const markdown = `前😀${replacement}後`;
    const command = saveCommand(project.id, initial.document.id, initial.revision.id, markdown, [
      { fromUtf16: 0, toUtf16: 1, insert: '前' },
      { fromUtf16: 1, toUtf16: 1, insert: '😀' },
      { fromUtf16: 1, toUtf16: 2, insert: replacement },
      { fromUtf16: 2, toUtf16: 3, insert: '後' },
    ]);
    const saved = await persistence.transaction(tx => tx.saveDocument(command));
    const anchor = await persistence.read(reader => reader.getEvidenceAnchor(project.id, id));
    assert.ok(anchor);
    assert.equal(anchor.revisionId, saved.revision.id);
    assert.equal(anchor.status, replacement ? 'needs_review' : 'orphaned');
    assert.deepEqual([anchor.fromUtf16, anchor.toUtf16], [3, 3 + replacement.length]);
    assert.equal(anchor.quoteSha256, sha256(replacement || 'b'));
  }
});

test('replacing a range keeps the evidence on the text the replacement leaves unchanged', async () => {
  const project = await createProject('narrowed evidence edits');
  const initial = await createDocument(project.id, '東京から大阪へ。京都を経て帰る。');
  const nodeId = randomUUID() as KnowledgeNodeId;
  const quotes = ['東京', '大阪', '京都', '帰る'].map(quote => ({ id: randomUUID() as EvidenceId, quote }));
  await persistence.transaction(async tx => {
    await tx.saveKnowledgeNode({
      projectId: project.id,
      id: nodeId,
      type: 'character',
      name: '人物',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    for (const { id, quote } of quotes) {
      const fromUtf16 = initial.revision.markdown.indexOf(quote);
      await tx.saveEvidenceAnchor({
        projectId: project.id,
        id,
        documentId: initial.document.id,
        revisionId: initial.revision.id,
        fromUtf16,
        toUtf16: fromUtf16 + quote.length,
        quoteSha256: sha256(quote),
        status: 'confirmed',
        expectedVersion: null,
      });
      await tx.saveMentionLink({
        projectId: project.id,
        evidenceId: id,
        nodeId,
        status: 'confirmed',
        source: 'author',
        confidence: 1,
        extractorVersion: null,
      });
    }
  });
  // Both sentences are sent as whole replacements, although only a name changes and another is deleted.
  const command = saveCommand(project.id, initial.document.id, initial.revision.id, '東京から神戸へ。を経て帰る。', [
    { fromUtf16: 0, toUtf16: 8, insert: '東京から神戸へ。' },
    { fromUtf16: 8, toUtf16: 16, insert: 'を経て帰る。' },
  ]);
  const saved = await persistence.transaction(tx => tx.saveDocument(command));
  const outcomes = await persistence.read(async reader => {
    const result: unknown[] = [];
    for (const { id } of quotes) {
      const anchor = present(await reader.getEvidenceAnchor(project.id, id));
      const mention = await reader.getMentionLink(project.id, id, nodeId);
      result.push([anchor.fromUtf16, anchor.toUtf16, anchor.quoteSha256, anchor.status, mention?.status]);
    }
    return result;
  });
  assert.deepEqual(outcomes, [
    [0, 2, sha256('東京'), 'confirmed', 'confirmed'],
    [4, 6, sha256('神戸'), 'needs_review', 'proposed'],
    [8, 8, sha256('京都'), 'orphaned', 'proposed'],
    [11, 13, sha256('帰る'), 'confirmed', 'confirmed'],
  ]);
  // Replacing the whole body is not narrowed: evidence on text it repeats still needs review.
  const rewritten = '東京から神戸へ。を経て帰った。';
  await persistence.transaction(tx =>
    tx.saveDocument(
      saveCommand(project.id, initial.document.id, saved.revision.id, rewritten, [
        { fromUtf16: 0, toUtf16: saved.revision.markdown.length, insert: rewritten },
      ]),
    ),
  );
  const kept = await persistence.read(reader => reader.getEvidenceAnchor(project.id, present(quotes[0]).id));
  assert.equal(kept?.status, 'needs_review');
});

test('concurrent exact retries replay one document creation and one edit', async () => {
  const project = await createProject(`retry-${randomUUID()}`);
  const creation: CreateDocumentCommand = {
    projectId: project.id,
    kind: 'scene',
    title: 'Retry-safe',
    orderKey: '0001',
    markdown: 'original',
    authorId: 'author',
    idempotencyKey: `create-${randomUUID()}`,
  };
  const created = await Promise.all([
    persistence.transaction(tx => tx.createDocument(creation)),
    persistence.transaction(tx => tx.createDocument(creation)),
  ]);
  assert.equal(present(created[0]).document.id, present(created[1]).document.id);
  assert.equal(present(created[0]).revision.id, present(created[1]).revision.id);
  assert.deepEqual(created.map(x => x.replayed).sort(), [false, true]);

  const command = saveCommand(
    project.id,
    present(created[0]).document.id,
    present(created[0]).revision.id,
    'original edited',
    [{ fromUtf16: 8, toUtf16: 8, insert: ' edited' }],
    `save-${randomUUID()}`,
  );
  const saved = await Promise.all([
    persistence.transaction(tx => tx.saveDocument(command)),
    persistence.transaction(tx => tx.saveDocument(command)),
  ]);
  assert.equal(present(saved[0]).revision.id, present(saved[1]).revision.id);
  assert.deepEqual(saved.map(x => x.replayed).sort(), [false, true]);
  const history = await persistence.read(reader => reader.listRevisions(project.id, present(created[0]).document.id, 10));
  assert.equal(history.revisions.length, 2);
});

test('concurrent document saves use compare-and-swap on the observed revision', async () => {
  const project = await createProject(`concurrency-${randomUUID()}`);
  const initial = await createDocument(project.id, 'base');
  const left = saveCommand(project.id, initial.document.id, initial.revision.id, 'leftbase', [
    { fromUtf16: 0, toUtf16: 0, insert: 'left' },
  ]);
  const right = saveCommand(project.id, initial.document.id, initial.revision.id, 'baseright', [
    { fromUtf16: 4, toUtf16: 4, insert: 'right' },
  ]);
  const results = await Promise.allSettled([
    persistence.transaction(transaction => transaction.saveDocument(left)),
    persistence.transaction(transaction => transaction.saveDocument(right)),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(rejected && rejected.status === 'rejected');
  assert.ok(rejected.reason instanceof PersistenceError);
  assert.equal(rejected.reason.code, 'conflict');

  const winner = results.find(result => result.status === 'fulfilled');
  assert.ok(winner);
  const durable = await persistence.read(async reader => ({
    head: await reader.getDocument(project.id, initial.document.id),
    history: await reader.listRevisions(project.id, initial.document.id, 10),
  }));
  assert.equal(durable.head?.headRevisionId, winner.value.revision.id);
  assert.deepEqual(
    durable.history.revisions.map(revision => revision.id),
    [winner.value.revision.id, initial.revision.id],
  );
});

test('transaction failures roll back document, revision and idempotency rows', async () => {
  const project = await createProject(`rollback-${randomUUID()}`);
  const beforeProject = await persistence.read(reader => reader.getProject(project.id));
  const documentId = randomUUID() as DocumentId;
  const command: CreateDocumentCommand = {
    projectId: project.id,
    documentId,
    kind: 'scene',
    title: 'Rolled back',
    orderKey: '0001',
    markdown: 'rollback body',
    authorId: 'author',
    idempotencyKey: 'rollback-create',
  };

  const failure = new Error('force rollback');
  await assert.rejects(
    persistence.transaction(async transaction => {
      await transaction.createDocument(command);
      throw failure;
    }),
    error => error === failure,
  );
  assert.equal(await persistence.read(reader => reader.getDocument(project.id, documentId)), undefined);
  assert.equal((await persistence.read(reader => reader.getProject(project.id)))?.version, beforeProject?.version);

  const retried = await persistence.transaction(transaction => transaction.createDocument(command));
  assert.equal(retried.document.id, documentId);
  assert.equal(retried.replayed, false);
});

test('ChangeSet application is atomic, versioned and idempotent', async () => {
  const project = await createProject(`changeset-${randomUUID()}`);
  const document = await createDocument(project.id, 'Evidence text');
  const failedNodeId = randomUUID() as KnowledgeNodeId;
  const failedChange = await persistence.transaction(transaction =>
    transaction.createChangeSet({
      projectId: project.id,
      authorId: 'author',
      idempotencyKey: 'failed-change-set',
      readSet: [],
      writeSet: [
        { resource: 'knowledge_node', id: failedNodeId },
        { resource: 'document', id: document.document.id },
      ],
      provenance: { source: 'author', actorId: 'author', details: { purpose: 'rollback test' } },
      operations: [
        {
          type: 'knowledge.node.save',
          command: {
            projectId: project.id,
            id: failedNodeId,
            type: 'character',
            name: 'Temporary',
            attributes: {},
            status: 'proposed',
            expectedVersion: null,
          },
        },
        {
          type: 'document.save',
          command: saveCommand(project.id, document.document.id, randomUUID() as RevisionId, 'bad', [], 'stale-save'),
        },
      ],
    }),
  );
  const approvedFailure = await persistence.transaction(transaction =>
    transaction.approveChangeSet({
      projectId: project.id,
      changeSetId: failedChange.changeSet.id,
      expectedVersion: failedChange.changeSet.version,
      approvedBy: 'author',
    }),
  );
  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.applyChangeSet({
        projectId: project.id,
        changeSetId: approvedFailure.id,
        expectedVersion: approvedFailure.version,
      }),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict',
  );
  assert.equal(await persistence.read(reader => reader.getKnowledgeNode(project.id, failedNodeId)), undefined);
  assert.equal((await persistence.read(reader => reader.getChangeSet(project.id, approvedFailure.id)))?.status, 'approved');

  const staleReadNodeId = randomUUID() as KnowledgeNodeId;
  const staleReadChange = await persistence.transaction(transaction =>
    transaction.createChangeSet({
      projectId: project.id,
      authorId: 'author',
      idempotencyKey: 'stale-read-set',
      operations: [
        {
          type: 'knowledge.node.save',
          command: {
            projectId: project.id,
            id: staleReadNodeId,
            type: 'character',
            name: 'Must not apply',
            attributes: {},
            status: 'proposed',
            expectedVersion: null,
          },
        },
      ],
      readSet: [
        {
          resource: 'document',
          id: document.document.id,
          expectedVersion: document.document.version,
          expectedRevisionId: randomUUID() as RevisionId,
        },
      ],
      writeSet: [{ resource: 'knowledge_node', id: staleReadNodeId }],
      provenance: { source: 'author', actorId: 'author', details: {} },
    }),
  );
  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.approveChangeSet({
        projectId: project.id,
        changeSetId: staleReadChange.changeSet.id,
        expectedVersion: staleReadChange.changeSet.version,
        approvedBy: 'author',
      }),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict',
  );
  assert.equal((await persistence.read(reader => reader.getChangeSet(project.id, staleReadChange.changeSet.id)))?.status, 'proposed');
  assert.equal(await persistence.read(reader => reader.getKnowledgeNode(project.id, staleReadNodeId)), undefined);

  // Grouped lookups keep the first failure in read-set order even when a later identity cannot be bound to SQL.
  const absentNodeId = randomUUID() as KnowledgeNodeId;
  const orderedChange = await persistence.transaction(transaction =>
    transaction.createChangeSet({
      projectId: project.id,
      authorId: 'author',
      idempotencyKey: randomUUID(),
      operations: [
        {
          type: 'knowledge.node.save',
          command: {
            projectId: project.id,
            id: absentNodeId,
            type: 'character',
            name: 'Must not apply',
            attributes: {},
            status: 'proposed',
            expectedVersion: null,
          },
        },
      ],
      readSet: [
        { resource: 'document', id: document.document.id.replaceAll('-', ''), expectedVersion: document.document.version },
        { resource: 'knowledge_node', id: absentNodeId, expectedVersion: 1 },
        { resource: 'document', id: document.document.id, expectedVersion: document.document.version + 1 },
        { resource: 'document', id: 'invalid-uuid', expectedVersion: null },
        { resource: 'mention_link', id: `invalid-uuid:${absentNodeId}`, expectedVersion: null },
        { resource: 'module_record', id: JSON.stringify(['test', 'invalid\0key']), expectedVersion: null },
        { resource: 'unsupported' as ChangeSetResource, id: absentNodeId, expectedVersion: null },
      ],
      writeSet: [{ resource: 'knowledge_node', id: absentNodeId }],
      provenance: { source: 'author', actorId: 'author', details: {} },
    }),
  );
  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.approveChangeSet({
        projectId: project.id,
        changeSetId: orderedChange.changeSet.id,
        expectedVersion: orderedChange.changeSet.version,
        approvedBy: 'author',
      }),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict' && error.details?.id === absentNodeId,
  );

  const nodeId = randomUUID() as KnowledgeNodeId;
  const secondNodeId = randomUUID() as KnowledgeNodeId;
  const evidenceId = randomUUID() as EvidenceId;
  const assertionId = randomUUID() as import('@codexia/persistence-contracts').AssertionId;
  const aliasId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId;
  const relationId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeRelationId;
  const anchorHash = sha256(document.revision.markdown);
  const operations: ChangeSetOperation[] = [
    {
      type: 'knowledge.node.save',
      command: {
        projectId: project.id,
        id: nodeId,
        type: 'character',
        name: 'Aoi',
        attributes: { canon: true },
        status: 'confirmed',
        expectedVersion: null,
      },
    },
    {
      type: 'knowledge.node.save',
      command: {
        projectId: project.id,
        id: secondNodeId,
        type: 'place',
        name: 'Station',
        attributes: {},
        status: 'proposed',
        expectedVersion: null,
      },
    },
    {
      type: 'knowledge.alias.save',
      command: {
        projectId: project.id,
        id: aliasId,
        nodeId,
        surface: 'あおい',
        normalized: 'あおい',
        scope: null,
        status: 'confirmed',
      },
    },
    {
      type: 'knowledge.relation.save',
      command: {
        projectId: project.id,
        id: relationId,
        sourceId: nodeId,
        targetId: secondNodeId,
        type: 'visits',
        attributes: {},
        validity: {},
        status: 'confirmed',
        expectedVersion: null,
      },
    },
    {
      type: 'evidence.anchor.save',
      command: {
        projectId: project.id,
        id: evidenceId,
        documentId: document.document.id,
        revisionId: document.revision.id,
        fromUtf16: 0,
        toUtf16: document.revision.markdown.length,
        quoteSha256: anchorHash,
        status: 'confirmed',
        expectedVersion: null,
      },
    },
    {
      type: 'evidence.mention.save',
      command: {
        projectId: project.id,
        evidenceId,
        nodeId,
        status: 'confirmed',
        source: 'author',
        confidence: 1,
        extractorVersion: null,
      },
    },
    {
      type: 'evidence.assertion.save',
      command: {
        projectId: project.id,
        id: assertionId,
        proposition: { subject: nodeId, predicate: 'visited', object: secondNodeId },
        modality: 'certain',
        perspective: 'author',
        narrativeTime: { scene: document.document.id },
        confidence: null,
        status: 'confirmed',
        expectedVersion: null,
      },
    },
    {
      type: 'evidence.assertion.link',
      command: {
        projectId: project.id,
        assertionId,
        evidenceId,
        role: 'supports',
      },
    },
  ];
  const change = await persistence.transaction(transaction =>
    transaction.createChangeSet({
      projectId: project.id,
      authorId: 'author',
      idempotencyKey: 'approved-canonical-change',
      operations,
      readSet: [
        {
          resource: 'document',
          id: document.document.id,
          expectedVersion: document.document.version,
          expectedRevisionId: document.revision.id,
        },
      ],
      writeSet: [
        { resource: 'knowledge_node', id: nodeId },
        { resource: 'knowledge_node', id: secondNodeId },
        { resource: 'knowledge_alias', id: aliasId },
        { resource: 'knowledge_relation', id: relationId },
        { resource: 'evidence_anchor', id: evidenceId },
        { resource: 'mention_link', id: `${evidenceId}:${nodeId}` },
        { resource: 'assertion', id: assertionId },
        { resource: 'assertion_evidence', id: `${assertionId}:${evidenceId}` },
      ],
      provenance: { source: 'author', actorId: 'author', details: { reason: 'reviewed narrative fact' } },
    }),
  );
  const replayedProposal = await persistence.transaction(transaction =>
    transaction.createChangeSet({
      projectId: project.id,
      authorId: 'author',
      idempotencyKey: 'approved-canonical-change',
      operations,
      readSet: [
        {
          resource: 'document',
          id: document.document.id,
          expectedVersion: document.document.version,
          expectedRevisionId: document.revision.id,
        },
      ],
      writeSet: [
        { resource: 'knowledge_node', id: nodeId },
        { resource: 'knowledge_node', id: secondNodeId },
        { resource: 'knowledge_alias', id: aliasId },
        { resource: 'knowledge_relation', id: relationId },
        { resource: 'evidence_anchor', id: evidenceId },
        { resource: 'mention_link', id: `${evidenceId}:${nodeId}` },
        { resource: 'assertion', id: assertionId },
        { resource: 'assertion_evidence', id: `${assertionId}:${evidenceId}` },
      ],
      provenance: { source: 'author', actorId: 'author', details: { reason: 'reviewed narrative fact' } },
    }),
  );
  assert.equal(replayedProposal.replayed, true);

  const approved = await persistence.transaction(transaction =>
    transaction.approveChangeSet({
      projectId: project.id,
      changeSetId: change.changeSet.id,
      expectedVersion: change.changeSet.version,
      approvedBy: 'author',
    }),
  );
  const applied = await persistence.transaction(transaction =>
    transaction.applyChangeSet({
      projectId: project.id,
      changeSetId: approved.id,
      expectedVersion: approved.version,
    }),
  );
  assert.equal(applied.changeSet.status, 'applied');
  assert.equal(applied.results.length, operations.length);
  const replayedApplication = await persistence.transaction(transaction =>
    transaction.applyChangeSet({
      projectId: project.id,
      changeSetId: approved.id,
      expectedVersion: approved.version,
    }),
  );
  assert.equal(replayedApplication.replayed, true);

  const readBack = await persistence.read(async reader => ({
    node: await reader.getKnowledgeNode(project.id, nodeId),
    aliases: await reader.listKnowledgeAliases(project.id, nodeId),
    relations: await reader.listKnowledgeRelations(project.id, nodeId),
    anchor: await reader.getEvidenceAnchor(project.id, evidenceId),
    history: await reader.listEvidenceHistory(project.id, evidenceId),
    mentions: await reader.listMentionLinks(project.id, evidenceId),
    assertion: await reader.getAssertion(project.id, assertionId),
    assertionEvidence: await reader.listAssertionEvidence(project.id, assertionId),
    appliedChangeSet: await reader.getChangeSet(project.id, change.changeSet.id),
  }));
  assert.equal(readBack.node?.status, 'confirmed');
  assert.equal(readBack.aliases.length, 1);
  assert.equal(readBack.relations.length, 1);
  assert.equal(readBack.anchor?.revisionId, document.revision.id);
  assert.equal(readBack.history.length, 1);
  assert.equal(readBack.mentions[0]?.nodeId, nodeId);
  assert.equal(readBack.assertion?.status, 'confirmed');
  assert.equal(readBack.assertionEvidence[0]?.role, 'supports');
  assert.equal(readBack.appliedChangeSet?.provenance.source, 'author');
  assert.equal(readBack.appliedChangeSet?.readSet[0]?.expectedRevisionId, document.revision.id);
  assert.equal(readBack.appliedChangeSet?.writeSet.length, operations.length);

  await persistence.transaction(async transaction => {
    await transaction.saveKnowledgeAlias({
      projectId: project.id,
      id: randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId,
      nodeId,
      surface: 'Aoi',
      normalized: 'aoi',
      scope: null,
      status: 'confirmed',
    });
    await transaction.saveKnowledgeAlias({
      projectId: project.id,
      id: randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId,
      nodeId: secondNodeId,
      surface: 'Station',
      normalized: 'station',
      scope: null,
      status: 'confirmed',
    });
    await transaction.saveMentionLink({
      projectId: project.id,
      evidenceId,
      nodeId: secondNodeId,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    });
  });
  const historicalDocument = await createDocument(project.id, 'Historical source quote');
  const latestHistoricalBody = 'A later revision has different text';
  const historicalEvidenceId = randomUUID() as EvidenceId;
  await persistence.transaction(async transaction => {
    await transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: historicalEvidenceId,
      documentId: historicalDocument.document.id,
      revisionId: historicalDocument.revision.id,
      fromUtf16: 0,
      toUtf16: historicalDocument.revision.markdown.length,
      quoteSha256: sha256(historicalDocument.revision.markdown),
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveMentionLink({
      projectId: project.id,
      evidenceId: historicalEvidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    });
  });
  const latestHistoricalRevision = await persistence.transaction(transaction =>
    transaction.saveDocument(
      saveCommand(project.id, historicalDocument.document.id, historicalDocument.revision.id, latestHistoricalBody, [
        { fromUtf16: 0, toUtf16: historicalDocument.revision.markdown.length, insert: latestHistoricalBody },
      ]),
    ),
  );

  // Both anchors have two assertion links, including a shared assertion.
  // A global LIMIT 1 would lose one parent; deduplication must not lose links.
  const additionalAssertionId = randomUUID() as import('@codexia/persistence-contracts').AssertionId;
  await persistence.transaction(async transaction => {
    await transaction.saveAssertion({
      projectId: project.id,
      id: additionalAssertionId,
      proposition: { subject: nodeId, predicate: 'recalls', object: secondNodeId },
      modality: 'certain',
      perspective: 'author',
      narrativeTime: {},
      confidence: null,
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.linkAssertionEvidence({ projectId: project.id, assertionId, evidenceId: historicalEvidenceId, role: 'supports' });
    for (const selectedEvidenceId of [evidenceId, historicalEvidenceId]) {
      await transaction.linkAssertionEvidence({
        projectId: project.id,
        assertionId: additionalAssertionId,
        evidenceId: selectedEvidenceId,
        role: 'supports',
      });
    }
  });
  // UUIDs are project-scoped, not globally unique. Seed colliding identities
  // and a foreign-only node with real dependent records in another project.
  const foreignProject = await createProject('Foreign batch projection');
  const foreignDocument = await createDocument(foreignProject.id, 'Foreign evidence must not enter the selected project');
  const foreignOnlyNodeId = randomUUID() as KnowledgeNodeId;
  await persistence.transaction(async transaction => {
    for (const id of [nodeId, foreignOnlyNodeId]) {
      await transaction.saveKnowledgeNode({
        projectId: foreignProject.id,
        id,
        type: 'character',
        name: 'Foreign node',
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
      await transaction.saveKnowledgeAlias({
        projectId: foreignProject.id,
        id: randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId,
        nodeId: id,
        surface: 'Foreign',
        normalized: 'foreign',
        scope: null,
        status: 'confirmed',
      });
    }
    await transaction.saveKnowledgeRelation({
      projectId: foreignProject.id,
      id: relationId,
      sourceId: nodeId,
      targetId: foreignOnlyNodeId,
      type: 'visits',
      attributes: {},
      validity: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.saveEvidenceAnchor({
      projectId: foreignProject.id,
      id: evidenceId,
      documentId: foreignDocument.document.id,
      revisionId: foreignDocument.revision.id,
      fromUtf16: 0,
      toUtf16: foreignDocument.revision.markdown.length,
      quoteSha256: sha256(foreignDocument.revision.markdown),
      status: 'confirmed',
      expectedVersion: null,
    });
    for (const id of [nodeId, foreignOnlyNodeId]) {
      await transaction.saveMentionLink({
        projectId: foreignProject.id,
        evidenceId,
        nodeId: id,
        status: 'confirmed',
        source: 'author',
        confidence: 1,
        extractorVersion: null,
      });
    }
    await transaction.saveAssertion({
      projectId: foreignProject.id,
      id: assertionId,
      proposition: { subject: 'foreign' },
      modality: 'certain',
      perspective: 'author',
      narrativeTime: {},
      confidence: null,
      status: 'confirmed',
      expectedVersion: null,
    });
    await transaction.linkAssertionEvidence({ projectId: foreignProject.id, assertionId, evidenceId, role: 'supports' });
  });

  const batchComparison = await persistence.read(async reader => {
    assert.ok(reader.readKnowledgeProjectionBatch);
    const readBatch = reader.readKnowledgeProjectionBatch.bind(reader);
    const limits = { aliasesPerNode: 1, relationsPerNode: 1, mentionsPerNode: 2, assertionsPerAnchor: 1 };
    const nodeIds = [nodeId, secondNodeId];
    const compare = async (selectedNodeIds: readonly KnowledgeNodeId[]) => {
      const batch = await readBatch(project.id, selectedNodeIds, limits);
      const singles = {
        aliases: [] as KnowledgeProjectionBatch['aliases'][number][],
        relations: [] as KnowledgeProjectionBatch['relations'][number][],
        mentions: [] as KnowledgeProjectionBatch['mentions'][number][],
        anchors: [] as KnowledgeProjectionBatch['anchors'][number][],
        revisions: [] as KnowledgeProjectionBatch['revisions'][number][],
        assertionEvidence: [] as KnowledgeProjectionBatch['assertionEvidence'][number][],
        assertions: [] as KnowledgeProjectionBatch['assertions'][number][],
      };
      for (const selectedNodeId of new Set(selectedNodeIds)) {
        for (const alias of await reader.listKnowledgeAliases(project.id, selectedNodeId, limits.aliasesPerNode)) {
          singles.aliases.push({ nodeId: selectedNodeId, alias });
        }
        for (const relation of await reader.listKnowledgeRelations(project.id, selectedNodeId, limits.relationsPerNode)) {
          singles.relations.push({ nodeId: selectedNodeId, relation });
        }
        singles.mentions.push(...(await reader.listNodeMentions(project.id, selectedNodeId, limits.mentionsPerNode)));
      }
      const revisions = new Set<string>();
      const assertions = new Set<string>();
      for (const evidenceId of [...new Set(singles.mentions.map(mention => mention.evidenceId))].sort()) {
        const anchor = await reader.getEvidenceAnchor(project.id, evidenceId);
        if (!anchor) continue;
        singles.anchors.push(anchor);
        const revisionKey = JSON.stringify([anchor.documentId, anchor.revisionId]);
        if (!revisions.has(revisionKey)) {
          revisions.add(revisionKey);
          const revision = await reader.getRevision(project.id, anchor.documentId, anchor.revisionId);
          if (revision) singles.revisions.push(revision);
        }
        for (const link of await reader.listEvidenceAssertions(project.id, evidenceId, limits.assertionsPerAnchor)) {
          singles.assertionEvidence.push({ evidenceId, link });
          if (!assertions.has(link.assertionId)) {
            assertions.add(link.assertionId);
            const assertion = await reader.getAssertion(project.id, link.assertionId);
            if (assertion) singles.assertions.push(assertion);
          }
        }
      }
      const sorted = (value: KnowledgeProjectionBatch): KnowledgeProjectionBatch => {
        const byJson = <T>(rows: readonly T[]): T[] =>
          [...rows].sort((left, right) => (JSON.stringify(left) ?? '').localeCompare(JSON.stringify(right) ?? ''));
        return {
          aliases: byJson(value.aliases),
          relations: byJson(value.relations),
          mentions: byJson(value.mentions),
          anchors: byJson(value.anchors),
          revisions: byJson(value.revisions),
          assertionEvidence: byJson(value.assertionEvidence),
          assertions: byJson(value.assertions),
        };
      };
      return { batch: sorted(batch), singles: sorted(singles) };
    };
    const ordinary = await compare(nodeIds);
    assert.deepEqual(ordinary.batch, ordinary.singles);
    for (const selectedNodeIds of [
      [],
      [randomUUID() as KnowledgeNodeId],
      [foreignOnlyNodeId],
      [secondNodeId, nodeId, nodeId, secondNodeId, foreignOnlyNodeId, randomUUID() as KnowledgeNodeId],
    ]) {
      const comparison = await compare(selectedNodeIds);
      assert.deepEqual(comparison.batch, comparison.singles, 'batch agrees with scoped, deduplicated single reads');
      const hasLocalNodes = selectedNodeIds.includes(nodeId) || selectedNodeIds.includes(secondNodeId);
      if (hasLocalNodes) assert.deepEqual(comparison.batch, ordinary.batch, 'duplicate and foreign keys do not change the local result');
      else
        for (const rows of Object.values(comparison.batch))
          assert.equal(rows.length, 0, 'empty, missing or foreign-only keys return no rows');
    }
    for (const selectedEvidenceId of [evidenceId, historicalEvidenceId]) {
      assert.equal(
        (await reader.listEvidenceAssertions(project.id, selectedEvidenceId, 2)).length,
        2,
        'both anchors actually contain more assertion links than the per-anchor limit',
      );
    }
    return ordinary;
  });
  assert.deepEqual(
    batchComparison.batch,
    batchComparison.singles,
    'bounded set reads enforce each parent limit and retain exact source revision mapping',
  );
  assert.equal(batchComparison.batch.aliases.length, 2, 'a limit of one applies to both parents instead of truncating the whole batch');
  assert.equal(batchComparison.batch.relations.length, 2, 'a relation joining two selected nodes is mapped once to each parent');
  assert.deepEqual(
    batchComparison.batch.assertionEvidence.map(item => item.evidenceId).sort(),
    [evidenceId, historicalEvidenceId].sort(),
    'a limit of one returns one link for each anchor',
  );
  assert.equal(
    batchComparison.batch.assertions.length,
    1,
    'the same selected assertion is fetched once while its two evidence links remain distinct',
  );
  assert.equal(
    batchComparison.batch.anchors.find(anchor => anchor.id === historicalEvidenceId)?.revisionId,
    latestHistoricalRevision.revision.id,
    "the batch keeps the anchor's exact source revision",
  );
  assert.equal(
    batchComparison.batch.revisions.find(revision => revision.documentId === historicalDocument.document.id)?.markdown,
    latestHistoricalBody,
    'the batch maps its source revision for the correct document',
  );

  const reviewedAnchor = await persistence.transaction(transaction =>
    transaction.saveEvidenceAnchor({
      projectId: project.id,
      id: evidenceId,
      documentId: document.document.id,
      revisionId: document.revision.id,
      fromUtf16: 0,
      toUtf16: document.revision.markdown.length,
      quoteSha256: anchorHash,
      status: 'needs_review',
      expectedVersion: 1,
    }),
  );
  assert.equal(reviewedAnchor.version, 2);
  assert.equal((await persistence.read(reader => reader.listEvidenceHistory(project.id, evidenceId))).length, 2);
  await assert.rejects(
    persistence.transaction(transaction =>
      transaction.saveEvidenceAnchor({
        projectId: project.id,
        id: evidenceId,
        documentId: document.document.id,
        revisionId: document.revision.id,
        fromUtf16: 0,
        toUtf16: document.revision.markdown.length,
        quoteSha256: anchorHash,
        status: 'confirmed',
        expectedVersion: 1,
      }),
    ),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict',
  );

  const currentNode = present(readBack.node);
  const updates = ['Aoi', '青い'].map(name =>
    persistence.transaction(transaction =>
      transaction.saveKnowledgeNode({
        projectId: project.id,
        id: nodeId,
        type: 'character',
        name,
        attributes: { canon: true },
        status: 'confirmed',
        expectedVersion: currentNode.version,
      }),
    ),
  );
  const updateResults = await Promise.allSettled(updates);
  assert.equal(updateResults.filter(result => result.status === 'fulfilled').length, 1);
  const rejectedUpdate = updateResults.find(result => result.status === 'rejected');
  assert.ok(rejectedUpdate && rejectedUpdate.status === 'rejected');
  assert.ok(rejectedUpdate.reason instanceof PersistenceError);
  assert.equal(rejectedUpdate.reason.code, 'conflict');
});

test('project page preserves deterministic keyset order across more than 200 projects', async t => {
  const prefix = `pagination-${randomUUID()}-`;
  const rows = Array.from({ length: 205 }, (_, index) => ({ id: randomUUID(), title: `${prefix}${index}` }));
  t.after(async () => {
    await directPool.query('DELETE FROM project WHERE id = ANY($1::uuid[])', [rows.map(row => row.id)]);
  });
  await directPool.query(`INSERT INTO project(id,title) SELECT id,title FROM jsonb_to_recordset($1::jsonb) AS row(id uuid,title text)`, [
    JSON.stringify(rows),
  ]);
  const collected: string[] = [];
  let after: ProjectPageCursor | undefined;
  let pages = 0;
  for (;;) {
    const page = await persistence.read(reader => {
      assert.ok(reader.listProjectPage);
      return reader.listProjectPage(101, after);
    });
    assert.ok(page.length <= 101);
    collected.push(...page.filter(project => project.title.startsWith(prefix)).map(project => project.id));
    pages++;
    if (page.length < 101) break;
    const last = present(page.at(-1));
    after = { updatedAt: last.updatedAt, id: last.id };
  }
  assert.ok(pages >= 3, '205 projects must cross the default page boundary');
  assert.deepEqual(new Set(collected), new Set(rows.map(row => row.id)));
  assert.equal(collected.length, rows.length, 'pages must not repeat project identities');
});

test('portable module inventory omits arbitrarily many retained authority records without reading their bodies', async () => {
  const project = await createProject('Portable authority inventory');
  // Keep synthetic retained records strictly below the current project version.
  // Subsequent integration suites must never treat them as a current snapshot.
  await directPool.query('UPDATE project SET version=10002 WHERE id=$1', [project.id]);
  await directPool.query(
    `INSERT INTO module_record(project_id,module_id,key,value)
    SELECT $1,'core.authority.snapshots','snapshot:' || n, '{"private":"internal"}'::jsonb
    FROM generate_series(1,10001) AS n`,
    [project.id],
  );
  await persistence.transaction(tx =>
    tx.saveModuleRecord({ projectId: project.id, moduleId: 'story', key: 'author-note', value: { text: 'keep' }, expectedVersion: null }),
  );
  await directPool.query(
    `INSERT INTO module_record(project_id,module_id,key,value)
    SELECT $1,'story','note:' || lpad(n::text, 3, '0'), jsonb_build_object('text', n)
    FROM generate_series(1,130) AS n`,
    [project.id],
  );
  const result = await persistence.read(async reader => {
    const { records, omittedAuthorityModules } = await reader.listPortableModuleRecords(project.id, 10_001);
    const retained: ModuleRecord[] = [];
    for await (const record of records) retained.push(record);
    return { records: retained, omittedAuthorityModules };
  });
  assert.deepEqual(result.omittedAuthorityModules, ['core.authority.snapshots']);
  // Two more namespaces with duplicate rows, plus another project that must stay invisible.
  const other = await createProject('Other authority inventory');
  await directPool.query(
    `INSERT INTO module_record(project_id,module_id,key,value)
    SELECT row.project_id,row.module_id,row.key,'{}'::jsonb
    FROM (VALUES ($1::uuid,'core.authority.b','1'),($1::uuid,'core.authority.b','2'),($1::uuid,'core.authority.a','1'),
                 ($2::uuid,'core.authority.0','1')) AS row(project_id,module_id,key)`,
    [project.id, other.id],
  );
  const namespaces = ['core.authority.a', 'core.authority.b', 'core.authority.snapshots'];
  for (const limit of [0, 2, 3, 4]) {
    const page = await persistence.read(reader => reader.listPortableModuleRecords(project.id, limit));
    assert.deepEqual(page.omittedAuthorityModules, namespaces.slice(0, limit));
  }
  assert.deepEqual(
    result.records.map(item => [item.moduleId, item.key, item.value]),
    [
      ['story', 'author-note', { text: 'keep' }],
      ...Array.from({ length: 130 }, (_, index) => ['story', `note:${String(index + 1).padStart(3, '0')}`, { text: index + 1 }]),
    ],
  );
});

test('proposal application candidates return all exact approvals without the unrelated records', async () => {
  const project = await createProject('Application candidates');
  const other = await createProject('Other application candidates');
  const moduleId = 'core.authority.proposals';
  try {
    await directPool.query(
      `INSERT INTO module_record(project_id,module_id,key,value)
      SELECT $1,$2,'proposal:' || n, jsonb_build_object('approvedOperationIds', jsonb_build_array('op-other'))
      FROM generate_series(1,998) AS n`,
      [project.id, moduleId],
    );
    await directPool.query(
      `INSERT INTO module_record(project_id,module_id,key,value)
      VALUES ($1,$3,'proposal:z','{"approvedOperationIds":["op"]}'),
        ($1,$3,'proposal:a','{"approvedOperationIds":["another","op"]}'),
        ($2,$3,'proposal:other-project','{"approvedOperationIds":["op"]}'),
        ($1,'story','proposal:other-module','{"approvedOperationIds":["op"]}'),
        ($1,$3,'receipt:other-key','{"approvedOperationIds":["op"]}')`,
      [project.id, other.id, moduleId],
    );
    const actual = await persistence.transaction(async transaction => {
      await transaction.assertProjectVersion(project.id);
      return transaction.listProposalApplicationCandidates(project.id, moduleId, 'op');
    });
    assert.deepEqual(
      actual.map(record => record.key),
      ['proposal:a', 'proposal:z'],
    );
  } finally {
    await directPool.query('DELETE FROM module_record WHERE project_id = ANY($1::uuid[])', [[project.id, other.id]]);
    await directPool.query('DELETE FROM project WHERE id = ANY($1::uuid[])', [[project.id, other.id]]);
  }
});

test('[TEST-API-002-002] finite wait budgets: lock, pool saturation, idle transaction, statement and lost commit response recover safely', async t => {
  const bounded = createPostgresPersistence({
    connectionString,
    max: 3,
    connectionTimeoutMillis: 300,
    lock_timeout: 300,
    statement_timeout: 1_000,
    idle_in_transaction_session_timeout: 500,
  });
  t.after(() => bounded.close());
  const pool = (bounded as unknown as { pool: Pool }).pool;
  const unavailable = (error: unknown) => error instanceof PersistenceError && error.code === 'unavailable';
  const first = await createProject('Budget first');
  const second = await createProject('Budget second');
  const newDocument = (projectId: ProjectId, idempotencyKey = randomUUID()) => ({
    projectId,
    kind: 'scene' as const,
    title: 'Budget',
    orderKey: '0001',
    markdown: 'budget',
    authorId: 'author',
    idempotencyKey,
  });
  const activeDocuments = async (projectId: ProjectId) =>
    Number((await directPool.query('SELECT count(*) AS n FROM document WHERE project_id = $1', [projectId])).rows[0].n);

  // Default runtime pool carries the finite budgets; the bounded pool above proves they are enforced.
  const defaults = createPostgresPersistence(connectionString);
  t.after(() => defaults.close());
  const defaultPool = (defaults as unknown as { pool: Pool }).pool;
  const settings = await defaultPool.query(
    "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle",
  );
  assert.deepEqual(settings.rows[0], { lock: '5s', statement: '8s', idle: '10s' });

  // Same-project lock holder: the waiter fails within the budget, another project and health stay available, retry succeeds once released.
  const holder = await directPool.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [first.id]);
  try {
    const started = Date.now();
    const blocked = bounded.transaction(transaction => transaction.createDocument(newDocument(first.id)));
    const other = await bounded.transaction(transaction => transaction.createDocument(newDocument(second.id)));
    assert.ok(other.document.id);
    await bounded.checkHealth();
    await assert.rejects(blocked, unavailable);
    assert.ok(Date.now() - started < 3_000);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  assert.equal(await activeDocuments(first.id), 0);
  await bounded.transaction(transaction => transaction.createDocument(newDocument(first.id)));
  assert.equal(await activeDocuments(first.id), 1);

  // Pool saturation: connection acquisition is bounded and the pool recovers after release.
  const held = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  try {
    await assert.rejects(
      bounded.transaction(async () => undefined),
      unavailable,
    );
  } finally {
    for (const client of held) client.release();
  }
  await bounded.transaction(async () => undefined);

  // Idle in transaction: the server terminates the session, nothing is committed and the broken connection leaves the pool.
  await assert.rejects(
    bounded.transaction(async transaction => {
      await transaction.createDocument(newDocument(second.id));
      await new Promise(resolve => setTimeout(resolve, 1_200));
    }),
    unavailable,
  );
  assert.equal(await activeDocuments(second.id), 1);
  await bounded.transaction(async () => undefined);

  // Statement timeout rolls back and releases a usable connection.
  await assert.rejects(
    bounded.transaction(async transaction => {
      await transaction.createDocument(newDocument(second.id));
      await (transaction as unknown as { query(sql: string): Promise<unknown> }).query('SELECT pg_sleep(3)');
    }),
    unavailable,
  );
  assert.equal(await activeDocuments(second.id), 1);
  await bounded.transaction(async () => undefined);

  // Lost COMMIT response: the commit is durable but the caller sees unavailable; the same idempotency key replays the receipt without a duplicate.
  const lostKey = randomUUID();
  const realConnect = pool.connect.bind(pool) as () => Promise<import('pg').PoolClient>;
  let dropCommit = true;
  (pool as unknown as { connect: () => Promise<import('pg').PoolClient> }).connect = async () => {
    const client = await realConnect();
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
      const result = await query(...args);
      if (dropCommit && args[0] === 'COMMIT') throw Object.assign(new Error('connection reset after commit'), { code: 'ECONNRESET' });
      return result;
    };
    return client;
  };
  await assert.rejects(
    bounded.transaction(transaction => transaction.createDocument(newDocument(first.id, lostKey))),
    unavailable,
  );
  dropCommit = false;
  assert.equal(await activeDocuments(first.id), 2);
  const replay = await bounded.transaction(transaction => transaction.createDocument(newDocument(first.id, lostKey)));
  assert.equal(replay.replayed, true);
  assert.equal(await activeDocuments(first.id), 2);
});

test('Knowledge merge reads the complete related Assertion set at any depth regardless of unrelated project volume', async () => {
  const project = await createProject(`merge-assertions-${randomUUID()}`);
  const other = await createProject(`merge-assertions-other-${randomUUID()}`);
  const sourceId = randomUUID() as KnowledgeNodeId;
  const targetId = randomUUID() as KnowledgeNodeId;
  for (const [projectId, id, status] of [
    [project.id, sourceId, 'proposed'],
    [project.id, targetId, 'confirmed'],
    [other.id, sourceId, 'proposed'],
  ] as const)
    await persistence.transaction(transaction =>
      transaction.saveKnowledgeNode({ projectId, id, type: 'character', name: `n-${id}`, attributes: {}, status, expectedVersion: null }),
    );
  const insert = (projectId: string, proposition: unknown, narrativeTime: unknown, perspective: string) =>
    directPool.query(
      "INSERT INTO assertion (project_id, id, proposition, modality, perspective, narrative_time, status) VALUES ($1, $2, $3, 'certain', $4, $5, 'confirmed')",
      [projectId, randomUUID(), JSON.stringify(proposition), perspective, JSON.stringify(narrativeTime)],
    );
  await insert(project.id, { nodeId: sourceId }, {}, 'author');
  await insert(project.id, { nodeId: targetId, list: [{ deep: [sourceId] }] }, {}, 'author');
  await insert(project.id, { nodeId: targetId }, { at: [[sourceId]] }, 'author');
  await insert(project.id, { nodeId: targetId }, {}, sourceId);
  await insert(project.id, { nodeId: targetId, [sourceId]: 'key only' }, {}, 'author');
  await insert(other.id, { nodeId: sourceId }, {}, 'author');
  await directPool.query(
    `INSERT INTO assertion (project_id, id, proposition, modality, perspective, status)
     SELECT $1, gen_random_uuid(), jsonb_build_object('nodeId', gen_random_uuid()::text), 'certain', 'author', 'confirmed' FROM generate_series(1, 1001)`,
    [project.id],
  );

  const plan = await persistence.read(reader => planKnowledgeMerge(reader, project.id, sourceId, targetId));
  assert.equal(plan.assertions.length, 4);
  assert.deepEqual(plan.conflicts.filter(conflict => conflict.startsWith('Unsupported assertion reference')).length, 3);
  assert.equal(plan.conflicts.includes('Inventory exceeds safe complete merge bound'), false);

  await directPool.query(
    `INSERT INTO assertion (project_id, id, proposition, modality, perspective, status)
     SELECT $1, gen_random_uuid(), jsonb_build_object('nodeId', $2::text), 'certain', 'author', 'confirmed' FROM generate_series(1, 996)`,
    [project.id, sourceId],
  );
  const exact = await persistence.read(reader => planKnowledgeMerge(reader, project.id, sourceId, targetId));
  assert.equal(exact.assertions.length, 1000);
  assert.equal(exact.conflicts.includes('Inventory exceeds safe complete merge bound'), false);
  await insert(project.id, { nodeId: sourceId }, {}, 'author');
  const over = await persistence.read(reader => planKnowledgeMerge(reader, project.id, sourceId, targetId));
  assert.equal(over.conflicts.includes('Inventory exceeds safe complete merge bound'), true);
});

test('Knowledge merge preview and apply share one related set and reject a related Assertion added or removed after preview', async () => {
  const project = await createProject(`merge-race-${randomUUID()}`);
  const sourceId = randomUUID() as KnowledgeNodeId;
  const targetId = randomUUID() as KnowledgeNodeId;
  for (const [id, status] of [
    [sourceId, 'proposed'],
    [targetId, 'confirmed'],
  ] as const)
    await persistence.transaction(transaction =>
      transaction.saveKnowledgeNode({
        projectId: project.id,
        id,
        type: 'character',
        name: `n-${id}`,
        attributes: {},
        status,
        expectedVersion: null,
      }),
    );
  const insert = async (proposition: unknown) => {
    const id = randomUUID();
    await directPool.query(
      "INSERT INTO assertion (project_id, id, proposition, modality, perspective, status) VALUES ($1, $2, $3, 'certain', 'author', 'confirmed')",
      [project.id, id, JSON.stringify(proposition)],
    );
    return id;
  };
  await insert({ nodeId: sourceId });
  const preview = () => persistence.read(reader => planKnowledgeMerge(reader, project.id, sourceId, targetId));
  const apply = (digest: string, version: number) =>
    persistence.transaction(transaction => applyKnowledgeMerge(transaction, project.id, sourceId, targetId, version, digest, 'author'));

  const first = await preview();
  assert.equal((await preview()).previewDigest, first.previewDigest);
  assert.deepEqual(first.conflicts, []);

  const added = await insert({ nodeId: sourceId, note: 'late' });
  const afterAdd = await preview();
  assert.notEqual(afterAdd.previewDigest, first.previewDigest);
  await assert.rejects(apply(first.previewDigest, first.projectVersion), { code: 'conflict' });

  await directPool.query('DELETE FROM assertion WHERE project_id = $1 AND id = $2', [project.id, added]);
  const afterRemove = await preview();
  assert.equal(afterRemove.previewDigest, first.previewDigest);
  await insert({ nodeId: sourceId, other: 'second' });
  await assert.rejects(apply(first.previewDigest, first.projectVersion), { code: 'conflict' });

  const current = await preview();
  const result = await apply(current.previewDigest, current.projectVersion);
  assert.equal(result.source.status, 'retired');
  const movedSql = "SELECT count(*)::int AS n FROM assertion WHERE project_id = $1 AND proposition->>'nodeId' = $2";
  const moved = await directPool.query(movedSql, [project.id, targetId]);
  assert.equal(moved.rows[0].n, 2);
});

test('a Story ChangeSet applies source files and hierarchy attributes together or not at all', async () => {
  const project = await createProject(`story-changeset-${randomUUID()}`);
  const { document } = await createDocument(project.id, 'body');
  const path = 'bible/characters/hero/profile.yaml';
  const metadataPath = 'plot/volumes/v/chapters/c/scenes/s.yaml';
  await persistence.transaction(transaction =>
    transaction.saveHierarchyPathMapping({ projectId: project.id, documentId: document.id, metadataPath, metadata: {} }),
  );
  const propose = (idempotencyKey: string, source: string) =>
    persistence.transaction(async transaction => {
      const current = await transaction.getProject(project.id);
      assert.ok(current);
      return transaction.createChangeSet({
        projectId: project.id,
        authorId: 'author',
        idempotencyKey,
        readSet: [
          { resource: 'module_record', id: JSON.stringify(['core.artifacts', path]), expectedVersion: null },
          { resource: 'module_record', id: JSON.stringify(['core.document-paths', document.id]), expectedVersion: 1 },
        ],
        writeSet: [
          { resource: 'module_record', id: JSON.stringify(['core.artifacts', path]) },
          { resource: 'module_record', id: JSON.stringify(['core.document-paths', document.id]) },
        ],
        provenance: { source, actorId: 'author', details: { projectVersion: current.version } },
        operations: [
          {
            type: 'story.artifact.save',
            command: { projectId: project.id, path, content: 'id: hero\n', expectedVersion: null },
          },
          {
            type: 'story.hierarchy.save',
            command: {
              projectId: project.id,
              documentId: document.id,
              metadataPath,
              metadata: { pov: 'hero' },
              expectedVersion: 1,
            },
          },
        ],
      });
    });
  const stored = (moduleId: string, key: string) => persistence.read(reader => reader.getModuleRecord(project.id, moduleId, key));

  await assert.rejects(
    propose('wrong-source', 'author'),
    (error: unknown) => error instanceof PersistenceError && error.code === 'validation',
  );
  const { changeSet } = await propose('story', 'native-story-change');
  assert.equal(await stored('core.artifacts', path), undefined);
  const applied = await persistence.transaction(async transaction => {
    const approved = await transaction.approveChangeSet({
      projectId: project.id,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    });
    return transaction.applyChangeSet({ projectId: project.id, changeSetId: approved.id, expectedVersion: approved.version });
  });
  assert.equal(applied.changeSet.status, 'applied');
  assert.equal((await stored('core.artifacts', path))?.value.content, 'id: hero\n');
  assert.deepEqual((await stored('core.document-paths', document.id))?.value.metadata, { pov: 'hero' });
});

test('a hierarchy creation rejects reserved paths and claimed identities, and application rechecks them', async () => {
  const project = await createProject(`hierarchy-scope-${randomUUID()}`);
  const other = await createProject(`hierarchy-scope-other-${randomUUID()}`);
  const createVolume = async (projectId: ProjectId) =>
    (
      await persistence.transaction(transaction =>
        transaction.createDocument({
          projectId,
          kind: 'volume',
          title: 'Volume',
          orderKey: '0001',
          markdown: '',
          authorId: 'author',
          idempotencyKey: randomUUID(),
        }),
      )
    ).document;
  const volume = await createVolume(project.id);
  const otherVolume = await createVolume(other.id);
  const register = async (projectId: ProjectId, logicalId: string, metadataId: string) => {
    const { document } = await createDocument(projectId, 'body');
    await persistence.transaction(transaction =>
      transaction.saveHierarchyPathMapping({
        projectId,
        documentId: document.id,
        metadataPath: `plot/volumes/${volume.id}/chapters/${logicalId}/chapter.yaml`,
        metadata: { id: metadataId },
      }),
    );
    return document;
  };
  const remove = (document: { id: DocumentId; version: number }) =>
    persistence.transaction(transaction =>
      transaction.deleteDocument({ projectId: project.id, documentId: document.id, expectedVersion: document.version }),
    );
  const active = await register(project.id, 'active-path', 'claimed-id');
  await remove(await register(project.id, 'deleted-path', 'released-id'));
  await register(other.id, 'foreign-path', 'foreign-id');

  const chapter = (logicalId: string, parent = volume): ChangeSetOperation => ({
    type: 'document.create',
    command: {
      projectId: parent.projectId,
      documentId: randomUUID() as DocumentId,
      kind: 'chapter',
      parentId: parent.id,
      title: logicalId,
      orderKey: '0001',
      markdown: '',
      appendToEnd: true,
      authorId: 'author',
      idempotencyKey: randomUUID(),
    },
    hierarchy: { kind: 'chapter', logicalId, volume: { documentId: parent.id, lookupId: parent.id } },
  });
  const propose = (operations: ChangeSetOperation[]) =>
    persistence.transaction(async transaction => {
      const current = await transaction.getProject(project.id);
      assert.ok(current);
      return transaction.createChangeSet({
        projectId: project.id,
        authorId: 'author',
        idempotencyKey: randomUUID(),
        readSet: [],
        writeSet: operations.flatMap(operation => operationWriteTargets(operation)),
        provenance: { source: HIERARCHY_CREATE_SOURCE, actorId: 'author', details: { projectVersion: current.version } },
        operations,
      });
    });
  const conflictOn = (resource: string) => (error: unknown) =>
    error instanceof PersistenceError && error.code === 'conflict' && error.details?.resource === resource;

  await assert.rejects(propose([chapter('active-path')]), conflictOn('hierarchy_path_exists'));
  await assert.rejects(propose([chapter('deleted-path')]), conflictOn('hierarchy_path_reserved'));
  await assert.rejects(propose([chapter('claimed-id')]), conflictOn('hierarchy_id_exists'));
  await assert.rejects(propose([chapter(active.id)]), conflictOn('hierarchy_id_exists'));
  // Identities compare as exact text, and neither a deleted document nor another project claims one.
  for (const free of [active.id.toUpperCase(), 'released-id', 'foreign-id', 'foreign-path']) await propose([chapter(free)]);
  // A parent of another project is invisible to this project's read.
  await assert.rejects(
    propose([chapter('under-foreign-volume', { ...otherVolume, projectId: project.id })]),
    conflictOn('hierarchy_parent_changed'),
  );

  // One read covers a batch, including a child's identity and its manuscript path.
  const { document: manuscriptOwner } = await createDocument(project.id, 'body');
  await persistence.transaction(transaction =>
    transaction.saveHierarchyPathMapping({
      projectId: project.id,
      documentId: manuscriptOwner.id,
      metadataPath: 'plot/elsewhere.yaml',
      manuscriptPath: `manuscript/${volume.id}/batch/taken.md`,
      metadata: {},
    }),
  );
  const batch = (sceneId: string): ChangeSetOperation[] => {
    const parent = chapter('batch');
    assert.ok(parent.type === 'document.create' && parent.command.documentId);
    const chapterId = parent.command.documentId;
    return [
      parent,
      {
        type: 'document.create',
        command: {
          projectId: project.id,
          documentId: randomUUID() as DocumentId,
          kind: 'scene',
          parentId: chapterId,
          title: sceneId,
          orderKey: '0001',
          markdown: 'body',
          appendToEnd: true,
          authorId: 'author',
          idempotencyKey: randomUUID(),
        },
        hierarchy: {
          kind: 'scene',
          logicalId: sceneId,
          volume: { documentId: volume.id, lookupId: volume.id },
          chapter: { documentId: chapterId, lookupId: 'batch' },
        },
      },
    ];
  };
  await assert.rejects(propose(batch('taken')), conflictOn('hierarchy_path_exists'));
  await assert.rejects(propose(batch('claimed-id')), conflictOn('hierarchy_id_exists'));
  await propose(batch('open-scene'));

  // Two approved proposals for one identity: the project lock serializes application and the loser writes nothing.
  const approved: ChangeSet[] = [];
  for (const operations of [[chapter('raced')], [chapter('raced')]]) {
    const { changeSet } = await propose(operations);
    approved.push(
      await persistence.transaction(transaction =>
        transaction.approveChangeSet({
          projectId: project.id,
          changeSetId: changeSet.id,
          expectedVersion: changeSet.version,
          approvedBy: 'author',
        }),
      ),
    );
  }
  const results = await Promise.allSettled(
    approved.map(changeSet =>
      persistence.transaction(transaction =>
        transaction.applyChangeSet({ projectId: project.id, changeSetId: changeSet.id, expectedVersion: changeSet.version }),
      ),
    ),
  );
  const failures = results.filter(result => result.status === 'rejected');
  assert.equal(failures.length, 1);
  assert.ok(conflictOn('hierarchy_id_exists')(failures[0]?.reason));
  const chapters = await directPool.query("SELECT id FROM document WHERE project_id = $1 AND kind = 'chapter'", [project.id]);
  assert.equal(chapters.rowCount, 1);
});
