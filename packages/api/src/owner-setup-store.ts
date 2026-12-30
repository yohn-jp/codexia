import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DBTransactionAdapter } from '@better-auth/core/db/adapter';
import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool } from 'pg';

import { readQueryAsset } from './query-assets.js';

const SQL_MIGRATE_OWNER_SETUP_CONSTRAINTS_DO_PG_CONSTRAINT = readQueryAsset(
  'owner-setup-store/migrate-owner-setup-constraints-do-pg-constraint',
);
const SQL_READ_OWNER_SETUP_SELECT_USER = readQueryAsset('owner-setup-store/read-owner-setup-select-user');
const SQL_ISSUE_OWNER_SETUP_GRANT_INSERT_OWNER_SETUP = readQueryAsset('owner-setup-store/issue-owner-setup-grant-insert-owner-setup');
const SQL_ISSUE_OWNER_SETUP_GRANT_UPDATE_OWNER_SETUP = readQueryAsset('owner-setup-store/issue-owner-setup-grant-update-owner-setup');
const SQL_OWNER_SETUP_TABLE_EXISTS_SELECT_STATEMENT = readQueryAsset('owner-setup-store/owner-setup-table-exists-select-statement');

const SETUP_ID = 'first-owner';
const MODEL = 'ownerSetup';

export const ownerSetupSchema = {
  modelName: 'owner_setup',
  fields: {
    grantId: { type: 'string', required: false, fieldName: 'grant_id' },
    grantDigest: { type: 'string', required: false, fieldName: 'grant_digest' },
    issuedAt: { type: 'date', required: false, fieldName: 'issued_at' },
    expiresAt: { type: 'date', required: false, fieldName: 'expires_at' },
    revokedAt: { type: 'date', required: false, fieldName: 'revoked_at' },
    consumedAt: { type: 'date', required: false, fieldName: 'consumed_at' },
    ownerId: { type: 'string', required: false, fieldName: 'owner_id' },
  },
} as const;

export interface SetupRegistration {
  readonly grantId: string;
  readonly ownerId: string;
  readonly name: string;
  readonly email: string;
  readonly ceremonyContext: string;
}

interface SetupRow {
  readonly grant_id: string | null;
  readonly grant_digest: string | null;
  readonly expires_at: Date | null;
  readonly consumed_at: Date | null;
  readonly owner_id: string | null;
  readonly owner_count: number;
  readonly has_owner_passkey: boolean;
}

export async function migrateOwnerSetupConstraints(pool: Pool): Promise<void> {
  // Better Auth creates the model. PostgreSQL enforces the installation singleton and
  // exact enrollment/grant transitions even across replicas.
  await pool.query(SQL_MIGRATE_OWNER_SETUP_CONSTRAINTS_DO_PG_CONSTRAINT);
}

export async function readOwnerSetup(pool: Pool): Promise<SetupRow | undefined> {
  const { rows } = await pool.query<SetupRow>(SQL_READ_OWNER_SETUP_SELECT_USER, [SETUP_ID]);
  return rows[0];
}

function digest(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function grantMatches(row: SetupRow | undefined, key: string): row is SetupRow & { grant_id: string; expires_at: Date } {
  if (
    !row?.grant_id ||
    !row.grant_digest ||
    !row.expires_at ||
    row.expires_at.getTime() <= Date.now() ||
    row.consumed_at ||
    row.owner_id ||
    row.owner_count !== 0
  )
    return false;
  return timingSafeEqual(Buffer.from(row.grant_digest, 'hex'), Buffer.from(digest(key), 'hex'));
}

export function grantIsPending(row: SetupRow | undefined, grantId: string): boolean {
  return Boolean(
    row?.grant_id === grantId &&
      row.expires_at &&
      row.expires_at.getTime() > Date.now() &&
      !row.consumed_at &&
      row.owner_count === 0 &&
      !row.owner_id,
  );
}

export async function consumeOwnerSetupGrant(adapter: DBTransactionAdapter, registration: SetupRegistration): Promise<void> {
  const now = new Date();
  const updated = await adapter.updateMany({
    model: MODEL,
    where: [
      { field: 'id', value: SETUP_ID },
      { field: 'grantId', value: registration.grantId },
      { field: 'expiresAt', operator: 'gt', value: now },
      { field: 'consumedAt', value: null },
      { field: 'ownerId', value: null },
    ],
    update: { consumedAt: now, ownerId: registration.ownerId },
  });
  const claimed =
    updated === 1
      ? await adapter.findOne<{ expiresAt: Date }>({
          model: MODEL,
          where: [{ field: 'id', value: SETUP_ID }],
        })
      : null;
  // A predicate evaluated before a concurrent transaction releases the row lock
  // must not permit a grant that has expired by the time it is claimed.
  if (
    !claimed ||
    claimed.expiresAt.getTime() <= Date.now() ||
    (await adapter.count({ model: 'user' })) !== 0 ||
    (await adapter.count({ model: 'passkey' })) !== 0 ||
    (await adapter.count({ model: 'account' })) !== 0
  ) {
    throw new Error('Setup was closed, expired, or no longer has an empty identity database');
  }
}

/** Run only through the protected fresh-install or independent reissue operation. */
export async function issueOwnerSetupGrant(
  pool: Pool,
  operation: { readonly freshInstall: true } | { readonly replaceGrantId: string },
  grantDigest: string,
): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/u.test(grantDigest)) throw new Error('Invalid enrollment digest');
  const client = await pool.connect();
  return runClientTransaction(client, async () => {
    // The grant row serializes issuance with the Better Auth enrollment transaction.
    // Identity writes from old operator registration are excluded by its host lock,
    // with the empty-user check in the ceremony retained as an independent guard.
    if ('freshInstall' in operation) {
      await client.query(SQL_ISSUE_OWNER_SETUP_GRANT_INSERT_OWNER_SETUP, [SETUP_ID]);
    }
    const grantId = randomUUID();
    const previousGrantId = 'replaceGrantId' in operation ? operation.replaceGrantId : null;
    const { rows } = await client.query<{ expires_at: Date }>(SQL_ISSUE_OWNER_SETUP_GRANT_UPDATE_OWNER_SETUP, [
      SETUP_ID,
      grantId,
      grantDigest,
      previousGrantId,
    ]);
    return rows.length === 1;
  });
}

export async function ownerSetupTableExists(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query<{ present: boolean }>(SQL_OWNER_SETUP_TABLE_EXISTS_SELECT_STATEMENT);
  return rows[0]?.present === true;
}

export async function installedSetupOwner(pool: Pool, configured: string | undefined): Promise<string> {
  const hasSetupTable = await ownerSetupTableExists(pool);
  if (hasSetupTable) {
    const setup = await readOwnerSetup(pool);
    if (
      !setup?.owner_id ||
      !setup.consumed_at ||
      !setup.has_owner_passkey ||
      setup.owner_count !== 1 ||
      (configured && configured !== setup.owner_id)
    ) {
      throw new Error('First-owner setup has not enrolled the single approved owner');
    }
    return setup.owner_id;
  }
  if (!configured) throw new Error('CODEXIA_OAUTH_OWNER_SUBJECT is required for an existing installation');
  return configured;
}
