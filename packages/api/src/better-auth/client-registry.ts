import { isCimdClientIdUrlCandidate, validateClientIdUrl } from '@better-auth/cimd';
import { CODEXIA_OWNER_SCOPE, MCP_OAUTH_SCOPES } from '@codexia/contracts';
import { CONFIDENTIAL_TOKEN_AUTH_METHODS, MCP_CLIENT_SCOPES, OWNER_PUBLIC_SCOPES } from './oauth-provider.js';

export interface BetterAuthClientRegistry {
  getOwner(ownerSubject: string): Promise<unknown | null | undefined>;
  getClient(clientId: string): Promise<unknown | null | undefined>;
  getClientResources(clientId: string): Promise<readonly unknown[]>;
}

export interface BetterAuthClientRegistrationConfig {
  readonly audience: string;
  readonly ownerSubject: string;
  readonly ownerClientIds: readonly string[];
  readonly mcpClientIds?: readonly string[];
  readonly introspectionClientId: string;
  /** An exact callback allowlist for clients whose bootstrap contract is known. */
  readonly expectedRedirectUris?: Readonly<Record<string, readonly string[]>>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Verify the configured owner, MCP, and introspection clients against Better Auth's persisted registry. */
export async function assertBetterAuthClientRegistrations(
  config: BetterAuthClientRegistrationConfig,
  registry: BetterAuthClientRegistry,
): Promise<void> {
  if (
    !config.ownerSubject.trim() ||
    config.ownerSubject !== config.ownerSubject.trim() ||
    !(await registry.getOwner(config.ownerSubject))
  ) {
    throw new Error('Configured Better Auth owner subject is not registered');
  }
  const ownerClientIds = [...new Set(config.ownerClientIds)];
  const mcpClientIds = [...new Set(config.mcpClientIds ?? [])];
  if (
    ownerClientIds.length === 0 ||
    ownerClientIds.length !== config.ownerClientIds.length ||
    ownerClientIds.some(id => !id.trim() || id !== id.trim())
  ) {
    throw new Error('Better Auth owner client registration is required');
  }
  if (
    mcpClientIds.length !== (config.mcpClientIds ?? []).length ||
    mcpClientIds.some(id => !id.trim() || id !== id.trim()) ||
    !config.introspectionClientId.trim() ||
    config.introspectionClientId !== config.introspectionClientId.trim() ||
    ownerClientIds.some(id => mcpClientIds.includes(id)) ||
    [...ownerClientIds, ...mcpClientIds].includes(config.introspectionClientId)
  ) {
    throw new Error('Better Auth owner, MCP, and introspection client registrations must be disjoint');
  }

  const assertRegisteredRedirects = (clientId: string, client: Record<string, unknown>): void => {
    const expected = config.expectedRedirectUris?.[clientId];
    if (!expected) return;
    const actual = stringList(client.redirectUris);
    if (
      expected.length === 0 ||
      new Set(expected).size !== expected.length ||
      actual.length !== expected.length ||
      new Set(actual).size !== actual.length ||
      !expected.every(uri => actual.includes(uri))
    ) {
      throw new Error(`Registered Better Auth client ${clientId} has unexpected OAuth redirect URIs`);
    }
  };

  const assertLinkedToAudience = async (clientId: string): Promise<void> => {
    const resources = await registry.getClientResources(clientId);
    if (!resources.some(resource => asRecord(resource)?.resourceId === config.audience)) {
      throw new Error(`Registered Better Auth client ${clientId} is not linked to the configured API audience`);
    }
  };
  /** Validate one public client from a single registry read and return the scopes it was validated with. */
  const assertPublicClient = async (clientId: string, requiredScopes: readonly string[], kind: 'owner' | 'MCP'): Promise<string[]> => {
    const discovered = kind === 'MCP' && isCimdClientIdUrlCandidate(clientId);
    if (discovered && validateClientIdUrl(clientId) !== null) throw new Error('Invalid approved MCP metadata document URL');
    const client = asRecord(await registry.getClient(clientId));
    // A preapproved CIMD identity is registered by Better Auth on its first authorization request, not during startup.
    if (!client && discovered) return [...MCP_CLIENT_SCOPES];
    if (!client) throw new Error(`Registered Better Auth ${kind} client is missing: ${clientId}`);
    if (
      client.disabled !== false ||
      (discovered
        ? client.clientDiscoveryId !== 'cimd' ||
          !['none', 'private_key_jwt'].includes(String(client.tokenEndpointAuthMethod)) ||
          (client.clientSecret !== undefined && client.clientSecret !== null) ||
          client.skipConsent === true ||
          client.requirePKCE === false
        : client.tokenEndpointAuthMethod !== 'none' || client.clientDiscoveryId === 'cimd' || client.requirePKCE !== true) ||
      !stringList(client.grantTypes).includes('authorization_code') ||
      !stringList(client.grantTypes).includes('refresh_token') ||
      !stringList(client.responseTypes).includes('code')
    ) {
      throw new Error(`Registered Better Auth ${kind} client is disabled or does not require Authorization Code with PKCE: ${clientId}`);
    }
    const scopes = stringList(client.scopes);
    if (!requiredScopes.every(scope => scopes.includes(scope))) {
      throw new Error(`Registered Better Auth ${kind} client is missing required scopes: ${clientId}`);
    }
    const allowedScopes = kind === 'owner' ? OWNER_PUBLIC_SCOPES : MCP_CLIENT_SCOPES;
    if (scopes.some(scope => !(allowedScopes as readonly string[]).includes(scope))) {
      throw new Error(`Registered Better Auth ${kind} client has an unsupported scope: ${clientId}`);
    }
    assertRegisteredRedirects(clientId, client);
    await assertLinkedToAudience(clientId);
    return scopes;
  };

  for (const clientId of ownerClientIds) {
    await assertPublicClient(clientId, [CODEXIA_OWNER_SCOPE], 'owner');
  }
  for (const clientId of mcpClientIds) {
    const scopes = await assertPublicClient(clientId, [], 'MCP');
    if (!scopes.some(scope => (MCP_OAUTH_SCOPES as readonly string[]).includes(scope))) {
      throw new Error(`Registered Better Auth MCP client is missing a limited MCP scope: ${clientId}`);
    }
  }

  const introspectionClient = asRecord(await registry.getClient(config.introspectionClientId));
  if (!introspectionClient)
    throw new Error(`Registered Better Auth confidential introspection client is missing: ${config.introspectionClientId}`);
  if (
    introspectionClient.disabled !== false ||
    !(CONFIDENTIAL_TOKEN_AUTH_METHODS as readonly string[]).includes(String(introspectionClient.tokenEndpointAuthMethod)) ||
    typeof introspectionClient.clientSecret !== 'string' ||
    introspectionClient.clientSecret.length === 0
  ) {
    throw new Error(
      `Better Auth introspection ID must identify an enabled confidential registered client: ${config.introspectionClientId}`,
    );
  }
  assertRegisteredRedirects(config.introspectionClientId, introspectionClient);
  await assertLinkedToAudience(config.introspectionClientId);
}
