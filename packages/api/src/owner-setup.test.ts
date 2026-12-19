import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { createAccessVerifier, createOwnerSetupApp } from './owner-setup.js';

const origin = 'https://codexia.example.test';
const settings = {
  // Better Auth seeds metadata at startup. A dummy password lets PostgreSQL reject SCRAM immediately.
  databaseUrl: 'postgres://fixture:fixture-only-placeholder@localhost/codexia',
  publicOrigin: origin,
  authSecret: 'x'.repeat(32),
  oauthIntrospectionClientId: 'fixture-introspection',
  oauthIntrospectionClientSecret: 'y'.repeat(32),
  ownerClientIds: ['fixture-ios'],
};

test('setup-only Fastify admits only the narrow setup routes without leaking authentication or business data', async t => {
  const app = createOwnerSetupApp(settings, async () => true);
  t.after(() => app.close());
  for (const [method, url] of [
    ['GET', '/api/projects'],
    ['POST', '/mcp'],
    ['GET', '/api/auth/get-session'],
    ['POST', '/api/auth/sign-up/email'],
    ['POST', '/api/auth/codexia/owner-session'],
    ['POST', '/api/auth/oauth2/register'],
    ['GET', '/api/auth/passkey/list-user-passkeys'],
    ['OPTIONS', '/api/auth/codexia/setup/authorize'],
  ] as const) {
    const response = await app.inject({ method, url });
    assert.equal(response.statusCode, 403, url);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
});

test('setup key admission rejects cross-origin, ambient API bearer, and non-JSON requests', async t => {
  const app = createOwnerSetupApp(settings, async () => true);
  t.after(() => app.close());
  for (const headers of [
    { 'content-type': 'application/json' },
    { origin: 'https://other.example.test', 'content-type': 'application/json' },
    { origin, 'content-type': 'application/json', authorization: 'Bearer ordinary-grant' },
    { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-site' },
    { origin, 'content-type': 'text/plain' },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/codexia/setup/authorize',
      headers: { host: new URL(origin).host, 'x-forwarded-proto': 'https', ...headers },
      payload: '{"key":"fixture"}',
    });
    assert.equal(response.statusCode, 403);
  }
});

test('only a live signed product assertion admits setup input validation', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const issuer = 'https://fixture.cloudflareaccess.com';
  const audience = 'a'.repeat(64);
  const verify = createAccessVerifier({ team: 'fixture', audience }, async () => publicKey);
  const app = createOwnerSetupApp(settings, verify);
  t.after(() => app.close());
  const now = Math.floor(Date.now() / 1000);
  const sign = (claims = {}) =>
    new SignJWT({ iss: issuer, aud: audience, iat: now, exp: now + 60, ...claims }).setProtectedHeader({ alg: 'RS256' }).sign(privateKey);
  const url = '/api/auth/codexia/setup/authorize';
  const send = (token?: string, host = new URL(origin).host, path = url) =>
    app.inject({
      method: 'POST',
      url: path,
      headers: {
        host,
        origin,
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
        ...(token ? { 'cf-access-jwt-assertion': token } : {}),
      },
      payload: { key: '' },
    });
  const valid = await sign();
  for (const token of [
    undefined,
    `${valid}x`,
    await sign({ iss: origin }),
    await sign({ aud: 'other' }),
    await sign({ exp: now - 1 }),
    await sign({ exp: undefined }),
    await sign({ iat: now + 60 }),
  ]) {
    assert.equal((await send(token)).statusCode, 403);
  }
  assert.equal((await send(valid, 'other.example.test')).statusCode, 403);
  assert.equal((await send(valid)).statusCode, 400);
  assert.deepEqual((await send(valid, undefined, `${url}?key=fixture`)).json(), { code: 'SETUP_REQUEST_INVALID' });
});
