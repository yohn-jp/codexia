import type { AuthContext, BetterAuthOptions } from '@better-auth/core';
import { getCurrentAdapter, runWithTransaction } from '@better-auth/core/context';
import type { Pool } from 'pg';
import { ownerSetupTableExists } from '../owner-setup-store.js';
import { issueGrantToken, PASSKEY_BOOTSTRAP_VERIFICATION_ID, PASSKEY_GRANT_TTL_MS, passkeyOwnerRecoveryVerificationId } from './grants.js';

export interface PasskeyOwnerRecoveryGrant {
  token: string;
  ownerId: string;
  expiresInSeconds: number;
  recordedAt: Date;
  sessionsRevoked: number;
  accessGrantsRevoked: number;
  refreshGrantsRevoked: number;
}

/** Revoke every OAuth grant and session of the owner inside the caller's transaction. */
async function revokeOwnerCredentials<O extends BetterAuthOptions>(
  context: Pick<AuthContext<O>, 'adapter' | 'internalAdapter'>,
  ownerId: string,
  now: Date,
) {
  const adapter = await getCurrentAdapter(context.adapter);
  // Better Auth's session-delete hook intentionally preserves offline_access refresh rows.
  // Recovery revokes all OAuth grants for this owner, including those rows, before deleting sessions.
  const where = [
    { field: 'userId', value: ownerId },
    { field: 'revoked', value: null },
  ];
  const accessGrantsRevoked = await adapter.updateMany({ model: 'oauthAccessToken', where, update: { revoked: now } });
  const refreshGrantsRevoked = await adapter.count({ model: 'oauthRefreshToken', where });
  // Refresh rows are deleted, not flagged: replaying a flagged row is reuse, which would
  // revoke the whole client and owner family including grants issued after recovery.
  const owner = { field: 'userId', value: ownerId };
  await adapter.deleteMany({
    model: 'oauthAccessToken',
    where: [owner, { field: 'refreshId', operator: 'ne', value: null }],
  });
  await adapter.deleteMany({ model: 'oauthRefreshToken', where: [owner] });
  const sessionsRevoked = await adapter.count({ model: 'session', where: [{ field: 'userId', value: ownerId }] });
  await context.internalAdapter.deleteUserSessions(ownerId);
  return { sessionsRevoked, accessGrantsRevoked, refreshGrantsRevoked };
}

/**
 * Retire every Passkey the owner held before the replacement, and whatever signed in with one since the grant.
 * Call only inside the verified registration transaction, before the replacement is inserted: a failed
 * registration then keeps the previous Passkeys.
 */
export async function completePasskeyOwnerRecovery<O extends BetterAuthOptions>(
  context: Pick<AuthContext<O>, 'adapter' | 'internalAdapter'>,
  ownerId: string,
): Promise<void> {
  const now = new Date();
  const revoked = await revokeOwnerCredentials(context, ownerId, now);
  const adapter = await getCurrentAdapter(context.adapter);
  await adapter.deleteMany({ model: 'passkey', where: [{ field: 'userId', value: ownerId }] });
  // A completion row in the grant audit: it opens no grant window, so grant_expires_at equals recorded_at.
  await adapter.create({ model: 'passkeyRecoveryAudit', data: { ownerId, ...revoked, recordedAt: now, grantExpiresAt: now } });
}

/** Operator-granted first-owner enrollment grant for an empty authentication database. */
export async function issuePasskeyBootstrapGrant<O extends BetterAuthOptions>(context: AuthContext<O>, pool: Pool): Promise<string> {
  const users = await context.adapter.findMany({ model: 'user', limit: 1 });
  if (await ownerSetupTableExists(pool)) throw new Error('A first-owner setup deployment is already recorded');
  if (users.length > 0) {
    throw new Error('Passkey first-owner enrollment requires an empty authentication database');
  }
  const existing = await context.internalAdapter.findVerificationValue(PASSKEY_BOOTSTRAP_VERIFICATION_ID);
  if (existing && existing.expiresAt.getTime() > Date.now()) {
    throw new Error('A first-owner Passkey enrollment grant is already active; wait for expiry before replacing it');
  }
  if (existing) {
    await context.internalAdapter.consumeVerificationValue(PASSKEY_BOOTSTRAP_VERIFICATION_ID);
  }
  const { token, digest } = issueGrantToken();
  const reserved = await context.internalAdapter.reserveVerificationValue({
    identifier: PASSKEY_BOOTSTRAP_VERIFICATION_ID,
    value: digest,
    expiresAt: new Date(Date.now() + PASSKEY_GRANT_TTL_MS),
  });
  if (!reserved) throw new Error('Unable to reserve a single-use first-owner Passkey grant');
  return token;
}

/**
 * Issue the operator-granted owner recovery grant in one PostgreSQL transaction: the owner row lock,
 * duplicate-grant refusal, AT/RT/session revocation, grant creation and audit record commit or roll back together.
 */
export async function issuePasskeyOwnerRecoveryGrant<O extends BetterAuthOptions>(
  context: AuthContext<O>,
  pool: Pool,
  ownerId: string,
): Promise<PasskeyOwnerRecoveryGrant> {
  if (context.options.database !== pool) {
    throw new Error('Owner recovery requires the configured PostgreSQL database');
  }
  const { token, digest } = issueGrantToken();
  const verificationId = passkeyOwnerRecoveryVerificationId(ownerId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PASSKEY_GRANT_TTL_MS);
  let sessionsRevoked = 0;
  let accessGrantsRevoked = 0;
  let refreshGrantsRevoked = 0;

  await runWithTransaction(context.adapter, async () => {
    const adapter = await getCurrentAdapter(context.adapter);
    const owner = await adapter.findOne<{ id: string; updatedAt?: Date }>({
      model: 'user',
      where: [{ field: 'id', value: ownerId }],
    });
    if (!owner || owner.id !== ownerId) throw new Error('The configured owner does not exist');

    // Serialize operator grant issuance by taking a write lock on the configured owner row.
    if (
      (await adapter.updateMany({
        model: 'user',
        where: [{ field: 'id', value: ownerId }],
        update: { updatedAt: owner.updatedAt ?? now },
      })) !== 1
    )
      throw new Error('The configured owner could not be locked for recovery');

    const activeGrants = await adapter.count({
      model: 'verification',
      where: [
        { field: 'identifier', value: verificationId },
        { field: 'expiresAt', value: now, operator: 'gt' },
      ],
    });
    if (activeGrants > 0) {
      throw new Error('An owner recovery grant is already active; wait for expiry before requesting another');
    }

    ({ sessionsRevoked, accessGrantsRevoked, refreshGrantsRevoked } = await revokeOwnerCredentials(context, ownerId, now));
    await context.internalAdapter.deleteVerificationByIdentifier(verificationId);
    await context.internalAdapter.createVerificationValue({ identifier: verificationId, value: digest, expiresAt });
    await adapter.create({
      model: 'passkeyRecoveryAudit',
      data: {
        ownerId,
        sessionsRevoked,
        accessGrantsRevoked,
        refreshGrantsRevoked,
        recordedAt: now,
        grantExpiresAt: expiresAt,
      },
    });
  });

  return {
    token,
    ownerId,
    expiresInSeconds: PASSKEY_GRANT_TTL_MS / 1000,
    recordedAt: now,
    sessionsRevoked,
    accessGrantsRevoked,
    refreshGrantsRevoked,
  };
}
