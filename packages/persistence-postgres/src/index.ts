export {
  FactReviewError,
  overwritesFactReview,
  readFactReviewChoices,
  readFactReviews,
  saveFactReviewRecord,
  withFactReview,
} from './fact-reviews.js';
export { assertKnowledgeConfirmation, KnowledgeConfirmationError } from './knowledge-confirmation.js';
export {
  createPostgresPersistence,
  createRuntimePostgresPool,
  POSTGRES_WAIT_BUDGET,
  PostgresPersistence,
  runClientTransaction,
} from './postgres-store.js';
export type {
  PostgresMigration,
  PostgresMigrationOptions,
  PostgresMigrationPlanOptions,
  SchemaRoleOptions,
} from './schema.js';
export {
  applyPostgresMigration,
  assertPostgresSchemaConverged,
  convergeApplication,
  convergeBackupSchema,
  initializeFreshPostgresSchema,
  inspectPostgresSchema,
  observePostgresSchemaReceipt,
  packagedSchemaFingerprint,
  planPostgresMigration,
  reconcilePostgresPrivileges,
  verifyPostgresSchema,
} from './schema.js';

import type { Pool, PoolConfig } from 'pg';
import { createRuntimePostgresPool } from './postgres-store.js';

/** Pool for the host-state schemas (job history); the caller owns and ends it. */
export function createHostDatabasePool(config: PoolConfig | string): Pool {
  return createRuntimePostgresPool(config);
}
