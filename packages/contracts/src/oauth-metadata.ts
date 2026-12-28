/** OAuth scopes available to the standalone MCP client. These scopes cap MCP
 * operations; object ownership and author approval remain API responsibilities.
 */
export const MCP_OAUTH_SCOPE_BY_EFFECT = {
  read: 'mcp:read',
  compute: 'mcp:compute',
  propose: 'mcp:propose',
} as const;
export const MCP_OAUTH_SCOPES = [
  MCP_OAUTH_SCOPE_BY_EFFECT.read,
  MCP_OAUTH_SCOPE_BY_EFFECT.compute,
  MCP_OAUTH_SCOPE_BY_EFFECT.propose,
] as const;
/** Owner API scope; MCP scopes and this scope are never mixed in one authorization. */
export const CODEXIA_OWNER_SCOPE = 'codexia:api';
/** OAuth refresh-token scope, not an API capability. */
export const OFFLINE_ACCESS_SCOPE = 'offline_access';
/** OAuth negotiation scopes advertised and admitted for standalone MCP clients. */
export const MCP_CLIENT_SCOPES = [OFFLINE_ACCESS_SCOPE, ...MCP_OAUTH_SCOPES] as const;

export interface McpProtectedResourceMetadata {
  resource: string;
  authorization_servers: [string];
  scopes_supported: [...typeof MCP_CLIENT_SCOPES];
  bearer_methods_supported: ['header'];
}

export interface McpProtectedResourceOptions {
  /** Canonical identifier of the public MCP endpoint, not a project or session URL. */
  resource: string;
  /** Better Auth OAuth authorization-server issuer. */
  authorizationServer: string;
}

function parseHttpsIdentifier(value: string, label: string): URL {
  if (!/^https:\/\/[^/]/iu.test(value) || /[\s\\]/u.test(value)) {
    throw new TypeError(`${label} must be an absolute HTTPS URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`${label} must be an absolute HTTPS URL`);
  }
  if (parsed.protocol !== 'https:') throw new TypeError(`${label} must use HTTPS`);
  if (parsed.username || parsed.password) throw new TypeError(`${label} must not contain credentials`);
  if (value.includes('?')) throw new TypeError(`${label} must not contain a query`);
  if (value.includes('#')) throw new TypeError(`${label} must not contain a fragment`);
  return parsed;
}

/** Resource identifier of the public MCP endpoint on the given origin; it is the URL clients connect to. */
export function mcpResourceUrl(origin: string): string {
  return new URL('/mcp', origin).href;
}

/**
 * Construct the RFC 9728 well-known URL for a path-bearing resource identifier.
 * For example, `https://api.example/api` maps to
 * `https://api.example/.well-known/oauth-protected-resource/api`.
 */
export function protectedResourceMetadataUrl(resource: string): string {
  const parsed = parseHttpsIdentifier(resource, 'resource');
  const resourcePath = parsed.pathname.replace(/^\/+|\/+$/gu, '');
  parsed.pathname = `/.well-known/oauth-protected-resource${resourcePath ? `/${resourcePath}` : ''}`;
  return parsed.href;
}

/** Build metadata for the configured API resource and the standalone MCP scope ceiling. */
export function buildMcpProtectedResourceMetadata(options: McpProtectedResourceOptions): McpProtectedResourceMetadata {
  const { resource, authorizationServer } = options;
  parseHttpsIdentifier(resource, 'resource');
  parseHttpsIdentifier(authorizationServer, 'authorization server');
  return {
    resource,
    authorization_servers: [authorizationServer],
    scopes_supported: [...MCP_CLIENT_SCOPES],
    bearer_methods_supported: ['header'],
  };
}

/** Return a cacheable public metadata document without reflecting request data. */
export function createMcpProtectedResourceMetadataResponse(options: McpProtectedResourceOptions): Response {
  return new Response(JSON.stringify(buildMcpProtectedResourceMetadata(options)), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
