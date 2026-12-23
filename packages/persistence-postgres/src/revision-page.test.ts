import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { DocumentId, ProjectId, RevisionId } from '@codexia/persistence-contracts';
import { Pool } from 'pg';
import { createPostgresPersistence, initializeFreshPostgresSchema, inspectPostgresSchema } from './index.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL integration tests');

const persistence = createPostgresPersistence(connectionString);
const directPool = new Pool({ connectionString });

before(async () => {
  if ((await inspectPostgresSchema(connectionString)).state !== 'converged') await initializeFreshPostgresSchema(connectionString);
});

after(async () => {
  await persistence.close();
  await directPool.end();
});

test('a pinned head bounds listed revisions and cursors to its own ancestry', async () => {
  const projectId = randomUUID() as ProjectId;
  const documentId = randomUUID() as DocumentId;
  const root = randomUUID() as RevisionId;
  const sibling = randomUUID() as RevisionId;
  // Both children share a timestamp so that only the ancestry constraint separates them.
  const head = randomUUID() as RevisionId;
  const client = await directPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO project(id,title) VALUES ($1,$2)', [projectId, 'revision page']);
    await client.query(`INSERT INTO document(project_id,id,kind,order_key,title,head_revision_id) VALUES ($1,$2,'scene','a','t',$3)`, [
      projectId,
      documentId,
      head,
    ]);
    for (const [id, parent, second] of [
      [root, null, 0],
      [sibling, root, 1],
      [head, root, 1],
    ] as const) {
      await client.query(
        `INSERT INTO document_revision(project_id,document_id,id,parent_revision_id,markdown,sha256,author_id,created_at)
         VALUES ($1,$2,$3,$4,'x',$5,'author',timestamptz '2026-01-01' + $6 * interval '1 second')`,
        [projectId, documentId, id, parent, 'a'.repeat(64), second],
      );
    }
    await client.query('COMMIT');
  } finally {
    client.release();
  }

  const page = (before?: string, project = projectId) =>
    persistence.read(reader => reader.listRevisionsThroughHead(project, documentId, 1, head, before));
  const first = await page();
  assert.deepEqual(
    first.revisions.map(revision => revision.id),
    [head],
  );
  const second = await page(first.nextBefore ?? undefined);
  assert.deepEqual(
    second.revisions.map(revision => revision.id),
    [root],
  );
  assert.equal(second.nextBefore, null);
  assert.deepEqual((await page(sibling)).revisions, []);
  assert.deepEqual((await page(undefined, randomUUID() as ProjectId)).revisions, []);
});

test('history summaries page like the full list and carry only the head of each body', async () => {
  const projectId = randomUUID() as ProjectId;
  const documentId = randomUUID() as DocumentId;
  const root = randomUUID() as RevisionId;
  const head = randomUUID() as RevisionId;
  // Supplementary characters: the preview is cut by code point, never inside a surrogate pair.
  const long = '𠮟'.repeat(800);
  const client = await directPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO project(id,title) VALUES ($1,$2)', [projectId, 'revision summaries']);
    await client.query(`INSERT INTO document(project_id,id,kind,order_key,title,head_revision_id) VALUES ($1,$2,'scene','a','t',$3)`, [
      projectId,
      documentId,
      head,
    ]);
    for (const [id, parent, markdown, second] of [
      [root, null, 'short', 0],
      [head, root, long, 1],
    ] as const) {
      await client.query(
        `INSERT INTO document_revision(project_id,document_id,id,parent_revision_id,markdown,sha256,author_id,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'author',timestamptz '2026-01-01' + $7 * interval '1 second')`,
        [projectId, documentId, id, parent, markdown, 'a'.repeat(64), second],
      );
    }
    await client.query('COMMIT');
  } finally {
    client.release();
  }

  const read = (before?: string) => persistence.read(reader => reader.listRevisions(projectId, documentId, 1, before));
  const full = await persistence.read(reader => reader.listRevisionsThroughHead(projectId, documentId, 1, head));
  const first = await read();
  assert.equal(first.nextBefore, full.nextBefore);
  assert.deepEqual(first.revisions, [{ ...full.revisions[0], markdown: undefined, preview: '𠮟'.repeat(701) }].map(stripBody));
  const second = await read(first.nextBefore ?? undefined);
  assert.deepEqual(
    second.revisions.map(revision => [revision.id, revision.preview]),
    [[root, 'short']],
  );
  assert.equal(second.nextBefore, null);
});

function stripBody<T extends { markdown?: string }>({ markdown: _, ...revision }: T) {
  return revision;
}
