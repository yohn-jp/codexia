import { MCP_OAUTH_SCOPES, OFFLINE_ACCESS_SCOPE } from '@codexia/contracts';
import { type EventStreamAuthorization, oauthGrantId } from './auth-credentials.js';
import {
  createOAuthAccessTokenVerifier,
  type OAuthAccessTokenClaims,
  type OAuthAccessTokenVerifierOptions,
  OAuthAuthenticationError,
} from './oauth-token.js';

export const OAUTH_MCP_SCOPES = MCP_OAUTH_SCOPES;

export interface OAuthMcpOptions extends OAuthAccessTokenVerifierOptions {
  /** The owner's stored permission for a client, read per request. Undefined denies the client. */
  readonly projectIdsFor: (clientId: string) => Promise<readonly string[] | undefined>;
  /** Owner clients are never MCP clients. */
  readonly ownerClientIds?: readonly string[];
  /** Only the configured internal identity may access the singleton owner's resources through MCP. */
  readonly ownerSubject: string;
}

export interface OAuthMcpPrincipal {
  readonly kind: 'external-mcp';
  readonly issuer: string;
  readonly userId: string;
  readonly clientId: string;
  /** Project IDs assigned to this registered client; never inferred from subject or token claims. */
  readonly projectIds: readonly string[];
  /** Only MCP operation scopes; OpenID and refresh scopes are not API capabilities. */
  readonly scopes: readonly (typeof OAUTH_MCP_SCOPES)[number][];
  /** Non-secret binding of long-running work to the admitting token and grant. */
  readonly authorization: EventStreamAuthorization;
}

export function createOAuthMcpAuthenticator(options: OAuthMcpOptions) {
  const ownerClientIds = new Set(options.ownerClientIds ?? []);
  if (!options.ownerSubject.trim()) throw new Error('OAuth MCP owner subject must be configured');
  const validScopes = new Set<string>([...OAUTH_MCP_SCOPES, OFFLINE_ACCESS_SCOPE]);
  const notAllowed = () =>
    new OAuthAuthenticationError(403, 'OAUTH_MCP_CLIENT_NOT_ALLOWED', 'OAuth client is not registered for MCP access');
  async function assignedProjects(clientId: string): Promise<readonly string[]> {
    if (ownerClientIds.has(clientId)) throw notAllowed();
    let projectIds: readonly string[] | undefined;
    try {
      projectIds = await options.projectIdsFor(clientId);
    } catch {
      throw new OAuthAuthenticationError(503, 'OAUTH_MCP_PERMISSIONS_UNAVAILABLE', 'MCP client permissions could not be read');
    }
    if (!projectIds?.length) throw notAllowed();
    return projectIds;
  }
  return {
    verify: createOAuthAccessTokenVerifier(options),
    assignedProjects,
    async authorize(claims: OAuthAccessTokenClaims): Promise<OAuthMcpPrincipal> {
      const projectIds = await assignedProjects(claims.clientId);
      if (claims.subject !== options.ownerSubject) {
        throw new OAuthAuthenticationError(
          403,
          'OAUTH_MCP_SUBJECT_NOT_ALLOWED',
          'Authenticated identity is not configured for MCP API access',
        );
      }
      if (claims.scopes.some(scope => !validScopes.has(scope)) || !OAUTH_MCP_SCOPES.some(scope => claims.scopes.includes(scope))) {
        throw new OAuthAuthenticationError(403, 'OAUTH_MCP_SCOPE_INVALID', 'Access token must grant only explicit MCP operation scopes');
      }
      return {
        kind: 'external-mcp',
        issuer: claims.issuer,
        userId: claims.subject,
        clientId: claims.clientId,
        projectIds,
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
