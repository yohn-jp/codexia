import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Pool } from 'pg';
import { createBetterAuthRuntime } from '../src/better-auth.js';
import { assertDisposableAuthFixtureDatabaseUrl } from './fixtures/better-auth-server.js';

const AUTH_SECRET = 'codexia-fixture-auth-secret-at-least-32-bytes-long';
const ORIGIN = 'http://127.0.0.1:4319';
const MANAGEMENT = `${ORIGIN}/api/auth/codexia/owner-security/oidc`;

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

/** A controllable provider: it echoes the requested nonce unless a scenario overrides it. */
async function startIdp() {
  const keys = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k', use: 'sig', alg: 'RS256' };
  const codes = new Map<string, { nonce: string; challenge: string }>();
  const idp = { issuer: '', subject: 'upstream-owner', nonceOverride: undefined as string | undefined, close: async () => {} };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', idp.issuer);
    const json = (value: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      json({
        issuer: idp.issuer,
        authorization_endpoint: `${idp.issuer}/authorize`,
        token_endpoint: `${idp.issuer}/token`,
        jwks_uri: `${idp.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      });
    } else if (url.pathname === '/jwks') json({ keys: [jwk] });
    else if (url.pathname === '/authorize') {
      const nonce = url.searchParams.get('nonce');
      const challenge = url.searchParams.get('code_challenge');
      if (!nonce || !challenge) return json({ error: 'invalid_request' }, 400);
      const code = randomUUID();
      codes.set(code, { nonce, challenge });
      const callback = new URL(url.searchParams.get('redirect_uri') ?? '');
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', url.searchParams.get('state') ?? '');
      response.writeHead(302, { location: callback.toString() });
      response.end();
    } else if (url.pathname === '/token') {
      const form = new URLSearchParams(await body(request));
      const issued = codes.get(form.get('code') ?? '');
      const challenge = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');
      if (issued?.challenge !== challenge) return json({ error: 'invalid_grant' }, 400);
      const idToken = await new SignJWT({ email: 'owner@example.test', email_verified: true, nonce: idp.nonceOverride ?? issued.nonce })
        .setProtectedHeader({ alg: 'RS256', kid: 'k' })
        .setIssuer(idp.issuer)
        .setAudience('managed-client')
        .setSubject(idp.subject)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(keys.privateKey);
      json({ access_token: 'upstream', token_type: 'Bearer', expires_in: 300, id_token: idToken });
    } else json({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  idp.issuer = `http://127.0.0.1:${address.port}`;
  idp.close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return idp;
}

test('[TEST-AUTH-005-002] owner-managed OIDC is verified by the owner before activation and admits only that identity', {
  skip: !process.env.CODEXIA_AUTH_TEST_DATABASE_URL,
  timeout: 120_000,
}, async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL ?? '';
  assertDisposableAuthFixtureDatabaseUrl(databaseUrl);
  process.env.NODE_ENV = 'test';
  const reset = new Pool({ connectionString: databaseUrl });
  await reset.query('DROP SCHEMA IF EXISTS codexia_auth CASCADE; CREATE SCHEMA codexia_auth');
  await reset.end();
  const idp = await startIdp();
  const ownerId = 'owner-1';
  const runtime = createBetterAuthRuntime({
    databaseUrl,
    publicOrigin: ORIGIN,
    authSecret: AUTH_SECRET,
    oauthIntrospectionClientId: 'introspector',
    oauthIntrospectionClientSecret: 'introspector-secret-at-least-16',
    ownerSubject: ownerId,
    ownerClientIds: ['owner-client'],
    oidcAllowedOrigins: [idp.issuer],
    allowInsecureLoopbackForTests: true,
  });
  t.after(async () => {
    await runtime.pool.end();
    await idp.close();
  });
  const context = await runtime.auth.$context;
  await context.runMigrations();
  await context.adapter.create({
    model: 'user',
    forceAllowId: true,
    data: { id: ownerId, name: 'Owner', email: 'owner@example.test', emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
  });

  /** A browser-like cookie jar holding one fresh owner session. */
  async function ownerBrowser() {
    const session = await context.internalAdapter.createSession(ownerId);
    const signature = createHmac('sha256', AUTH_SECRET).update(session.token).digest('base64');
    const jar = new Map([['codexia.session_token', encodeURIComponent(`${session.token}.${signature}`)]]);
    const send = async (url: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set('cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
      headers.set('origin', ORIGIN);
      const response = await runtime.handler(new Request(url, { ...init, headers, redirect: 'manual' }));
      for (const line of response.headers.getSetCookie()) {
        const [pair = ''] = line.split(';', 1);
        const index = pair.indexOf('=');
        jar.set(pair.slice(0, index), pair.slice(index + 1));
      }
      return response;
    };
    return { send };
  }
  const browser = await ownerBrowser();
  const status = async () => (await (await browser.send(MANAGEMENT)).json()) as Record<string, unknown>;
  const command = async (name: string, extra: Record<string, unknown> = {}, operationId: string = randomUUID()) =>
    browser.send(`${MANAGEMENT}/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationId, revision: (await status()).revision, ...extra }),
    });
  /** Follow the provider redirect back to the registered public callback. */
  async function callback(authorizationUrl: string, sender = browser) {
    const provider = await fetch(authorizationUrl, { redirect: 'manual' });
    const location = provider.headers.get('location');
    assert.ok(location, `provider refused: ${provider.status}`);
    assert.equal(new URL(location).pathname, '/api/auth/sso/callback/codexia-owner-oidc');
    return sender.send(location);
  }
  const publicSignIn = () =>
    browser.send(`${ORIGIN}/api/auth/sign-in/sso`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'codexia-owner-oidc', callbackURL: `${ORIGIN}/console` }),
    });

  const registration = { issuer: idp.issuer, clientId: 'managed-client', clientSecret: 'managed-client-secret-value' };
  const outside = await command('stage', { ...registration, issuer: 'https://unapproved.example.test' });
  assert.equal(outside.status, 400);
  const staged = await command('stage', registration);
  assert.equal(staged.status, 200, await staged.clone().text());
  const summary = await staged.text();
  assert.equal(JSON.parse(summary).status, 'staged');
  assert.doesNotMatch(summary, /managed-client-secret-value/u);
  assert.equal((await publicSignIn()).status, 404, 'a candidate is not usable for ordinary sign-in');
  assert.equal((await command('activate')).status, 409);

  // Another owner session cannot consume this session's verification transaction.
  const started = (await (await command('link')).json()) as { url: string };
  const other = await ownerBrowser();
  await callback(started.url, other);
  assert.equal((await status()).status, 'staged');

  // An ID token bound to a different sign-in is rejected.
  idp.nonceOverride = 'another-sign-in';
  await callback(((await (await command('link')).json()) as { url: string }).url);
  assert.equal((await status()).status, 'staged');
  idp.nonceOverride = undefined;

  await callback(((await (await command('link')).json()) as { url: string }).url);
  assert.equal((await status()).status, 'verified');

  const operationId = randomUUID();
  const revision = (await status()).revision;
  const activate = () =>
    browser.send(`${MANAGEMENT}/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationId, revision }),
    });
  assert.equal(((await (await activate()).json()) as { status: string }).status, 'active');
  assert.equal(((await (await activate()).json()) as { status: string }).status, 'active', 'a replay reports the same effect');
  const stale = await browser.send(`${MANAGEMENT}/disable`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: randomUUID(), revision }),
  });
  assert.equal(stale.status, 412);

  const elsewhere = await browser.send(`${ORIGIN}/api/auth/sign-in/sso`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'codexia-owner-oidc', callbackURL: `${idp.issuer}/elsewhere` }),
  });
  assert.equal(elsewhere.status, 404);

  const signIn = await publicSignIn();
  assert.equal(signIn.status, 200, await signIn.clone().text());
  const signedIn = await callback(((await signIn.json()) as { url: string }).url);
  assert.equal(signedIn.headers.get('location'), `${ORIGIN}/console`);

  idp.subject = 'someone-else';
  const denied = await callback(((await (await publicSignIn()).json()) as { url: string }).url);
  assert.match(denied.headers.get('location') ?? '', /OWNER_OIDC_IDENTITY_DENIED/u);
  idp.subject = 'upstream-owner';
  assert.equal(await context.adapter.count({ model: 'user' }), 1);
  assert.equal(await context.adapter.count({ model: 'account' }), 1);

  assert.equal((await command('disable')).status, 200);
  assert.equal((await publicSignIn()).status, 404);
  assert.equal((await command('remove', { target: 'active' })).status, 409, 'a Passkey must remain');
  await context.adapter.create({
    model: 'passkey',
    data: { userId: ownerId, publicKey: 'pk', credentialID: 'cred', counter: 0, deviceType: 'singleDevice', backedUp: false },
  });
  assert.equal((await command('remove', { target: 'active' })).status, 200);
  assert.equal((await status()).status, 'unconfigured');
  assert.equal(await context.adapter.count({ model: 'account' }), 0);
});
