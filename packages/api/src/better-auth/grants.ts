import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { GenericEndpointContext } from '@better-auth/core';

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
