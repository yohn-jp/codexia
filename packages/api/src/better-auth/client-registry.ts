import { CODEXIA_OWNER_SCOPE, MCP_CLIENT_SCOPES, MCP_OAUTH_SCOPES } from '@codexia/contracts';
import { CONFIDENTIAL_TOKEN_AUTH_METHODS, OWNER_PUBLIC_SCOPES } from './oauth-provider.js';

export interface BetterAuthClientRegistry {
  getOwner(ownerSubject: string): Promise<unknown | null | undefined>;
  getClient(clientId: string): Promise<unknown | null | undefined>;
  getClientResources(clientId: string): Promise<readonly unknown[]>;
}

export interface BetterAuthClientRegistrationConfig {
  readonly audience: string;
  readonly mcpResource: string;
  readonly ownerSubject: string;
  readonly ownerClientIds: readonly string[];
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

/** A provider registration that Better Auth created from an owner-permitted client metadata document. */
export function isApprovedMcpClientRecord(client: Record<string, unknown>): boolean {
  const scopes = stringList(client.scopes);
  return (
    client.disabled === false &&
    client.clientDiscoveryId === 'cimd' &&
    ['none', 'private_key_jwt'].includes(String(client.tokenEndpointAuthMethod)) &&
    (client.clientSecret === undefined || client.clientSecret === null) &&
    client.skipConsent !== true &&
    client.requirePKCE !== false &&
    stringList(client.grantTypes).includes('authorization_code') &&
    stringList(client.grantTypes).includes('refresh_token') &&
    stringList(client.responseTypes).includes('code') &&
    scopes.some(scope => (MCP_OAUTH_SCOPES as readonly string[]).includes(scope)) &&
    scopes.every(scope => (MCP_CLIENT_SCOPES as readonly string[]).includes(scope))
  );
}

/** Verify the configured owner and introspection clients against Better Auth's persisted registry. */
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
  if (
    ownerClientIds.length === 0 ||
    ownerClientIds.length !== config.ownerClientIds.length ||
    ownerClientIds.some(id => !id.trim() || id !== id.trim())
  ) {
    throw new Error('Better Auth owner client registration is required');
  }
  if (
    !config.introspectionClientId.trim() ||
    config.introspectionClientId !== config.introspectionClientId.trim() ||
    ownerClientIds.includes(config.introspectionClientId)
  ) {
    throw new Error('Better Auth owner and introspection client registrations must be disjoint');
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

  const assertLinkedToResource = async (clientId: string, identifier: string): Promise<void> => {
    const resources = await registry.getClientResources(clientId);
    if (!resources.some(resource => asRecord(resource)?.resourceId === identifier)) {
      throw new Error(`Registered Better Auth client ${clientId} is not linked to the configured resource ${identifier}`);
    }
  };
  for (const clientId of ownerClientIds) {
    const client = asRecord(await registry.getClient(clientId));
    if (!client) throw new Error(`Registered Better Auth owner client is missing: ${clientId}`);
    if (
      client.disabled !== false ||
      client.tokenEndpointAuthMethod !== 'none' ||
      client.clientDiscoveryId === 'cimd' ||
      client.requirePKCE !== true ||
      !stringList(client.grantTypes).includes('authorization_code') ||
      !stringList(client.grantTypes).includes('refresh_token') ||
      !stringList(client.responseTypes).includes('code')
    ) {
      throw new Error(`Registered Better Auth owner client is disabled or does not require Authorization Code with PKCE: ${clientId}`);
    }
    const scopes = stringList(client.scopes);
    if (!scopes.includes(CODEXIA_OWNER_SCOPE)) {
      throw new Error(`Registered Better Auth owner client is missing required scopes: ${clientId}`);
    }
    if (scopes.some(scope => !(OWNER_PUBLIC_SCOPES as readonly string[]).includes(scope))) {
      throw new Error(`Registered Better Auth owner client has an unsupported scope: ${clientId}`);
    }
    assertRegisteredRedirects(clientId, client);
    await assertLinkedToResource(clientId, config.audience);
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
  await assertLinkedToResource(config.introspectionClientId, config.audience);
  // Introspection only answers for resources its client is linked to, so MCP tokens need this link too.
  await assertLinkedToResource(config.introspectionClientId, config.mcpResource);
}
