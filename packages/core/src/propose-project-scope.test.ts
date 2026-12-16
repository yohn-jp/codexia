import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { ChangeOperation } from '@codexia/contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import { CoreStore } from './index.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for Core PostgreSQL integration tests');
const persistence = createPostgresPersistence(connectionString);
const core = new CoreStore({ persistence });
before(() => initializeFreshPostgresSchema(connectionString));
after(() => persistence.close());

test('propose rejects an unknown project as project_not_found', async () => {
  const projectId = randomUUID();
  const operation: ChangeOperation = {
    id: randomUUID(),
    generation: 0,
    projectId,
    baseProjectVersion: 1,
    effect: 'metadata',
    reads: [],
    writes: [{ path: 'notes/a.md', revision: null, content: 'x' }],
    message: 'Write approved data',
  };
  await assert.rejects(
    core.propose(projectId, { id: randomUUID(), snapshot: { projectId, projectVersion: 1 }, source: 'author', operations: [operation] }),
    { status: 404, code: 'project_not_found' },
  );
});
