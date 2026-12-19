import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { ProjectId, ProjectPageCursor } from '@codexia/persistence-contracts';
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

test('project page applies the allowed id set before paging with stable keyset order', async t => {
  const assigned = Array.from({ length: 5 }, () => randomUUID());
  const unassigned = randomUUID();
  const all = [...assigned, unassigned];
  t.after(async () => {
    await directPool.query('DELETE FROM project WHERE id = ANY($1::uuid[])', [all]);
  });
  await directPool.query(
    `INSERT INTO project(id,title,updated_at) SELECT id,'ids-' || id,'2026-01-01T00:00:00.000Z' FROM unnest($1::uuid[]) AS id`,
    [all],
  );
  const read = (limit: number, ids: readonly string[], after?: ProjectPageCursor) =>
    persistence.read(async reader => {
      if (!reader.listProjectPage) throw new Error('listProjectPage is unavailable');
      return reader.listProjectPage(limit, after, ids as readonly ProjectId[]);
    });

  assert.deepEqual(await read(10, []), []);
  assert.deepEqual(await read(10, ['not-a-uuid']), []);
  assert.deepEqual(await read(10, [randomUUID()]), []);

  const collected: string[] = [];
  let cursor: ProjectPageCursor | undefined;
  for (;;) {
    const page = await read(3, assigned, cursor);
    collected.push(...page.map(project => project.id));
    const last = page.at(-1);
    if (page.length < 3 || !last) break;
    cursor = { updatedAt: last.updatedAt, id: last.id };
  }
  assert.deepEqual(collected, [...assigned].sort(), 'same-timestamp rows page by id and exclude the unassigned project');
});
