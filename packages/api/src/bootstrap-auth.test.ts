import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { assertInitialAuthBootstrapMode, createBetterAuthBootstrap, resolvePasskeyBootstrapRpId } from './bootstrap-auth.js';

test('Passkey bootstrap uses the production auth hostname as RP ID only from a strict setup subdomain', () => {
  assert.equal(
    resolvePasskeyBootstrapRpId('https://api.codexia.example.test', 'https://bootstrap.api.codexia.example.test:8443'),
    'api.codexia.example.test',
  );
  assert.throws(
    () => resolvePasskeyBootstrapRpId('https://api.codexia.example.test', 'https://bootstrap.example.test:8443'),
    /strict subdomain/u,
  );
  assert.throws(
    () => resolvePasskeyBootstrapRpId('https://api.codexia.example.test', 'https://api.codexia.example.test:8443'),
    /strict subdomain/u,
  );
});

test('Passkey bootstrap permits only an explicit test loopback origin override', () => {
  assert.throws(() => resolvePasskeyBootstrapRpId('http://127.0.0.1:3000', 'http://127.0.0.1:8443', true), /HTTPS origins/u);
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    assert.equal(resolvePasskeyBootstrapRpId('http://127.0.0.1:3000', 'http://127.0.0.1:8443', true), '127.0.0.1');
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test('first-owner enrollment requires the approved Passkey identity', () => {
  assert.doesNotThrow(() =>
    assertInitialAuthBootstrapMode({
      passkeyBootstrap: { ownerId: 'owner-123', ownerEmail: 'owner@example.test', ownerName: 'Approved Owner' },
    }),
  );
  assert.throws(() => assertInitialAuthBootstrapMode({}), /approved Passkey identity/u);
});

test('the enrollment listener refuses foreign origins and every other route', async () => {
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const config = {
    databaseUrl: 'postgresql://codexia_auth_runtime@127.0.0.1:1/codexia',
    publicOrigin: origin,
    apiAudience: 'http://127.0.0.1:1/api',
    passkeyRpId: '127.0.0.1',
    authSecret: 'codexia-auth-bootstrap-listener-fixture-secret',
    oauthIntrospectionClientId: 'bootstrap-introspection-client',
    oauthIntrospectionClientSecret: 'bootstrap-introspection-secret-32-characters',
    ownerClientIds: ['bootstrap-ios-client'],
    allowInsecureLoopbackForTests: true,
  };
  assert.throws(() => createBetterAuthBootstrap(config, {}), /exact owner identity/u);
  const bootstrap = createBetterAuthBootstrap(
    { ...config, passkeyBootstrap: { ownerId: 'owner-123', ownerEmail: 'owner@example.test', ownerName: 'Approved Owner' } },
    {},
  );
  probe.on('request', bootstrap.listener);
  try {
    const post = async (path: string, from = origin) =>
      (await fetch(origin + path, { method: 'POST', headers: { origin: from, connection: 'close' } })).status;
    assert.equal(await post('/register', 'https://attacker.example'), 403);
    assert.equal(await post('/login'), 404);
    assert.equal(await post('/api/auth/admin/oauth2/create-client'), 404);
  } finally {
    await new Promise<void>(resolve => probe.close(() => resolve()));
    await bootstrap.close();
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});
