export { createPostgresPersistence, PostgresPersistence } from './postgres-store.js';
export type { SchemaConvergenceOptions, SchemaPlanApproval, SchemaRoleOptions } from './schema.js';
export {
  approvalDigest,
  assertPostgresSchemaConverged,
  convergeApplication,
  convergeBackupSchema,
  initializeFreshPostgresSchema,
  inspectPostgresSchema,
  packagedSchemaFingerprint,
  planPostgresSchemaChange,
  reconcilePostgresPrivileges,
  verifyPostgresSchema,
} from './schema.js';

import { Pool, type PoolConfig } from 'pg';

/** Pool for the host-state schemas (job history); the caller owns and ends it. */
export function createHostDatabasePool(config: PoolConfig | string): Pool {
  return new Pool(typeof config === 'string' ? { connectionString: config } : config);
}
