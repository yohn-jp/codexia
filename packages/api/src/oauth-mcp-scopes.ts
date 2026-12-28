import { MCP_CLIENT_SCOPES, MCP_OAUTH_SCOPES } from '@codexia/contracts';

/** Both CIMD registrations and access tokens must grant at least one operation. */
export function hasValidMcpScopes(scopes: readonly unknown[]): boolean {
  return (
    MCP_OAUTH_SCOPES.some(scope => scopes.includes(scope)) &&
    scopes.every(scope => (MCP_CLIENT_SCOPES as readonly unknown[]).includes(scope))
  );
}
