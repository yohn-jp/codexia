import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { DocumentId, ProjectId } from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema, inspectPostgresSchema } from './index.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL integration tests');

const persistence = createPostgresPersistence(connectionString);

before(async () => {
  if ((await inspectPostgresSchema(connectionString)).state !== 'converged') await initializeFreshPostgresSchema(connectionString);
});

after(() => persistence.close());

const createProject = (title: string) => persistence.transaction(transaction => transaction.createProject({ title }));

async function append(projectId: ProjectId, title: string, orderKey?: string, idempotencyKey = randomUUID()) {
  const command = { projectId, kind: 'scene', title, markdown: '', authorId: 'author', idempotencyKey };
  const written = await persistence.transaction(transaction =>
    transaction.createDocument(orderKey === undefined ? { ...command, orderKey: '0000', appendToEnd: true } : { ...command, orderKey }),
  );
  return written.document;
}

const siblingOrder = async (projectId: ProjectId) =>
  (await persistence.read(reader => reader.listDocuments(projectId, null))).map(document => [document.title, document.orderKey]);

test('a sibling position renumbers mixed-width, equal and non-numeric keys atomically', async () => {
  const project = await createProject('Positions');
  await append(project.id, 'a', '00000001');
  await append(project.id, 'b', '0000000002');
  await append(project.id, 'c', 'z');
  const d = await append(project.id, 'd', 'z');
  // As text, b's ten-digit key sorts before a's eight-digit key. c and d share a key, so their id breaks the tie.
  const place = (documentId: DocumentId, expectedVersion: number, position: number) =>
    persistence.transaction(transaction => transaction.updateDocument({ projectId: project.id, documentId, expectedVersion, position }));
  const titles = async () => (await siblingOrder(project.id)).map(([title]) => title);

  const first = await place(d.id, d.version, 1);
  assert.equal(first.orderKey, '0000000001');
  assert.equal(first.version, d.version + 1);
  // Only the other documents whose key, and therefore version, this update changed are reported.
  const current = await persistence.read(reader => reader.listDocuments(project.id, null));
  assert.deepEqual(
    first.renumbered?.map(row => [row.id, row.version]).sort(),
    current
      // b already holds the key of its place, so it keeps its version and is not reported.
      .filter(row => row.title === 'a' || row.title === 'c')
      .map(row => [row.id, row.version])
      .sort(),
  );
  assert.deepEqual(await titles(), ['d', 'b', 'a', 'c']);
  const middle = await place(d.id, first.version, 3);
  const unchanged = (await persistence.read(reader => reader.listDocuments(project.id, null))).find(row => row.title === 'c');
  assert.ok(!middle.renumbered?.some(row => row.id === unchanged?.id));
  assert.deepEqual(await titles(), ['b', 'a', 'd', 'c']);
  await place(d.id, middle.version, 99);
  assert.deepEqual(await titles(), ['b', 'a', 'c', 'd']);
  await assert.rejects(place(d.id, d.version, 1), { code: 'conflict' });
  await assert.rejects(place(d.id, d.version, 0), { code: 'validation' });
});

test('appending past the portable order key bound compacts siblings in place', async () => {
  for (const [length, compacted] of [
    [511, false],
    [512, true],
  ] as const) {
    const project = await createProject(`Order key ${length}`);
    await append(project.id, 'first', 'Z'.repeat(length));
    const retry = randomUUID();
    const second = await append(project.id, 'second', undefined, retry);
    assert.equal(second.orderKey, compacted ? '0000000002' : `${'Z'.repeat(length)}0`);
    assert.equal((await append(project.id, 'second', undefined, retry)).id, second.id);
    await Promise.all([append(project.id, 'third'), append(project.id, 'third')]);
    const order = await siblingOrder(project.id);
    assert.deepEqual(
      order.map(([title]) => title),
      ['first', 'second', 'third', 'third'],
    );
    assert.ok(order.every(([, key]) => (key?.length ?? 0) <= 512));
  }
});
