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
  const idp = {
    issuer: '',
    subject: 'upstream-owner',
    nonceOverride: undefined as string | undefined,
    tokenEndpoint: undefined as string | undefined,
    redirectDiscovery: false,
    close: async () => {},
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', idp.issuer);
    const json = (value: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === '/.well-known/openid-configuration' && idp.redirectDiscovery) {
      response.writeHead(302, { location: `${idp.issuer}/moved` });
      response.end();
    } else if (url.pathname === '/.well-known/openid-configuration' || url.pathname === '/moved') {
      json({
        issuer: idp.issuer,
        authorization_endpoint: `${idp.issuer}/authorize`,
        token_endpoint: idp.tokenEndpoint ?? `${idp.issuer}/token`,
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
  const runtimes: ReturnType<typeof createBetterAuthRuntime>[] = [];
  /** Each call is a separate process view of the same database and operator secret. */
  function startRuntime(oidcAllowedOrigins: string[]) {
    const started = createBetterAuthRuntime({
      databaseUrl,
      publicOrigin: ORIGIN,
      authSecret: AUTH_SECRET,
      oauthIntrospectionClientId: 'introspector',
      oauthIntrospectionClientSecret: 'introspector-secret-at-least-16',
      ownerSubject: ownerId,
      ownerClientIds: ['owner-client'],
      oidcAllowedOrigins,
      allowInsecureLoopbackForTests: true,
    });
    runtimes.push(started);
    return started;
  }
  // A private destination stays refused even when the operator lists it.
  const runtime = startRuntime([idp.issuer, 'https://10.0.0.1']);
  t.after(async () => {
    for (const started of runtimes) await started.pool.end();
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
  async function ownerBrowser(serving = runtime) {
    const session = await context.internalAdapter.createSession(ownerId);
    const signature = createHmac('sha256', AUTH_SECRET).update(session.token).digest('base64');
    const jar = new Map([['codexia.session_token', encodeURIComponent(`${session.token}.${signature}`)]]);
    const send = async (url: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set('cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
      if (!headers.has('origin')) headers.set('origin', ORIGIN);
      const response = await serving.handler(new Request(url, { ...init, headers, redirect: 'manual' }));
      for (const line of response.headers.getSetCookie()) {
        const [pair = ''] = line.split(';', 1);
        const index = pair.indexOf('=');
        jar.set(pair.slice(0, index), pair.slice(index + 1));
      }
      return response;
    };
    return { send, jar, token: session.token };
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
  assert.equal((await command('stage', { ...registration, issuer: 'https://10.0.0.1' })).status, 400);
  idp.tokenEndpoint = 'https://unapproved.example.test/token';
  assert.equal((await command('stage', registration)).status, 400);
  idp.tokenEndpoint = undefined;
  idp.redirectDiscovery = true;
  assert.equal((await command('stage', registration)).status, 400);
  idp.redirectDiscovery = false;
  assert.equal((await status()).status, 'unconfigured');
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

  const link = async () => ((await (await command('link')).json()) as { url: string }).url;
  const database = runtime.pool;
  // An expired transaction is not consumed.
  const expired = await link();
  await database.query(`UPDATE codexia_auth.owner_oidc_state SET link_expires_at = now() - interval '1 minute'`);
  await callback(expired);
  assert.equal((await status()).status, 'staged');

  // A failure between consumption and the account write rolls both back.
  await database.query(`CREATE FUNCTION codexia_auth.fail_account() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'injected account failure'; END $$`);
  const inject = () =>
    database.query(`CREATE TRIGGER fail_account BEFORE INSERT ON codexia_auth.account
      FOR EACH ROW EXECUTE FUNCTION codexia_auth.fail_account()`);
  const recover = () => database.query('DROP TRIGGER fail_account ON codexia_auth.account');
  await inject();
  const interrupted = await link();
  const before = await status();
  await callback(interrupted);
  assert.deepEqual([(await status()).status, (await status()).revision], ['staged', before.revision]);
  assert.equal(await context.adapter.count({ model: 'account' }), 0);
  await recover();

  // The same callback delivered twice at once consumes the transaction once.
  const provider = await fetch(await link(), { redirect: 'manual' });
  const delivered = provider.headers.get('location') ?? '';
  const cookies = new Map(browser.jar);
  const deliveries = await Promise.all(
    [0, 1].map(async () => {
      browser.jar.clear();
      for (const [name, value] of cookies) browser.jar.set(name, value);
      return browser.send(delivered);
    }),
  );
  assert.equal(deliveries.filter(response => !/error/u.test(response.headers.get('location') ?? 'error')).length, 1);
  browser.jar.clear();
  for (const [name, value] of cookies) browser.jar.set(name, value);
  assert.equal((await status()).status, 'verified');
  assert.equal(await context.adapter.count({ model: 'account' }), 1);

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

  // Refused management calls and direct SSO plugin routes leave the provider and accounts untouched.
  const protectedState = async () => [
    await status(),
    await context.adapter.count({ model: 'ssoProvider' }),
    await context.adapter.count({ model: 'account' }),
  ];
  const untouched = await protectedState();
  const refuses = async (response: Promise<Response>, expected: number, code: string) => {
    const result = await response;
    assert.deepEqual([result.status, ((await result.json()) as { code: string }).code], [expected, code]);
  };
  await context.adapter.create({
    model: 'user',
    forceAllowId: true,
    data: { id: 'not-the-owner', name: 'Other', email: 'other@example.test', createdAt: new Date(), updatedAt: new Date() },
  });
  const foreign = await ownerBrowser();
  // The runtime never issues a non-owner session, so reassign a stored one to reach the management guard.
  await context.adapter.update({
    model: 'session',
    where: [{ field: 'token', value: foreign.token }],
    update: { userId: 'not-the-owner' },
  });
  const lapsed = await ownerBrowser();
  await context.internalAdapter.updateSession(lapsed.token, { expiresAt: new Date(Date.now() - 60_000) });
  const aged = await ownerBrowser();
  await context.internalAdapter.updateSession(aged.token, { createdAt: new Date(Date.now() - 6 * 60_000) });
  const change = JSON.stringify({ operationId: randomUUID(), revision: (await status()).revision });
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: change };
  // The provider origin is trusted for server requests, so only the owner guard stands between it and management.
  const crossOrigin = { ...post, headers: { ...post.headers, origin: idp.issuer } };
  await refuses(browser.send(`${MANAGEMENT}/disable`, crossOrigin), 403, 'OWNER_SECURITY_ORIGIN_DENIED');
  await refuses(browser.send(MANAGEMENT, { headers: { origin: idp.issuer } }), 403, 'OWNER_SECURITY_ORIGIN_DENIED');
  await refuses(foreign.send(`${MANAGEMENT}/disable`, post), 403, 'OWNER_SECURITY_OWNER_REQUIRED');
  await refuses(foreign.send(MANAGEMENT), 403, 'OWNER_SECURITY_OWNER_REQUIRED');
  await refuses(lapsed.send(`${MANAGEMENT}/disable`, post), 401, 'OWNER_SECURITY_SESSION_REQUIRED');
  await refuses(aged.send(`${MANAGEMENT}/disable`, post), 403, 'OWNER_SECURITY_REAUTH_REQUIRED');
  for (const route of ['register', 'update-provider', 'delete-provider']) {
    await refuses(browser.send(`${ORIGIN}/api/auth/sso/${route}`, post), 404, 'OWNER_OIDC_UNAVAILABLE');
  }
  assert.deepEqual(await protectedState(), untouched);

  const identity = async (from = browser) =>
    ((await (await from.send(`${ORIGIN}/api/auth/codexia/owner-security/identity`)).json()) as { provider: { managed: string } }).provider
      .managed;
  const available = async (from = browser) =>
    ((await (await from.send(`${ORIGIN}/api/auth/codexia/auth-methods`)).json()) as { managedOidc: boolean }).managedOidc;
  const signsIn = async () => {
    const started = await publicSignIn();
    assert.equal(started.status, 200, await started.clone().text());
    const finished = await callback(((await started.json()) as { url: string }).url);
    assert.equal(finished.headers.get('location'), `${ORIGIN}/console`);
  };
  assert.deepEqual([await identity(), await available()], ['active', true]);

  // Withdrawing the operator's approval stops the saved provider, including a sign-in already in flight.
  const inFlight = ((await (await publicSignIn()).json()) as { url: string }).url;
  const revoked = await ownerBrowser(startRuntime(['https://other.example.test']));
  for (const [name, value] of browser.jar) if (name !== 'codexia.session_token') revoked.jar.set(name, value);
  assert.equal((await callback(inFlight, revoked)).status, 403);
  assert.deepEqual([await identity(revoked), await available(revoked)], ['unavailable', false]);
  const refused = await revoked.send(`${ORIGIN}/api/auth/sign-in/sso`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'codexia-owner-oidc', callbackURL: `${ORIGIN}/console` }),
  });
  assert.equal(refused.status, 404);

  // A restarted process keeps the selection and its binding.
  const restarted = await ownerBrowser(startRuntime([idp.issuer]));
  assert.deepEqual([await identity(restarted), await available(restarted)], ['active', true]);

  // Rotation keeps the previous provider usable until the new record is verified and activated.
  const rotation = { ...registration, clientSecret: 'rotated-client-secret-value' };
  assert.equal((await command('stage', rotation)).status, 200);
  await signsIn();
  await inject();
  await callback(await link());
  await recover();
  assert.equal((await status()).status, 'staged');
  await signsIn();
  await callback(await link());
  // Approval withdrawn after verification: activation is refused and the previous record survives.
  const withdrawn = await ownerBrowser(startRuntime(['https://other.example.test']));
  const late = await withdrawn.send(`${MANAGEMENT}/activate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: randomUUID(), revision: (await status()).revision }),
  });
  assert.equal(late.status, 403);
  assert.equal(await context.adapter.count({ model: 'ssoProvider' }), 2);
  await signsIn();
  assert.equal((await command('activate')).status, 200);
  assert.equal(await context.adapter.count({ model: 'account' }), 1);
  assert.equal(await context.adapter.count({ model: 'ssoProvider' }), 1);
  await signsIn();

  assert.equal((await command('disable', {}, operationId)).status, 409, 'an operation identity is never reused');
  assert.equal((await command('disable')).status, 200);
  assert.equal((await publicSignIn()).status, 404);
  assert.deepEqual([await identity(), await available()], ['disabled', false]);
  // Re-enabling must prove the identity already bound to this record.
  idp.subject = 'someone-else';
  await callback(await link());
  assert.equal((await status()).status, 'disabled');
  assert.equal((await command('activate')).status, 409);
  idp.subject = 'upstream-owner';
  await callback(await link());
  assert.equal((await command('activate')).status, 200);
  assert.equal(await context.adapter.count({ model: 'account' }), 1);
  await signsIn();
  assert.equal((await command('disable')).status, 200);
  assert.equal((await command('remove', { target: 'active' })).status, 409, 'a Passkey must remain');
  await context.adapter.create({
    model: 'passkey',
    data: { userId: ownerId, publicKey: 'pk', credentialID: 'cred', counter: 0, deviceType: 'singleDevice', backedUp: false },
  });
  assert.equal((await command('remove', { target: 'active' })).status, 200);
  assert.equal((await status()).status, 'unconfigured');
  assert.equal(await context.adapter.count({ model: 'account' }), 0);
});
