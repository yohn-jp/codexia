import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertBetterAuthClientRegistrations,
  type BetterAuthClientRegistry,
  isApprovedMcpClientRecord,
} from './better-auth/client-registry.js';

const config = {
  audience: 'https://codexia.example.test/api',
  mcpResource: 'https://codexia.example.test/mcp',
  ownerSubject: 'existing-owner-user',
  ownerClientIds: ['codexia-web', 'codexia-ios'],
  introspectionClientId: 'codexia-introspector',
};

const publicClient = (clientId: string, scopes: string[], patch: Record<string, unknown> = {}) => ({
  clientId,
  tokenEndpointAuthMethod: 'none',
  grantTypes: ['authorization_code', 'refresh_token'],
  responseTypes: ['code'],
  requirePKCE: true,
  scopes,
  disabled: false,
  ...patch,
});
const introspector = (patch: Record<string, unknown> = {}) => ({
  clientId: 'codexia-introspector',
  tokenEndpointAuthMethod: 'client_secret_post',
  clientSecret: 'stored-hash',
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  disabled: false,
  ...patch,
});
const validClients = (): Record<string, unknown> => ({
  'codexia-web': publicClient('codexia-web', ['codexia:api']),
  'codexia-ios': publicClient('codexia-ios', ['codexia:api']),
  'codexia-introspector': introspector(),
});

function makeRegistry(
  overrides: Partial<{
    owner: unknown | null;
    clients: Record<string, unknown>;
    resources: Record<string, readonly unknown[]>;
  }> = {},
): BetterAuthClientRegistry {
  const clients = overrides.clients ?? validClients();
  const resources =
    overrides.resources ??
    Object.fromEntries(
      Object.keys(clients).map(clientId => [clientId, [{ resourceId: config.audience }, { resourceId: config.mcpResource }]]),
    );
  return {
    async getOwner() {
      return Object.hasOwn(overrides, 'owner') ? overrides.owner : { id: config.ownerSubject };
    },
    async getClient(clientId) {
      return clients[clientId] ?? null;
    },
    async getClientResources(clientId) {
      return resources[clientId] ?? [];
    },
  };
}

test('registered public clients use PKCE, authorization code, owner scope, and the API resource', async () => {
  await assertBetterAuthClientRegistrations(config, makeRegistry());
});

test('registration validation rejects a configured owner client that is missing', async () => {
  const registry = makeRegistry({ clients: {} });
  await assert.rejects(assertBetterAuthClientRegistrations(config, registry), /Registered Better Auth owner client is missing/u);
});

test('registration validation rejects a configured owner subject that is missing', async () => {
  await assert.rejects(assertBetterAuthClientRegistrations(config, makeRegistry({ owner: null })), /owner subject is not registered/u);
});

test('registration validation rejects duplicate client IDs instead of normalizing configuration', async () => {
  await assert.rejects(
    assertBetterAuthClientRegistrations({ ...config, ownerClientIds: ['codexia-web', 'codexia-web'] }, makeRegistry()),
    /owner client registration is required/u,
  );
});

test('registration validation rejects a disabled or non-PKCE public client', async () => {
  const clients = {
    ...validClients(),
    'codexia-ios': publicClient('codexia-ios', ['codexia:api'], { grantTypes: ['authorization_code'], requirePKCE: false, disabled: true }),
  };
  await assert.rejects(
    assertBetterAuthClientRegistrations(config, makeRegistry({ clients })),
    /Registered Better Auth owner client is disabled or does not require Authorization Code with PKCE/u,
  );
});

test('registration validation rejects a public client with ambiguous enabled state', async () => {
  const { disabled: _enabled, ...ambiguous } = publicClient('codexia-web', ['codexia:api']);
  const registry = makeRegistry({ clients: { 'codexia-web': ambiguous } });
  await assert.rejects(assertBetterAuthClientRegistrations(config, registry), /disabled or does not require Authorization Code with PKCE/u);
});

test('registration validation rejects clients not linked to their configured resources', async () => {
  const resources = { 'codexia-web': [{ resourceId: 'https://other.example.test/api' }] };
  await assert.rejects(assertBetterAuthClientRegistrations(config, makeRegistry({ resources })), /not linked to the configured resource/u);
});

test('registration validation rejects a public introspection client', async () => {
  const clients = { ...validClients(), 'codexia-introspector': introspector({ tokenEndpointAuthMethod: 'none', clientSecret: undefined }) };
  await assert.rejects(assertBetterAuthClientRegistrations(config, makeRegistry({ clients })), /confidential registered client/u);
});

test('registration validation rejects an owner public client with unapproved extra scopes', async () => {
  const registry = makeRegistry({
    clients: { ...validClients(), 'codexia-web': publicClient('codexia-web', ['codexia:api', 'mcp:propose']) },
  });
  await assert.rejects(assertBetterAuthClientRegistrations(config, registry), /owner client has an unsupported scope/u);
});

test('client registry validation reads each configured client once', async () => {
  const registry = makeRegistry();
  const reads: string[] = [];
  const counted: BetterAuthClientRegistry = {
    getOwner: id => registry.getOwner(id),
    getClientResources: id => registry.getClientResources(id),
    getClient(id) {
      reads.push(id);
      return registry.getClient(id);
    },
  };
  await assertBetterAuthClientRegistrations(config, counted);
  assert.deepEqual([...reads].sort(), ['codexia-introspector', 'codexia-ios', 'codexia-web']);
});

test('an MCP client record counts only as the CIMD registration Better Auth creates', () => {
  const client = publicClient('https://chatgpt.com/oauth/client.json', ['mcp:read'], {
    clientDiscoveryId: 'cimd',
    tokenEndpointAuthMethod: 'private_key_jwt',
    requirePKCE: null,
  });
  assert.equal(isApprovedMcpClientRecord(client), true);
  for (const patch of [
    { clientDiscoveryId: null },
    { requirePKCE: false },
    { skipConsent: true },
    { tokenEndpointAuthMethod: 'client_secret_post' },
    { clientSecret: 'stored' },
    { disabled: true },
    { scopes: ['offline_access'] },
    { scopes: ['mcp:read', null] },
    { scopes: ['mcp:read', 'unknown'] },
    { scopes: ['mcp:read', 'codexia:api'] },
    { grantTypes: ['authorization_code'] },
  ]) {
    assert.equal(isApprovedMcpClientRecord({ ...client, ...patch }), false, JSON.stringify(patch));
  }
});
