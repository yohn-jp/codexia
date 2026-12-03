import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createOAuthMcpAuthenticator, parseOAuthMcpProjectAssignments } from './oauth-mcp.js';

const issuer = 'https://api.codexia.example/api/auth';
const audience = 'https://api.codexia.example/api';
const now = Math.floor(Date.now() / 1000);
const replies = new Map<string, Record<string, unknown>>();

function token(overrides: Record<string, unknown> = {}, tokenType = 'Bearer'): string {
  const opaque = `synthetic-mcp-${randomUUID()}`;
  replies.set(opaque, {
      active: true,
      iss: issuer,
      sub: 'internal-user-17',
      aud: audience,
      client_id: 'codexia-mcp-client',
      azp: 'codexia-mcp-client',
      scope: 'offline_access mcp:read mcp:compute mcp:propose',
      exp: now + 300,
      token_type: tokenType,
      ...overrides,
  });
  return opaque;
}

function authenticator(options: { active?: boolean; allowedClientIds?: readonly string[]; online?: () => Promise<boolean> } = {}) {
  let activeChecks = 0;
  const allowedClientIds = options.allowedClientIds ?? ['codexia-mcp-client'];
  const admission = createOAuthMcpAuthenticator({
    issuer,
    audience,
    allowedClientIds,
    ownerClientIds: ['codexia-ios'],
    projectIdsByClient: Object.fromEntries(allowedClientIds.map(clientId => [clientId, ['project-1']])),
    ownerSubject: 'internal-user-17',
    introspectAccessToken: async token => {
      activeChecks += 1;
      if (options.online) await options.online();
      if (options.active === false) return { active: false };
      return replies.get(token) ?? { active: false };
    },
  });
  return { verify: async (value: string) => admission.authorize(await admission.verify(value)), activeChecks: () => activeChecks };
}

test('verified MCP principal receives only the operation scopes granted by its token', async () => {
  const instance = authenticator();
  const principal = await instance.verify(token({ scope: 'offline_access mcp:read' }));
  assert.deepEqual(principal, {
    kind: 'external-mcp',
    issuer,
    userId: 'internal-user-17',
    clientId: 'codexia-mcp-client',
    projectIds: ['project-1'],
    scopes: ['mcp:read'],
  });
  assert.deepEqual((await instance.verify(token())).scopes, ['mcp:read', 'mcp:compute', 'mcp:propose']);
  assert.equal(instance.activeChecks(), 2);
});

test('MCP admission requires a configured MCP client and rejects owner clients', async () => {
  const instance = authenticator({ allowedClientIds: ['another-mcp-client'] });
  await assert.rejects(instance.verify(token()), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 403);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_MCP_CLIENT_NOT_ALLOWED');
    return true;
  });
  assert.throws(() => authenticator({ allowedClientIds: ['codexia-ios'] }), /allowlists must be disjoint/u);
});

test('[TEST-AUTH-003-001] MCP project assignments are required, exact, and reject malformed or duplicate mappings', () => {
  assert.throws(() => parseOAuthMcpProjectAssignments(undefined, ['codexia-mcp-client']), /is required/u);
  assert.deepEqual(parseOAuthMcpProjectAssignments('{"codexia-mcp-client":["project-1"]}', ['codexia-mcp-client']), {
    'codexia-mcp-client': ['project-1'],
  });
  for (const [raw, message] of [
    ['{"codexia-mcp-client":["project-1"],"codexia-mcp-client":["project-2"]}', /duplicate/u],
    ['{"another-client":["project-1"]}', /every configured/u],
    ['{"codexia-mcp-client":[]}', /non-empty/u],
    ['{"codexia-mcp-client":["project-1","project-1"]}', /unique/u],
    ['["project-1"]', /JSON object/u],
  ] as const) {
    assert.throws(() => parseOAuthMcpProjectAssignments(raw, ['codexia-mcp-client']), message);
  }
  assert.throws(
    () =>
      createOAuthMcpAuthenticator({
        issuer,
        audience,
        allowedClientIds: ['codexia-mcp-client'],
        ownerClientIds: ['codexia-ios'],
        projectIdsByClient: {},
        ownerSubject: 'internal-user-17',
        introspectAccessToken: async () => ({ active: true }),
      }),
    /Every allowed OAuth MCP client/u,
  );
});

test('MCP principal stays bound to the explicitly configured internal user', async () => {
  const instance = authenticator();
  await assert.rejects(instance.verify(token({ sub: 'another-internal-user' })), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 403);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_MCP_SUBJECT_NOT_ALLOWED');
    return true;
  });
  assert.equal(instance.activeChecks(), 1);
});

test('MCP tokens cannot carry owner or unrecognized operational scopes', async () => {
  const instance = authenticator();
  await assert.rejects(instance.verify(token({ scope: 'mcp:read codexia:api' })), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 403);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_MCP_SCOPE_INVALID');
    return true;
  });
  await assert.rejects(instance.verify(token({ scope: 'mcp:approve mcp:apply' })), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 403);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_MCP_SCOPE_INVALID');
    return true;
  });
  await assert.rejects(instance.verify(token({ scope: 'offline_access' })), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 403);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_MCP_SCOPE_INVALID');
    return true;
  });
  await assert.rejects(instance.verify(token({ scope: undefined, scp: 'mcp:read' })), (error: unknown) => {
    assert.equal((error as { code?: unknown }).code, 'OAUTH_TOKEN_INVALID');
    return true;
  });
});

test('MCP admission rejects an inactive token and fails closed on introspection outage', async () => {
  const inactive = authenticator({ active: false });
  await assert.rejects(inactive.verify(token()), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 401);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_TOKEN_INACTIVE');
    return true;
  });
  const unavailable = authenticator({
    online: async () => {
      throw new Error('offline');
    },
  });
  await assert.rejects(unavailable.verify(token()), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 503);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_TOKEN_STATUS_UNAVAILABLE');
    return true;
  });
});

test('MCP admission requires the strict access-token type, authorization party, and API audience', async () => {
  const instance = authenticator();
  for (const invalid of [
    token({}, 'JWT'),
    token({ aud: 'https://other.example/api' }),
    token({ iss: 'https://other.example/api/auth' }),
    token({ exp: now - 20 }),
  ]) {
    await assert.rejects(instance.verify(invalid), (error: unknown) => {
      assert.equal((error as { status?: unknown }).status, 401);
      assert.equal((error as { code?: unknown }).code, 'OAUTH_TOKEN_INVALID');
      return true;
    });
  }
});
