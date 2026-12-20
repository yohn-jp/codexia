import assert from 'node:assert/strict';
import test from 'node:test';
import { assertBetterAuthClientRegistrations, type BetterAuthClientRegistry } from './better-auth.js';

const config = {
  audience: 'https://codexia.example.test/api',
  ownerSubject: 'existing-owner-user',
  ownerClientIds: ['codexia-web', 'codexia-ios'],
  mcpClientIds: ['codexia-mcp'],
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
  'codexia-mcp': publicClient('codexia-mcp', ['mcp:read']),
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
    overrides.resources ?? Object.fromEntries(Object.keys(clients).map(clientId => [clientId, [{ resourceId: config.audience }]]));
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

test('registration validation rejects clients not linked to the configured API audience', async () => {
  const resources = { 'codexia-web': [{ resourceId: 'https://other.example.test/api' }] };
  await assert.rejects(
    assertBetterAuthClientRegistrations(config, makeRegistry({ resources })),
    /not linked to the configured API audience/u,
  );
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

test('client registry validation reads each configured client once and checks MCP scopes from that read', async () => {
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
  assert.deepEqual([...reads].sort(), ['codexia-introspector', 'codexia-ios', 'codexia-mcp', 'codexia-web']);
  const withoutMcpScope = makeRegistry({
    clients: {
      ...Object.fromEntries(
        await Promise.all(['codexia-web', 'codexia-ios', 'codexia-introspector'].map(async id => [id, await registry.getClient(id)])),
      ),
      'codexia-mcp': { ...((await registry.getClient('codexia-mcp')) as object), scopes: ['offline_access'] },
    },
  });
  await assert.rejects(assertBetterAuthClientRegistrations(config, withoutMcpScope), /missing a limited MCP scope/u);
});

test('an approved CIMD client can first register during authorization without relaxing managed client validation', async () => {
  const clientId = 'https://chatgpt.com/oauth/client.json';
  const configured = { ...config, mcpClientIds: [clientId] };
  await assertBetterAuthClientRegistrations(configured, makeRegistry());
  const client = publicClient(clientId, ['mcp:read'], {
    clientDiscoveryId: 'cimd',
    tokenEndpointAuthMethod: 'private_key_jwt',
    requirePKCE: null,
  });
  await assertBetterAuthClientRegistrations(configured, makeRegistry({ clients: { ...validClients(), [clientId]: client } }));
  for (const patch of [
    { clientDiscoveryId: null },
    { requirePKCE: false },
    { skipConsent: true },
    { tokenEndpointAuthMethod: 'client_secret_post' },
  ]) {
    await assert.rejects(
      assertBetterAuthClientRegistrations(
        configured,
        makeRegistry({ clients: { ...validClients(), [clientId]: { ...client, ...patch } } }),
      ),
      /disabled or does not require Authorization Code with PKCE/u,
    );
  }
  await assert.rejects(
    assertBetterAuthClientRegistrations({ ...config, mcpClientIds: ['https://127.0.0.1/client.json'] }, makeRegistry()),
    /Invalid approved MCP metadata document URL/u,
  );
});
