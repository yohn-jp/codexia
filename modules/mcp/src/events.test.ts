import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { McpEventHost, McpEventSubscription } from '@codexia/contracts';
import type { WebhookSender } from '@modelcontextprotocol/server/ext/events';
import { createChangeSetEvents } from './events.js';
import { createMcpHttpContribution } from './http.js';

function fixture(sender?: WebhookSender) {
  const stored = new Map<string, McpEventSubscription>();
  const state = { permitted: true, changes: [] as { id: string; version: number; status: string; occurredAt: string }[] };
  const host: McpEventHost = {
    subscriptions: {
      get: async id => stored.get(id),
      put: async record => void stored.set(record.id, record),
      delete: async id => stored.delete(id),
      async *listByName(name) {
        for (const record of stored.values()) if (record.name === name) yield record;
      },
    },
    projectFor: async () => (state.permitted ? 'project-1' : undefined),
    recentChanges: async () => state.changes,
  };
  const events = createChangeSetEvents(host, { pollIntervalMs: 60_000, ...(sender ? { sender } : {}) });
  const contribution = createMcpHttpContribution({ events, strict: true });
  const context = { projectId: 'project-1', eventPrincipal: async () => 'subscriber-1' };
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const response = await contribution.handle(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
          'mcp-name': String(params.name),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'events-test', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      }),
      context as never,
    );
    const text = await response.text();
    return JSON.parse(text.startsWith('{') ? text : (/^data: (.*)$/mu.exec(text)?.[1] ?? 'null'));
  };
  const subscription = (url: string) => ({
    name: 'changeset.status_changed',
    arguments: {},
    delivery: { mode: 'webhook', url, secret: `whsec_${randomBytes(32).toString('base64')}` },
  });
  return { stored, state, events, rpc, subscription };
}

test('a callback that is not a public HTTPS endpoint is refused and stores nothing', async t => {
  const { rpc, subscription, stored, events } = fixture();
  t.after(() => events.dispose());
  assert.equal((await rpc('events/subscribe', subscription('http://receiver.example.com/events'))).error.code, -32602);
  const refused = await rpc('events/subscribe', subscription('https://127.0.0.1/events'));
  assert.equal(refused.error.data.reason, 'connection_refused', JSON.stringify(refused));
  assert.equal(stored.size, 0);
});

test('a retry is withheld after permission is withdrawn, and unsubscribe stops delivery', async t => {
  const posts: { headers: Record<string, string>; body: string }[] = [];
  const { rpc, subscription, stored, state, events } = fixture(async request => {
    posts.push({ headers: { ...request.headers }, body: request.body });
    const body = JSON.parse(request.body);
    if (body.challenge) return { status: 200, body: JSON.stringify({ challenge: body.challenge }) };
    return { status: 500, body: '' };
  });
  t.after(() => events.dispose());
  const deliveries = () => posts.filter(post => JSON.parse(post.body).eventId);
  const request = subscription('https://receiver.example.com/events');
  assert.ok((await rpc('events/subscribe', request)).result.id);

  state.changes = [{ id: 'change-1', version: 1, status: 'proposed', occurredAt: new Date().toISOString() }];
  await events.poll();
  // A pass does not wait for retries, so later changes are not held behind a failing receiver.
  while (deliveries().length === 0) await new Promise(resolve => setImmediate(resolve));
  state.permitted = false;
  // The SDK's first retry waits five seconds; the gate answers it without reaching the receiver.
  await events.extension.settled();
  assert.equal(deliveries().length, 1);

  state.permitted = true;
  assert.ok((await rpc('events/unsubscribe', { ...request, delivery: { url: request.delivery.url } })).result);
  assert.equal(stored.size, 0);
  state.changes = [{ id: 'change-2', version: 1, status: 'proposed', occurredAt: new Date().toISOString() }];
  await events.poll();
  await events.extension.settled();
  assert.equal(deliveries().length, 1);
});
