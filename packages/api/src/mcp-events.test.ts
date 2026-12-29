import assert from 'node:assert/strict';
import test from 'node:test';
import type { McpEventSubscription } from '@codexia/contracts';
import { delegationPreset } from '@codexia/contracts';
import { createMcpEventAccess, type McpEventAuthContext } from './mcp-events.js';

type Where = Parameters<McpEventAuthContext['adapter']['findMany']>[0]['where'];
interface Row {
  id: string;
  identifier: string;
  value: string;
  expiresAt: Date;
}

/** The verification model with the adapter's default page of 100 rows. */
function fixture() {
  const rows = new Map<string, Row>();
  let sequence = 0;
  const matches = (row: Row, where: Where) =>
    where.every(({ field, value, operator }) => {
      const actual = row[field as keyof Row];
      if (operator === 'starts_with') return String(actual).startsWith(String(value));
      if (operator === 'gt') return actual > value;
      if (operator === 'lt') return actual < value;
      return actual === value;
    });
  const select = (where: Where) => [...rows.values()].filter(row => matches(row, where)).sort((a, b) => a.id.localeCompare(b.id));
  const context = {
    adapter: {
      findOne: async ({ where }: { where: Where }) => select(where)[0] ?? null,
      findMany: async ({ where, limit = 100 }: { where: Where; limit?: number }) => select(where).slice(0, limit),
      deleteMany: async ({ where }: { where: Where }) => {
        const found = select(where);
        for (const row of found) rows.delete(row.identifier);
        return found.length;
      },
    },
    internalAdapter: {
      createVerificationValue: async (value: Omit<Row, 'id'>) => {
        rows.set(value.identifier, { id: String(sequence++).padStart(8, '0'), ...value });
      },
      updateVerificationByIdentifier: async () => undefined,
    },
  } as unknown as McpEventAuthContext;
  const access = createMcpEventAccess({
    context: async () => context,
    secretKey: 'test-only-secret-key',
    audience: 'https://codexia.example/api',
    ownerSubject: 'owner',
  });
  const put = (id: string, clientId: string, expiresAt: number) =>
    access.subscriptions.put({
      id,
      name: 'changeset.status_changed',
      principal: JSON.stringify(['owner', clientId, '00000000-0000-4000-8000-000000000001', 'consent']),
      expiresAt,
    } as McpEventSubscription);
  const listed = async () => {
    const ids: string[] = [];
    for await (const record of access.subscriptions.listByName('changeset.status_changed')) ids.push(record.id);
    return ids;
  };
  return { rows, put, listed };
}

test('listing reaches every stored subscription, and drops expired rows', async () => {
  const { rows, put, listed } = fixture();
  for (let index = 0; index < 30; index++) await put(`expired-${index}`, 'kept', Date.now() - 60 * 60 * 1000);
  const count = 1100;
  for (let index = 0; index < count; index++) await put(`live-${index}`, 'kept', Date.now() + 60_000);

  assert.equal((await listed()).length, count);
  assert.equal(rows.size, count);
});

function permissionFixture(memberProjects: Record<string, readonly string[]> = {}) {
  const audience = 'https://codexia.example/api';
  const consent = { id: 'consent', clientId: 'client', scopes: ['mcp:read'], updatedAt: new Date(1_000) };
  const credential = { id: 'last', expiresAt: new Date(Date.now() + 60_000), scopes: ['mcp:read'], resources: [audience] };
  let duringRead = () => {};
  const models: Record<string, unknown[]> = {
    oauthConsent: [consent],
    mcpClientGrant: [{ id: 'client', delegations: { '00000000-0000-4000-8000-000000000001': delegationPreset('propose') } }],
    oauthClient: [
      {
        disabled: false,
        clientDiscoveryId: 'cimd',
        tokenEndpointAuthMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        scopes: ['mcp:read'],
      },
    ],
    oauthClientResource: [{ resourceId: audience }],
    oauthRefreshToken: [credential],
  };
  const context = {
    adapter: {
      findOne: async ({ model }: { model: string }) => models[model]?.[0] ?? null,
      findMany: async ({ model, where = [], limit = 100 }: { model: string; where?: Where; limit?: number }) => {
        if (model === 'oauthRefreshToken') duringRead();
        const rows = models[model] ?? [];
        // Only the credential pagination has relevant query fields in this fixture.
        const after = where.find(field => field.field === 'id' && field.operator === 'gt')?.value;
        return structuredClone(
          (after === undefined ? rows : rows.filter(row => String((row as { id: string }).id) > String(after))).slice(0, limit),
        );
      },
    },
  } as unknown as McpEventAuthContext;
  const access = createMcpEventAccess({
    context: async () => context,
    secretKey: 'test-only',
    audience,
    ownerSubject: 'owner',
    memberProjectIds: async userId => memberProjects[userId],
  });
  return {
    access,
    consent,
    credential,
    models,
    setDuringRead: (operation: () => void) => {
      duringRead = operation;
    },
  };
}

test('a valid read credential remains usable after earlier pages contain only revoked or unrelated credentials', async () => {
  const { access, credential, models } = permissionFixture();
  const unusable = Array.from({ length: 200 }, (_, index) => ({
    ...credential,
    id: String(index).padStart(4, '0'),
    expiresAt: new Date(credential.expiresAt.getTime() + 60_000),
    ...(index % 2 === 0 ? { revoked: new Date() } : { scopes: ['mcp:propose'] }),
  }));
  models.oauthRefreshToken = [...unusable, credential];
  const principal = await access.principal('client', 'owner', '00000000-0000-4000-8000-000000000001');
  assert.ok(principal);
  assert.equal(await access.projectFor(principal), '00000000-0000-4000-8000-000000000001');
  models.oauthRefreshToken = unusable;
  assert.equal(await access.projectFor(principal), undefined);
});

test('a session-bound credential is inactive after the session expires, unlike offline refresh credentials', async () => {
  const { access, credential, models } = permissionFixture();
  const session = { id: 'session', expiresAt: new Date(Date.now() + 60_000) };
  models.session = [session];
  models.oauthRefreshToken = [];
  models.oauthAccessToken = [{ ...credential, sessionId: session.id }];
  const principal = await access.principal('client', 'owner', '00000000-0000-4000-8000-000000000001');
  assert.ok(principal);
  session.expiresAt = new Date(Date.now() - 1_000);
  assert.equal(await access.projectFor(principal), undefined);

  models.oauthAccessToken = [];
  models.oauthRefreshToken = [{ ...credential, sessionId: session.id, authorizationCodeId: 'code' }];
  assert.equal(await access.projectFor(principal), undefined);
  models.oauthRefreshToken = [{ ...credential, sessionId: null, authorizationCodeId: 'code' }];
  assert.equal(await access.projectFor(principal), undefined);
  models.oauthRefreshToken = [{ ...credential, sessionId: session.id, scopes: ['mcp:read', 'offline_access'] }];
  assert.equal(await access.projectFor(principal), '00000000-0000-4000-8000-000000000001');
});

test('an unassignment and reassignment during a permission read does not pass for the earlier subscription', async () => {
  const { access, consent, setDuringRead } = permissionFixture();
  const principal = await access.principal('client', 'owner', '00000000-0000-4000-8000-000000000001');
  assert.ok(principal);
  assert.equal(await access.projectFor(principal), '00000000-0000-4000-8000-000000000001');

  setDuringRead(() => {
    consent.updatedAt = new Date(consent.updatedAt.getTime() + 1);
  });
  assert.equal(await access.projectFor(principal), undefined);
  setDuringRead(() => {});
  assert.equal(await access.projectFor(principal), undefined);
});

test('an additional user receives events only for the works currently delegated within their assignment', async () => {
  const delegated: Record<string, readonly string[]> = { member: ['00000000-0000-4000-8000-000000000001'] };
  const { access } = permissionFixture(delegated);
  const principal = await access.principal('client', 'member', '00000000-0000-4000-8000-000000000001');
  assert.ok(principal);
  assert.equal(await access.projectFor(principal), '00000000-0000-4000-8000-000000000001');
  assert.equal(await access.principal('client', 'stranger', '00000000-0000-4000-8000-000000000001'), null);
  delete delegated.member;
  assert.equal(await access.projectFor(principal), undefined);
});
