import { CoreStore } from '../../packages/core/dist/index.js';
import {
  createPostgresPersistence,
  initializeFreshPostgresSchema,
  inspectPostgresSchema,
} from '../../packages/persistence-postgres/dist/index.js';
import { seedProjectFiles } from './seed-project-files.mjs';

/** Real PostgreSQL target; fixtures never create a Git persistence authority. */
export async function postgresFixture(files = {}, title = 'Module acceptance') {
  const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
  if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for module PostgreSQL acceptance');
  // Feature acceptance needs a converged database, not another physical proof of it (dedicated schema tests own that).
  if ((await inspectPostgresSchema(connectionString)).state !== 'converged') await initializeFreshPostgresSchema(connectionString);
  const persistence = createPostgresPersistence(connectionString);
  const store = new CoreStore({ persistence });
  const project = await store.createProject({ title });
  const applyFiles = changes => seedProjectFiles(persistence, project.id, changes);
  if (Object.keys(files).length) await applyFiles(files);
  return { store, persistence, project, applyFiles, close: () => persistence.close() };
}
