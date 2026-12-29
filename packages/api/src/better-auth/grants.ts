import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { GenericEndpointContext } from '@better-auth/core';
import { OFFLINE_ACCESS_SCOPE } from '@codexia/contracts';

type InternalAdapter = GenericEndpointContext['context']['internalAdapter'];

export const PASSKEY_BOOTSTRAP_VERIFICATION_ID = 'codexia:first-owner-passkey:v1';
export const PASSKEY_BOOTSTRAP_CONTEXT = 'codexia-first-owner-v1';
export const PASSKEY_OWNER_RECOVERY_CONTEXT = 'codexia-owner-recovery-v1';
/** Request headers carrying the operator grant to the Passkey registration endpoints. */
export const PASSKEY_ENROLLMENT_HEADER = 'x-codexia-owner-enrollment';
export const PASSKEY_RECOVERY_HEADER = 'x-codexia-owner-recovery';
/** First-owner enrollment and owner recovery grants share this lifetime; the 24h setup key is separate and owned by owner-setup. */
export const PASSKEY_GRANT_TTL_MS = 10 * 60 * 1000;

export function passkeyOwnerRecoveryVerificationId(ownerId: string): string {
  return `codexia:owner-passkey-recovery:v1:${ownerId}`;
}

function constantTimeEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function issueGrantToken(): { readonly token: string; readonly digest: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, digest: grantDigest(token) };
}

function grantDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

interface StoredGrant {
  readonly value: string;
  readonly expiresAt: Date;
}

function grantMatches(grant: StoredGrant | null | undefined, token: string): grant is StoredGrant {
  return Boolean(grant && token && constantTimeEqual(grant.value, grantDigest(token)));
}

/** Read-only check used before the WebAuthn ceremony. Nothing is consumed. */
export async function peekGrant(internalAdapter: InternalAdapter, verificationId: string, token: string): Promise<boolean> {
  const grant = await internalAdapter.findVerificationValue(verificationId);
  return Boolean(grant && grant.expiresAt.getTime() > Date.now() && grantMatches(grant, token));
}

/**
 * Atomically consume the single-use grant. The official adapter deletes the row and returns null
 * for an expired row; the explicit expiry check keeps that contract visible. A wrong token still burns the grant.
 */
export async function consumeGrant(internalAdapter: InternalAdapter, verificationId: string, token: string): Promise<boolean> {
  const grant = await internalAdapter.consumeVerificationValue(verificationId);
  return Boolean(grant && grant.expiresAt.getTime() > Date.now() && grantMatches(grant, token));
}

type CredentialAdapter = Parameters<Parameters<GenericEndpointContext['context']['adapter']['transaction']>[0]>[0];

/** Complete the provider's first-page-only logout cleanup before ON DELETE SET NULL removes the Session binding. */
export async function revokeSessionCredentials(adapter: CredentialAdapter, sessionId: string): Promise<void> {
  const revoked = new Date();
  const where = [
    { field: 'sessionId', value: sessionId },
    { field: 'revoked', value: null },
  ];
  await adapter.updateMany({ model: 'oauthAccessToken', where, update: { revoked } });
  let after: string | undefined;
  for (;;) {
    const rows = await adapter.findMany<{ id: string; scopes: string[] }>({
      model: 'oauthRefreshToken',
      where: [...where, ...(after ? [{ field: 'id', operator: 'gt' as const, value: after }] : [])],
      sortBy: { field: 'id', direction: 'asc' },
      limit: 100,
    });
    const ids = rows.filter(row => !row.scopes.includes(OFFLINE_ACCESS_SCOPE)).map(row => row.id);
    if (ids.length)
      await adapter.updateMany({
        model: 'oauthRefreshToken',
        where: [...where, { field: 'id', operator: 'in', value: ids }],
        update: { revoked },
      });
    if (rows.length < 100) break;
    after = rows.at(-1)?.id;
  }
}

/**
 * Delete unused codes, access tokens and whole refresh families: of one client (one user's, or every user's), or of one
 * user across every client.
 */
export async function revokeClientCredentials(
  transaction: CredentialAdapter,
  clientId: string | undefined,
  userId?: string,
): Promise<void> {
  if (clientId === undefined && userId === undefined) throw new Error('Credential revocation needs a client or a user');
  // Better Auth 1.7.x stores outstanding authorization codes in its
  // verification model as typed JSON. A code already issued before
  // withdrawal otherwise does not re-check consent at redemption.
  // Walk the provider's active code records without the default 100-row cap.
  // Select candidates by the typed value, not the provider's JSON key order or whitespace.
  const revokedAt = new Date();
  let after: string | undefined;
  while (true) {
    const rows = await transaction.findMany<{ id: string; value: string }>({
      model: 'verification',
      where: [
        { field: 'expiresAt', operator: 'gt', value: revokedAt },
        { field: 'value', operator: 'contains', value: '"authorization_code"' },
        ...(after ? [{ field: 'id', operator: 'gt' as const, value: after }] : []),
      ],
      sortBy: { field: 'id', direction: 'asc' },
      limit: 100,
    });
    if (!rows.length) break;
    const ids = rows
      .filter(row => {
        let value: unknown;
        try {
          value = JSON.parse(row.value);
        } catch {
          // Other verification records need not be JSON and cannot be redeemed as authorization codes.
          return false;
        }
        const record = value as { type?: unknown; userId?: unknown; query?: { client_id?: unknown } } | null;
        return (
          record?.type === 'authorization_code' &&
          (userId === undefined || record.userId === userId) &&
          (clientId === undefined || record.query?.client_id === clientId)
        );
      })
      .map(row => row.id);
    if (ids.length) {
      await transaction.deleteMany({ model: 'verification', where: [{ field: 'id', operator: 'in', value: ids }] });
    }
    after = rows.at(-1)?.id;
    if (rows.length < 100) break;
  }
  const grantWhere = [
    ...(clientId === undefined ? [] : [{ field: 'clientId', value: clientId }]),
    ...(userId === undefined ? [] : [{ field: 'userId', value: userId }]),
  ];
  await transaction.deleteMany({ model: 'oauthAccessToken', where: grantWhere });
  // Delete the full refresh family, including rotated rows with replay
  // responses; a revoked timestamp alone can leave replay state usable.
  await transaction.deleteMany({ model: 'oauthRefreshToken', where: grantWhere });
}
