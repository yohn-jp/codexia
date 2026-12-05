export {
  initializeFreshPostgresSchema,
  inspectFreshPostgresSchema,
  migratePostgresAdditiveSchema,
  migratePostgresDatabase,
  packagedMigrationFingerprint,
  reconcilePostgresPrivileges,
  runPostgresAdditiveMigrations,
  runPostgresMigrations,
  verifyPostgresSchema,
} from './migrate.js';
export type { MigrationRoleOptions } from './migrate.js';
export { createPostgresPersistence, PostgresPersistence } from './postgres-store.js';

import { Pool, type PoolConfig } from 'pg';

/** Pool for the host-state schemas (job history); the caller owns and ends it. */
export function createHostDatabasePool(config: PoolConfig | string): Pool {
  return new Pool(typeof config === 'string' ? { connectionString: config } : config);
}
