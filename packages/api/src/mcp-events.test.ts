import assert from 'node:assert/strict';
import test from 'node:test';
import type { McpEventSubscription } from '@codexia/contracts';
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
      principal: JSON.stringify(['owner', clientId, 'project', 'consent']),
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
