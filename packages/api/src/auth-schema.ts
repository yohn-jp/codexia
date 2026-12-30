import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';

const SQL_AUTH_SCHEMA_FINGERPRINT_WITH_PG_CLASS = readFileSync(
  new URL('../queries/auth-schema/auth-schema-fingerprint-with-pg-class.sql', import.meta.url),
  'utf8',
);

export const CODEXIA_AUTH_SCHEMA = 'codexia_auth';

// These catalogs come from fresh PostgreSQL 18 databases using the Better Auth
// migrations, with the setup constraints applied for the initial-install schema.

export async function authSchemaFingerprint(pool: Pool): Promise<string> {
  // One catalog snapshot. Compare logical definitions, independent of creation
  // order, relation OIDs, generated constraint/index names, and application data.
  const result = await pool.query<{ definition: string }>(SQL_AUTH_SCHEMA_FINGERPRINT_WITH_PG_CLASS, [CODEXIA_AUTH_SCHEMA]);
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(result.rows.map(row => row.definition)))
    .digest('hex')}`;
}

export async function verifyAuthSchema(pool: Pool, requireOwnerSetup = false): Promise<void> {
  const { setup: EXPECTED_SETUP_AUTH_SCHEMA, normal: EXPECTED_AUTH_SCHEMA } = JSON.parse(
    readFileSync(new URL('../schema/auth-catalog.json', import.meta.resolve('@codexia/persistence-postgres')), 'utf8'),
  );
  const installed = await authSchemaFingerprint(pool);
  if (installed !== EXPECTED_SETUP_AUTH_SCHEMA && (requireOwnerSetup || installed !== EXPECTED_AUTH_SCHEMA)) {
    throw new Error(`Better Auth schema requires explicit maintenance (observed ${installed})`);
  }
}
