import { CHANGE_OPERATION_EFFECTS, MCP_OAUTH_SCOPES, type ProjectDelegations } from '@codexia/contracts';
import { type EventStreamAuthorization, oauthGrantId } from './auth-credentials.js';
import { hasValidMcpScopes } from './oauth-mcp-scopes.js';
import {
  createOAuthAccessTokenVerifier,
  type OAuthAccessTokenClaims,
  type OAuthAccessTokenVerifierOptions,
  OAuthAuthenticationError,
} from './oauth-token.js';

export const OAUTH_MCP_SCOPES = MCP_OAUTH_SCOPES;

export interface OAuthMcpOptions extends OAuthAccessTokenVerifierOptions {
  /** The owner's stored permission for a client, read per request. Undefined denies the client. */
  readonly delegationsFor: (clientId: string, subject: string) => Promise<ProjectDelegations | undefined>;
  /** Owner clients are never MCP clients. */
  readonly ownerClientIds?: readonly string[];
  /** The configured owner; any other subject must currently be an active member. */
  readonly ownerSubject: string;
  readonly isActiveMember?: (subject: string) => Promise<boolean>;
}

export interface OAuthMcpPrincipal {
  readonly kind: 'external-mcp';
  readonly issuer: string;
  readonly userId: string;
  /** The delegating user is not the owner; its own assignment bounds every operation. */
  readonly member?: true;
  readonly clientId: string;
  /** Project IDs assigned to this registered client; never inferred from subject or token claims. */
  readonly projectIds: readonly string[];
  readonly delegations: ProjectDelegations;
  /** Only MCP operation scopes; OpenID and refresh scopes are not API capabilities. */
  readonly scopes: readonly (typeof OAUTH_MCP_SCOPES)[number][];
  /** Non-secret binding of long-running work to the admitting token and grant. */
  readonly authorization: EventStreamAuthorization;
}

export function createOAuthMcpAuthenticator(options: OAuthMcpOptions) {
  const ownerClientIds = new Set(options.ownerClientIds ?? []);
  if (!options.ownerSubject.trim()) throw new Error('OAuth MCP owner subject must be configured');
  const notAllowed = () =>
    new OAuthAuthenticationError(403, 'OAUTH_MCP_CLIENT_NOT_ALLOWED', 'OAuth client is not registered for MCP access');
  async function assignedDelegations(clientId: string, subject: string): Promise<ProjectDelegations> {
    if (ownerClientIds.has(clientId)) throw notAllowed();
    let delegations: ProjectDelegations | undefined;
    try {
      delegations = await options.delegationsFor(clientId, subject);
    } catch {
      throw new OAuthAuthenticationError(503, 'OAUTH_MCP_PERMISSIONS_UNAVAILABLE', 'MCP client permissions could not be read');
    }
    if (!delegations || !Object.keys(delegations).length) throw notAllowed();
    return delegations;
  }
  return {
    verify: createOAuthAccessTokenVerifier(options),
    assignedProjects: async (clientId: string, subject: string) => Object.keys(await assignedDelegations(clientId, subject)),
    async authorize(claims: OAuthAccessTokenClaims): Promise<OAuthMcpPrincipal> {
      const assigned = await assignedDelegations(claims.clientId, claims.subject);
      const member = claims.subject !== options.ownerSubject;
      if (member && !(await options.isActiveMember?.(claims.subject))) {
        throw new OAuthAuthenticationError(
          403,
          'OAUTH_MCP_SUBJECT_NOT_ALLOWED',
          'Authenticated identity is not configured for MCP API access',
        );
      }
      if (!hasValidMcpScopes(claims.scopes)) {
        throw new OAuthAuthenticationError(403, 'OAUTH_MCP_SCOPE_INVALID', 'Access token must grant only explicit MCP operation scopes');
      }
      return {
        kind: 'external-mcp',
        issuer: claims.issuer,
        userId: claims.subject,
        ...(member ? { member: true as const } : {}),
        clientId: claims.clientId,
        projectIds: Object.keys(assigned),
        delegations: Object.fromEntries(
          Object.entries(assigned).map(([id, grant]) => [
            id,
            {
              compute: grant.compute && claims.scopes.includes('mcp:compute'),
              effects: Object.fromEntries(
                CHANGE_OPERATION_EFFECTS.map(effect => [effect, claims.scopes.includes('mcp:propose') ? grant.effects[effect] : 'deny']),
              ) as typeof grant.effects,
            },
          ]),
        ),
        scopes: OAUTH_MCP_SCOPES.filter(scope => claims.scopes.includes(scope)),
        authorization: {
          expiresAt: claims.expiresAt,
          oauthTokenId: claims.tokenId,
          oauthGrantId: oauthGrantId(claims.issuer, claims.subject, claims.clientId),
        },
      };
    },
  };
}
