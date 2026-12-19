import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type JsonObject, PersistenceError } from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema, inspectPostgresSchema } from './index.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL integration tests');

const persistence = createPostgresPersistence(connectionString);

before(async () => {
  if ((await inspectPostgresSchema(connectionString)).state !== 'converged') await initializeFreshPostgresSchema(connectionString);
});

after(() => persistence.close());

const isValidation = (error: unknown) => error instanceof PersistenceError && error.code === 'validation';

test('NUL を含む text・jsonb 値は PostgreSQL の 22021/22P05 ではなく validation として拒否する', async () => {
  const project = await persistence.transaction(tx => tx.createProject({ title: 'NUL rejection' }));
  const saveRecord = (key: string, value: JsonObject) =>
    persistence.transaction(tx => tx.saveModuleRecord({ projectId: project.id, moduleId: 'story', key, value, expectedVersion: null }));

  await assert.rejects(
    persistence.transaction(tx =>
      tx.createDocument({
        projectId: project.id,
        kind: 'scene',
        title: 'Scene',
        orderKey: '0001',
        markdown: 'a\u0000b',
        authorId: 'author',
        idempotencyKey: 'nul-document',
      }),
    ),
    isValidation,
  );
  await assert.rejects(saveRecord('nul-value', { text: 'a\u0000b' }), isValidation);
  await assert.rejects(saveRecord('nul\u0000key', { text: 'ok' }), isValidation);
});
