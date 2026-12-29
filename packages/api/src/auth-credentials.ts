import { createHash } from 'node:crypto';

/** Non-secret identifiers used to bind a live stream to the credential that admitted it. */
export interface EventStreamAuthorization {
  readonly expiresAt: number;
  readonly sessionId?: string;
  readonly oauthTokenId?: string;
  readonly oauthGrantId?: string;
  /** Set for additional users only; their assignment changes end every stream of theirs. */
  readonly memberUserId?: string;
  /** Rejects once the credential is no longer accepted. Covers revocations made by another process. */
  readonly revalidate?: () => Promise<void>;
}

export type CredentialRevocation =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'oauth-token'; readonly oauthTokenId: string }
  | { readonly kind: 'oauth-grant'; readonly oauthGrantId: string }
  | { readonly kind: 'member'; readonly memberUserId: string };

export function oauthTokenId(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

export function oauthGrantId(issuer: string, subject: string, clientId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([issuer, subject, clientId]))
    .digest('base64url');
}
