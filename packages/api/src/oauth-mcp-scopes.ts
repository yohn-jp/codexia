import { MCP_OAUTH_SCOPES, OFFLINE_ACCESS_SCOPE } from '@codexia/contracts';

export const MCP_CLIENT_SCOPES = [OFFLINE_ACCESS_SCOPE, ...MCP_OAUTH_SCOPES] as const;

/** Both CIMD registrations and access tokens must grant at least one operation. */
export function hasValidMcpScopes(scopes: readonly unknown[]): boolean {
  return (
    MCP_OAUTH_SCOPES.some(scope => scopes.includes(scope)) &&
    scopes.every(scope => (MCP_CLIENT_SCOPES as readonly unknown[]).includes(scope))
  );
}
