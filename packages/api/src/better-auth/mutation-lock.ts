import { type CredentialRevocation, oauthGrantId, oauthTokenId } from '../auth-credentials.js';

// Single-writer queues are process-wide, like the single PostgreSQL authority they protect.
const passkeyDeletionQueues = new Map<string, Promise<void>>();
const oauthGrantQueues = new Map<string, Promise<void>>();

// The sole normal API writer serializes provider grant changes and withdrawal.
// The login callbacks may resume authorization from the provider's after hook.
// Session deletion revokes its tokens from a snapshot taken before the row is removed, so it must not
// interleave with a token issuance that is bound to the same session.
const OAUTH_GRANT_MUTATION_PATHS = new Set([
  '/oauth2/authorize',
  '/oauth2/consent',
  '/oauth2/continue',
  '/oauth2/token',
  '/oauth2/revoke',
  '/codexia/owner-security/revoke-consent',
  '/codexia/owner-security/mcp-clients/set',
  '/codexia/owner-security/mcp-clients/remove',
  '/codexia/member/mcp-clients/set',
  '/codexia/member/mcp-clients/remove',
  '/codexia/invitation/start',
  '/sign-out',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/sso/callback',
  '/passkey/verify-authentication',
  '/passkey/verify-registration',
  '/sign-in/sso',
]);

/**
 * Consent and delegation withdrawals also wait for a sign-in callback, which may resume an authorization and issue a
 * code. Token issuance does not wait, so a slow identity provider cannot delay the owner's own sign-in.
 */
const WITHDRAWAL_PATHS = new Set([
  '/codexia/owner-security/revoke-consent',
  '/codexia/owner-security/mcp-clients/set',
  '/codexia/owner-security/mcp-clients/remove',
  '/codexia/member/mcp-clients/set',
  '/codexia/member/mcp-clients/remove',
]);

/**
 * Ending a browser session takes the user's member lock first, so that a change which already checked the session
 * finishes before the withdrawal answers, and a later one sees it gone.
 */
const SESSION_END_PATHS = new Set([
  '/sign-out',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/codexia/owner-security/revoke-consent',
  '/codexia/member/mcp-clients/set',
  '/codexia/member/mcp-clients/remove',
]);

async function withAuthMutationLock<T>(queues: Map<string, Promise<void>>, key: string, action: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  queues.set(key, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (queues.get(key) === current) queues.delete(key);
  }
}

const memberQueues = new Map<string, Promise<void>>();
const ssoCallbackQueues = new Map<string, Promise<void>>();

/**
 * Serializes first sign-in and session creation against each other and against suspension. Acquired after a member lock
 * and before the OAuth grant lock. A queue of its own, so a slow
 * identity provider never delays the owner's Passkey or token requests.
 */
export function withSsoCallbackLock<T>(issuer: string, action: () => Promise<T>): Promise<T> {
  return withAuthMutationLock(ssoCallbackQueues, issuer, action);
}

/** Orders one additional user's business mutations against changes of that user's assignment or activation. */
export function withMemberMutationLock<T>(userId: string, action: () => Promise<T>): Promise<T> {
  return withAuthMutationLock(memberQueues, userId, action);
}

/** Resolves once the member changes queued before this call have finished. */
export async function settleMemberChanges(): Promise<void> {
  await Promise.all(memberQueues.values());
}

/** The sole normal writer orders direct MCP commits with every HTTP credential/permission mutation. */
export function withOAuthGrantMutationLock<T>(issuer: string, action: () => Promise<T>): Promise<T> {
  return withAuthMutationLock(oauthGrantQueues, issuer, action);
}

/** Holds off sign-in callbacks, then token and session mutations, while sessions and grants are withdrawn. */
export function withSessionWithdrawalLock<T>(issuer: string, action: () => Promise<T>): Promise<T> {
  return withSsoCallbackLock(issuer, () => withOAuthGrantMutationLock(issuer, action));
}

interface LockedAuth {
  readonly handler: (request: Request) => Promise<Response>;
  readonly api: {
    getSession(input: {
      headers: Headers;
      query?: { disableCookieCache?: boolean; disableRefresh?: boolean };
    }): Promise<{ user: { id: string } } | null>;
  };
}

interface CredentialRevocationHooks {
  readonly introspectAccessToken?: (token: string) => Promise<unknown>;
  readonly onCredentialRevocation?: (revocation: CredentialRevocation) => void;
}

async function requestFields(request: Request): Promise<Record<string, unknown>> {
  try {
    const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType === 'application/x-www-form-urlencoded') {
      const form = await request.clone().formData();
      return Object.fromEntries([...form.entries()].filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    }
    if (contentType === 'application/json') {
      const value: unknown = await request.clone().json();
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    }
  } catch {
    // Better Auth owns request validation and error responses.
  }
  return {};
}

/**
 * Route every HTTP entrance through its writer lock: Passkey deletion per user in all modes, and
 * OAuth grant mutations per issuer only in the normal owner runtime (the sole normal API writer).
 */
export function createLockedAuthHandler(
  auth: LockedAuth,
  issuer: string,
  serializeOAuthGrants: boolean,
  revocationHooks: CredentialRevocationHooks = {},
) {
  const issuerPath = new URL(issuer).pathname;
  return async function handler(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname.endsWith('/passkey/delete-passkey')) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (session) return withAuthMutationLock(passkeyDeletionQueues, session.user.id, () => auth.handler(request));
    }
    const relativePath = pathname.slice(issuerPath.length);
    const observesAccessTokenRevocation =
      serializeOAuthGrants && relativePath === '/oauth2/revoke' && Boolean(revocationHooks.onCredentialRevocation);
    const observesGrantRevocation =
      serializeOAuthGrants && relativePath === '/codexia/owner-security/revoke-consent' && Boolean(revocationHooks.onCredentialRevocation);
    const fields = observesAccessTokenRevocation || observesGrantRevocation ? await requestFields(request) : {};
    const action = async () => {
      const response = await auth.handler(request);
      // The provider can return 200 with an expired Cookie even when its database deletion threw.
      // Confirm the old Cookie no longer admits a Session before forwarding success or clearing it.
      if (serializeOAuthGrants && relativePath === '/sign-out' && response.ok) {
        try {
          if (!(await auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh: true } })))
            return response;
        } catch {
          // An unreadable Session cannot establish successful revocation either.
        }
        return Response.json(
          { code: 'SESSION_REVOCATION_UNCONFIRMED', message: 'Session revocation could not be confirmed' },
          { status: 503, headers: { 'cache-control': 'no-store' } },
        );
      }
      if (!response.ok || !revocationHooks.onCredentialRevocation) return response;
      if (observesAccessTokenRevocation) {
        const token = fields.token;
        if (typeof token !== 'string' || !token || fields.token_type_hint === 'refresh_token' || !revocationHooks.introspectAccessToken) {
          return response;
        }
        try {
          const status = await revocationHooks.introspectAccessToken(token);
          if (typeof status === 'object' && status !== null && (status as Record<string, unknown>).active === false) {
            revocationHooks.onCredentialRevocation({ kind: 'oauth-token', oauthTokenId: oauthTokenId(token) });
          }
        } catch {
          // Revocation has already completed. A later request still uses authoritative introspection.
        }
      } else if (observesGrantRevocation && fields.clientId && typeof fields.clientId === 'string') {
        try {
          const result: unknown = await response.clone().json();
          if (typeof result !== 'object' || result === null || (result as Record<string, unknown>).grantRevoked !== true) return response;
          const session = await auth.api.getSession({
            headers: request.headers,
            query: { disableCookieCache: true, disableRefresh: true },
          });
          if (session) {
            revocationHooks.onCredentialRevocation({
              kind: 'oauth-grant',
              oauthGrantId: oauthGrantId(issuer, session.user.id, fields.clientId),
            });
          }
        } catch {
          // Better Auth remains authoritative for admission after a completed grant withdrawal.
        }
      }
      return response;
    };
    if (
      serializeOAuthGrants &&
      (OAUTH_GRANT_MUTATION_PATHS.has(relativePath) || (relativePath === '/get-session' && request.method === 'POST'))
    ) {
      const locked = () =>
        WITHDRAWAL_PATHS.has(relativePath) ? withSessionWithdrawalLock(issuer, action) : withOAuthGrantMutationLock(issuer, action);
      if (SESSION_END_PATHS.has(relativePath)) {
        // An unreadable session owns nothing to wait for; the provider still decides the request.
        const session = await auth.api
          .getSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh: true } })
          .catch(() => null);
        return session ? withMemberMutationLock(session.user.id, locked) : locked();
      }
      const response = await locked();
      // A token revocation names no user. It answers only after every member change already under way has finished;
      // outside the grant lock, because such a change may still be waiting for it.
      if (relativePath === '/oauth2/revoke') await settleMemberChanges();
      return response;
    }
    if (serializeOAuthGrants && relativePath.startsWith('/sso/callback')) return withSsoCallbackLock(issuer, action);
    return action();
  };
}
