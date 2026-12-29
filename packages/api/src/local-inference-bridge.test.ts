import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import type { EventStreamAuthorization } from './auth-credentials.js';
import { LocalInferenceBridges, type LocalInferenceSession } from './local-inference-bridge.js';

const session: LocalInferenceSession = { ownerId: 'owner', sessionId: 'session-one', expiresAt: Date.now() + 60_000 };

function inferOnce(bridges: LocalInferenceBridges, authorization?: EventStreamAuthorization, signal = new AbortController().signal) {
  const infer = bridges.forProject('project-one', authorization);
  assert.ok(infer);
  return infer({ system: 's', prompt: 'p' }, signal);
}

async function connect(bridges: LocalInferenceBridges, validate: () => Promise<LocalInferenceSession | undefined>) {
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer();
  server.on('upgrade', (request, socket, head) =>
    sockets.handleUpgrade(request, socket, head, ws => bridges.attach('project-one', session, ws, validate)),
  );
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const desktop = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  await once(desktop, 'open');
  desktop.send(JSON.stringify({ type: 'ready' }));
  for (let i = 0; i < 100 && !bridges.forProject('project-one'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  return { desktop, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test('inference is bound to the active request, ignores other ids, and rejects a concurrent request', async () => {
  const bridges = new LocalInferenceBridges();
  const { desktop, close } = await connect(bridges, async () => session);
  try {
    const infer = bridges.forProject('project-one');
    assert.ok(infer);
    assert.equal(bridges.forProject('project-two'), undefined);
    const seen = new Promise<{ id: string }>(resolve => desktop.once('message', raw => resolve(JSON.parse(String(raw)))));
    const first = infer({ system: 's', prompt: 'p' }, new AbortController().signal);
    const { id } = await seen;
    await assert.rejects(infer({ system: 's', prompt: 'p' }, new AbortController().signal), /busy/u);
    desktop.send(JSON.stringify({ type: 'result', id: 'other', text: 'stale' }));
    desktop.send(JSON.stringify({ type: 'result', id, text: 'answer' }));
    assert.equal(await first, 'answer');
  } finally {
    bridges.close();
    await close();
  }
});

test('an expired owner session closes the connection with 1008 and fails the request', async () => {
  const bridges = new LocalInferenceBridges();
  const { desktop, close } = await connect(bridges, async () => undefined);
  try {
    const closed = once(desktop, 'close');
    await assert.rejects(inferOnce(bridges), /authorization expired/u);
    assert.equal((await closed)[0], 1008);
    assert.equal(bridges.has('project-one'), false);
  } finally {
    bridges.close();
    await close();
  }
});

test('a disconnect fails the pending request and revokeSession closes the owner connection', async () => {
  const bridges = new LocalInferenceBridges();
  const { desktop, close } = await connect(bridges, async () => session);
  try {
    const pending = inferOnce(bridges);
    await once(desktop, 'message');
    const closed = once(desktop, 'close');
    bridges.revokeSession('session-one');
    await assert.rejects(pending, /disconnected/u);
    assert.equal((await closed)[0], 1008);
  } finally {
    bridges.close();
    await close();
  }
});

test('revoking an MCP token aborts only its call and leaves the Desktop connection usable', async () => {
  const bridges = new LocalInferenceBridges();
  const { desktop, close } = await connect(bridges, async () => session);
  try {
    const authorization = { expiresAt: Date.now() + 60_000, oauthTokenId: 'token-one', oauthGrantId: 'grant-one' };
    const revoked = inferOnce(bridges, authorization);
    await once(desktop, 'message');
    bridges.revokeCredential({ kind: 'oauth-token', oauthTokenId: 'other-token' });
    bridges.revokeCredential({ kind: 'oauth-token', oauthTokenId: 'token-one' });
    await assert.rejects(revoked, /cancelled/u);
    assert.equal(JSON.parse(String((await once(desktop, 'message'))[0])).type, 'cancel');
    assert.ok(bridges.forProject('project-one'));
    await assert.rejects(inferOnce(bridges, { ...authorization, expiresAt: Date.now() - 1 }), /expired/u);
    const aborted = new AbortController();
    aborted.abort();
    const sent: unknown[] = [];
    desktop.on('message', frame => sent.push(frame));
    await assert.rejects(inferOnce(bridges, authorization, aborted.signal), /cancelled/u);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(sent, [], 'an already aborted request is never sent to the Desktop');
  } finally {
    bridges.close();
    await close();
  }
});

test("one user's desktop is never used for another user of the same work", async () => {
  const bridges = new LocalInferenceBridges();
  const { close } = await connect(bridges, async () => session);
  try {
    assert.ok(bridges.forProject('project-one'));
    assert.equal(bridges.forProject('project-one', undefined, 'member'), undefined);
    assert.equal(bridges.has('project-one', 'member'), false);
  } finally {
    bridges.close();
    await close();
  }
});
