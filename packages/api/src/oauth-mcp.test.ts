import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { delegationPreset, type ProposalStatus, sameDelegations } from '@codexia/contracts';
import { boundedMemberDelegations, type MemberAccess } from './member-access.js';
import { createOAuthMcpAuthenticator } from './oauth-mcp.js';
import { canReadProposalApplication, discloseProposalStatus } from './server/receipt-read.js';

const issuer = 'https://api.codexia.example/api/auth';
const audience = 'https://api.codexia.example/mcp';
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
    ownerClientIds: ['codexia-ios'],
    delegationsFor: async clientId => (allowedClientIds.includes(clientId) ? { 'project-1': delegationPreset('propose') } : undefined),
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
  const { authorization, ...identity } = principal;
  assert.equal(typeof authorization.oauthTokenId, 'string');
  assert.equal(typeof authorization.oauthGrantId, 'string');
  assert.deepEqual(identity, {
    kind: 'external-mcp',
    issuer,
    userId: 'internal-user-17',
    clientId: 'codexia-mcp-client',
    projectIds: ['project-1'],
    delegations: { 'project-1': { ...delegationPreset('read'), compute: false } },
    scopes: ['mcp:read'],
  });
  assert.deepEqual((await instance.verify(token())).scopes, ['mcp:read', 'mcp:compute', 'mcp:propose']);
  assert.equal(instance.activeChecks(), 2);
});

test('refresh access never expands an individual MCP operation grant', async () => {
  const instance = authenticator();
  for (const operation of ['mcp:read', 'mcp:compute', 'mcp:propose']) {
    for (const scope of [operation, `offline_access ${operation}`]) {
      assert.deepEqual((await instance.verify(token({ scope }))).scopes, [operation]);
    }
  }
});

test('MCP admission requires a configured MCP client and rejects owner clients', async () => {
  const instance = authenticator({ allowedClientIds: ['another-mcp-client'] });
  await assert.rejects(instance.verify(token()), (error: unknown) => {
    assert.equal((error as { status?: unknown }).status, 403);
    assert.equal((error as { code?: unknown }).code, 'OAUTH_MCP_CLIENT_NOT_ALLOWED');
    return true;
  });
  const owner = authenticator({ allowedClientIds: ['codexia-ios'] });
  await assert.rejects(owner.verify(token({ client_id: 'codexia-ios', azp: 'codexia-ios' })), { code: 'OAUTH_MCP_CLIENT_NOT_ALLOWED' });
});

test('[TEST-AUTH-003-001] the stored assignment is read per request and fails closed', async () => {
  let projectIds: readonly string[] | undefined = ['project-1'];
  let unreadable = false;
  const admission = createOAuthMcpAuthenticator({
    issuer,
    audience,
    ownerSubject: 'internal-user-17',
    delegationsFor: async () => {
      if (unreadable) throw new Error('database unavailable');
      return projectIds && Object.fromEntries(projectIds.map(id => [id, delegationPreset('propose')]));
    },
    introspectAccessToken: async value => replies.get(value) ?? { active: false },
  });
  const admit = async () => admission.authorize(await admission.verify(token()));
  assert.deepEqual((await admit()).projectIds, ['project-1']);
  projectIds = ['project-2'];
  assert.deepEqual((await admit()).projectIds, ['project-2']);
  for (const removed of [undefined, []]) {
    projectIds = removed;
    await assert.rejects(admit(), { status: 403, code: 'OAUTH_MCP_CLIENT_NOT_ALLOWED' });
  }
  unreadable = true;
  await assert.rejects(admit(), { status: 503, code: 'OAUTH_MCP_PERMISSIONS_UNAVAILABLE' });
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

test('MCP admission requires the strict access-token type, authorization party, and MCP audience', async () => {
  const instance = authenticator();
  for (const invalid of [
    token({}, 'JWT'),
    token({ aud: 'https://api.codexia.example/api' }),
    token({ aud: 'https://other.example/mcp' }),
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

test('member registration and effective delegation use the same bound from the current assignment', () => {
  const grant = delegationPreset('apply');
  const assignments = { read: grant, propose: grant, coauthor: grant, manage: grant, hidden: grant };
  const access: MemberAccess = {
    userId: 'member',
    active: true,
    createProjects: false,
    projects: new Map([
      ['read', new Set(['read'])],
      ['propose', new Set(['read', 'propose'])],
      ['coauthor', new Set(['read', 'propose', 'write', 'approve'])],
      ['manage', new Set(['read', 'propose', 'write', 'approve', 'manage'])],
    ]),
  };
  const bounded = boundedMemberDelegations(access, assignments);
  assert.deepEqual(bounded, {
    read: delegationPreset('read'),
    propose: delegationPreset('propose'),
    coauthor: { ...grant, effects: { ...grant.effects, 'project-settings': 'propose' } },
    manage: grant,
  });
  assert.equal(sameDelegations(assignments, bounded), false);
  assert.equal(sameDelegations(bounded, boundedMemberDelegations(access, bounded)), true);
  assert.deepEqual(boundedMemberDelegations({ ...access, active: false }, assignments), {});
});

test('proposal replay and read share the coauthor receipt visibility boundary', () => {
  const status: ProposalStatus = {
    proposal: { id: 'example', snapshot: { projectId: 'project', projectVersion: 1 }, source: 'mcp', operations: [] },
    state: 'applied',
    approvedOperationIds: ['operation'],
    appliedOperationIds: ['operation'],
    stale: false,
    coauthor: { subject: 'member', clientId: 'client', grantRevision: 1, beforeProjectVersion: 1, afterProjectVersion: 2 },
    applications: [{ operationId: 'operation', generation: 1, projectVersion: 2, revisions: [], appliedBy: 'mcp:client:member' }],
  };
  for (const [owner, reader, visible] of [
    [true, undefined, true],
    [false, { userId: 'member', clientId: 'client' }, true],
    [false, { userId: 'member', clientId: 'another' }, false],
    [false, { userId: 'another', clientId: 'client' }, false],
    [false, undefined, false],
  ] as const) {
    assert.equal(canReadProposalApplication(status, owner, reader, status.applications[0]), visible);
    assert.deepEqual(discloseProposalStatus(status, owner, reader).applications, visible ? status.applications : []);
  }
  // Even an ordinary record carrying a copy of a coauthor receipt cannot establish the original client identity.
  const { coauthor: _identity, ...ordinary } = status;
  const [privateReceipt] = status.applications;
  assert.ok(privateReceipt);
  const ordinaryReceipt = { ...privateReceipt, appliedBy: 'owner' };
  ordinary.applications = [...ordinary.applications, ordinaryReceipt];
  assert.deepEqual(discloseProposalStatus(ordinary, false, { userId: 'member', clientId: 'client' }).applications, [ordinaryReceipt]);
  assert.deepEqual(discloseProposalStatus(ordinary, true).applications, ordinary.applications);
});
