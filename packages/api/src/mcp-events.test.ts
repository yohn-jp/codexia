import assert from 'node:assert/strict';
import test from 'node:test';
import type { McpEventSubscription } from '@codexia/contracts';
import { oauthGrantId } from './auth-credentials.js';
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
      updateVerificationByIdentifier: async (identifier: string, value: Pick<Row, 'value' | 'expiresAt'>) => {
        const row = rows.get(identifier);
        if (row) rows.set(identifier, { ...row, ...value });
      },
    },
  } as unknown as McpEventAuthContext;
  const access = createMcpEventAccess({
    context: async () => context,
    secretKey: 'test-only-secret-key',
    audience: 'https://codexia.example/api',
    ownerSubject: 'owner',
    issuer: 'https://codexia.example/api/auth',
  });
  const put = (id: string, clientId: string, expiresAt: number) =>
    access.subscriptions.put({
      id,
      name: 'changeset.status_changed',
      principal: JSON.stringify(['owner', clientId, 'project', 'consent']),
      expiresAt,
    } as McpEventSubscription);
  const listed = async () => {
    const ids: string[] = [];
    for await (const record of access.subscriptions.listByName('changeset.status_changed')) ids.push(record.id);
    return ids;
  };
  return { rows, access, put, listed };
}

test('listing reaches every stored subscription, drops expired rows and a withdrawn grant unbinds its own', async () => {
  const { rows, access, put, listed } = fixture();
  for (let index = 0; index < 30; index++) await put(`expired-${index}`, 'kept', Date.now() - 60 * 60 * 1000);
  const count = 1100;
  for (let index = 0; index < count; index++) await put(`live-${index}`, index % 2 ? 'withdrawn' : 'kept', Date.now() + 60_000);

  assert.equal((await listed()).length, count);
  assert.equal(rows.size, count);

  await access.revokeGrant(oauthGrantId('https://codexia.example/api/auth', 'owner', 'withdrawn'));
  const consents = { kept: new Set<string>(), withdrawn: new Set<string>() };
  for await (const record of access.subscriptions.listByName('changeset.status_changed')) {
    const [, clientId, , consentId] = JSON.parse(record.principal) as string[];
    consents[clientId as keyof typeof consents].add(consentId as string);
  }
  assert.deepEqual([[...consents.kept], [...consents.withdrawn]], [['consent'], ['']]);
});
