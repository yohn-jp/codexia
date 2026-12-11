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
  '/sign-out',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/callback/workspace-oidc',
  '/sso/callback/codexia-owner-oidc',
  '/passkey/verify-authentication',
  '/passkey/verify-registration',
  '/sign-in/social',
  '/sign-in/sso',
  '/sign-up/email',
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

interface LockedAuth {
  readonly handler: (request: Request) => Promise<Response>;
  readonly api: { getSession(input: { headers: Headers }): Promise<{ user: { id: string } } | null> };
}

/**
 * Route every HTTP entrance through its writer lock: Passkey deletion per user in all modes, and
 * OAuth grant mutations per issuer only in the normal owner runtime (the sole normal API writer).
 */
export function createLockedAuthHandler(auth: LockedAuth, issuer: string, serializeOAuthGrants: boolean) {
  const issuerPath = new URL(issuer).pathname;
  return async function handler(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname.endsWith('/passkey/delete-passkey')) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (session) return withAuthMutationLock(passkeyDeletionQueues, session.user.id, () => auth.handler(request));
    }
    const relativePath = pathname.slice(issuerPath.length);
    if (serializeOAuthGrants && OAUTH_GRANT_MUTATION_PATHS.has(relativePath)) {
      return withAuthMutationLock(oauthGrantQueues, issuer, () => auth.handler(request));
    }
    return auth.handler(request);
  };
}
