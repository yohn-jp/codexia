import { isCimdClientIdUrlCandidate } from '@better-auth/cimd';
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import { MCP_CLIENT_SCOPES } from '@codexia/contracts';
import { parseCookies } from 'better-auth/cookies';
import { hasOwnerPasskeySession, isOwnerSessionFresh } from '../owner-security.js';
import { SUPPORTED_OAUTH_SCOPES } from './oauth-provider.js';

export interface OAuthConsentContext {
  readonly client: { readonly name: string };
  readonly requestedScopes: readonly string[];
  /** Redirect URI from the authorization query verified with the server's signing key. */
  readonly redirectUri: string;
}

export type OwnerSessionCheck = { readonly status: 200; readonly ownerId: string } | { readonly status: 401 | 403 };

/** Internal admission result: carries the session lifetime used to bound event streams, never serialized. */
export type OwnerSessionAdmission =
  | { readonly status: 200; readonly ownerId: string; readonly member: boolean; readonly sessionId: string; readonly expiresAt: number }
  | { readonly status: 401 | 403 };

interface SessionAuth {
  readonly api: {
    getSession(input: { headers: Headers; query?: { disableCookieCache?: boolean; disableRefresh?: boolean } }): Promise<{
      session: { id: string; createdAt: Date | string | number; expiresAt: Date | string | number };
      user: { id: string };
    } | null>;
    getOAuthClientPublicPrelogin(input: { headers: Headers; body: { client_id: string; oauth_query: string } }): Promise<{
      client_name?: string | null;
    }>;
    getOAuthClient(input: { headers: Headers; query: { client_id: string } }): Promise<{ scope?: string | null }>;
  };
  readonly $context: Promise<{
    readonly internalAdapter: Parameters<typeof hasOwnerPasskeySession>[0];
    readonly authCookies: { readonly sessionToken: { readonly name: string } };
    readonly adapter: {
      findMany<T>(args: { model: string; where?: { field: string; value: unknown }[] }): Promise<T[]>;
    };
  }>;
}

function signedQueryParam(params: URLSearchParams, name: string): string {
  const values = params.getAll(name);
  if (values.length !== 1 || !values[0]) throw new Error(`OAuth consent request has invalid ${name}`);
  return values[0];
}

/** Owner session reads and the consent preflight. Callers decide which response fields to expose. */
export function createSessionOperations(
  auth: SessionAuth,
  options: {
    readonly ownerSubject: string | undefined;
    readonly origin: string;
    readonly authSecret: string;
    readonly audience: string;
    readonly mcpResource: string;
    /** Whether the owner currently permits this MCP client. */
    readonly isMcpClientPermitted?: (adapter: unknown, clientId: string) => Promise<boolean>;
    readonly isActiveMember?: (userId: string) => Promise<boolean>;
    readonly hasMcpDelegation?: (userId: string, clientId: string) => Promise<boolean>;
  },
) {
  const { ownerSubject, origin, authSecret, audience, mcpResource } = options;
  /** `members` additionally admits active members; owner-only callers leave it unset. */
  async function admitOwnerSession(
    headers: Headers,
    policy?: { write: boolean; fresh: boolean | 'passkey'; members?: boolean },
  ): Promise<OwnerSessionAdmission> {
    const requestOrigin = headers.get('origin');
    const fetchSite = headers.get('sec-fetch-site');
    if (
      headers.has('authorization') ||
      ((!policy || policy.write || requestOrigin !== null) && requestOrigin !== origin) ||
      (policy && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')
    ) {
      return { status: 403 };
    }
    if (!headers.has('cookie')) return { status: 401 };
    const session = await auth.api.getSession({
      headers,
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!session) return { status: 401 };
    const member = session.user.id !== ownerSubject;
    if (
      !ownerSubject ||
      (member && !(policy?.members && (await options.isActiveMember?.(session.user.id)))) ||
      (policy?.fresh && !isOwnerSessionFresh(session.session.createdAt))
    )
      return { status: 403 };
    const expiresAt = new Date(session.session.expiresAt).getTime();
    if (!session.session.id || !Number.isFinite(expiresAt)) return { status: 401 };
    if (
      policy?.fresh === 'passkey' &&
      !(await hasOwnerPasskeySession((await auth.$context).internalAdapter, session.session.id, session.user.id))
    )
      return { status: 403 };
    return { status: 200, ownerId: session.user.id, member, sessionId: session.session.id, expiresAt };
  }

  return {
    async listOwnerOAuthConsents(headers: Headers) {
      if (headers.has('authorization') || !headers.has('cookie')) return { status: 401 } as const;
      const session = await auth.api.getSession({ headers });
      if (!session) return { status: 401 } as const;
      if (!ownerSubject || session.user.id !== ownerSubject) return { status: 403 } as const;
      const context = await auth.$context;
      const consents = await context.adapter.findMany<{
        id: string;
        clientId: string;
        scopes: string[];
        createdAt?: Date;
        updatedAt?: Date;
      }>({ model: 'oauthConsent', where: [{ field: 'userId', value: session.user.id }] });
      return {
        status: 200,
        consents: consents.map(({ id, clientId, scopes, createdAt, updatedAt }) => ({ id, clientId, scopes, createdAt, updatedAt })),
      } as const;
    },
    async hasSessionCookie(cookie: string): Promise<boolean> {
      const context = await auth.$context;
      return parseCookies(cookie).has(context.authCookies.sessionToken.name);
    },
    /** Confirms only the configured owner session. The caller decides which response fields to expose. */
    async checkOwnerSession(headers: Headers, policy?: { write: boolean; fresh: boolean | 'passkey' }): Promise<OwnerSessionCheck> {
      const result = await admitOwnerSession(headers, policy);
      return result.status === 200 ? { status: 200, ownerId: result.ownerId } : result;
    },
    admitOwnerSession,
    async getConsentContext(headers: Headers, oauthQuery: string): Promise<OAuthConsentContext> {
      const session = await auth.api.getSession({ headers });
      if (!session) throw new Error('An active Codexia login is required to consent');
      const member = session.user.id !== ownerSubject;
      if (!ownerSubject || (member && !(await options.isActiveMember?.(session.user.id))))
        throw new Error('OAuth consent is limited to the owner and active members');
      if (!(await verifyOAuthQueryParams(oauthQuery, authSecret))) throw new Error('OAuth consent request signature is invalid or expired');
      const params = new URLSearchParams(oauthQuery);
      const clientId = signedQueryParam(params, 'client_id');
      const redirectUri = signedQueryParam(params, 'redirect_uri');
      const scope = signedQueryParam(params, 'scope');
      const requestedScopes = [...new Set(scope.split(/\s+/u).filter(Boolean))];
      const resourceValues = params.getAll('resource');
      const discovered = isCimdClientIdUrlCandidate(clientId);
      const resource = discovered ? mcpResource : audience;
      if (resourceValues.length !== 1 || resourceValues[0] !== resource)
        throw new Error('OAuth consent request does not target the configured resource');
      if (requestedScopes.some(value => !(SUPPORTED_OAUTH_SCOPES as readonly string[]).includes(value)))
        throw new Error('OAuth consent request includes an unsupported scope');
      const publicClient = await auth.api.getOAuthClientPublicPrelogin({ headers, body: { client_id: clientId, oauth_query: oauthQuery } });
      const context = await auth.$context;
      if (
        discovered &&
        (!(await options.isMcpClientPermitted?.(context.adapter, clientId)) ||
          (member && !(await options.hasMcpDelegation?.(session.user.id, clientId))))
      )
        throw new Error('OAuth consent requires a permitted MCP client');
      let clientScopes: readonly string[];
      if (discovered) {
        // The provider has verified the signed query and resolved the metadata above. CIMD records have no owning user,
        // so the managed-client getOAuthClient endpoint cannot be used to read their scopes.
        const clients = await context.adapter.findMany<{ clientDiscoveryId?: string; disabled?: boolean; scopes?: string[] }>({
          model: 'oauthClient',
          where: [{ field: 'clientId', value: clientId }],
        });
        const client = clients[0];
        if (clients.length !== 1 || client?.clientDiscoveryId !== 'cimd' || client.disabled !== false)
          throw new Error('OAuth consent requires an approved CIMD client');
        clientScopes = (client.scopes ?? []).filter(scope => (MCP_CLIENT_SCOPES as readonly string[]).includes(scope));
      } else {
        // Managed client records are readable by their owning user only; a member reads the same record directly.
        const registeredClient = member
          ? {
              scope: (
                await context.adapter.findMany<{ scopes?: string[] }>({
                  model: 'oauthClient',
                  where: [{ field: 'clientId', value: clientId }],
                })
              )[0]?.scopes?.join(' '),
            }
          : await auth.api.getOAuthClient({ headers, query: { client_id: clientId } });
        clientScopes = (registeredClient.scope ?? '').split(/\s+/u).filter(Boolean);
      }
      if (!requestedScopes.every(value => clientScopes.includes(value)))
        throw new Error('OAuth consent request exceeds the registered client scope');
      const linkedResources = await context.adapter.findMany({
        model: 'oauthClientResource',
        where: [{ field: 'clientId', value: clientId }],
      });
      if (!linkedResources.some(link => typeof link === 'object' && link !== null && 'resourceId' in link && link.resourceId === resource))
        throw new Error('OAuth client is not linked to the requested resource');
      const name = publicClient.client_name ?? 'Unknown client';
      return { client: { name: discovered ? `${name} (${new URL(clientId).hostname})` : name }, requestedScopes, redirectUri };
    },
  };
}
