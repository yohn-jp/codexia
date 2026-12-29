import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer, type Server } from 'node:http';
import { isIP } from 'node:net';
import { test } from 'node:test';
import { makeSignature } from 'better-auth/crypto';
import { Pool } from 'pg';
import { verifyAuthSchema } from './auth-schema.js';
import { createBetterAuthRuntime } from './better-auth.js';
import { createBetterAuthBootstrap } from './bootstrap-auth.js';

const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
const disposableDatabaseOptIn = process.env.CODEXIA_AUTH_TEST_DISPOSABLE === '1';

function assertDisposableDatabaseUrl(value: string, explicitOptIn: boolean): URL {
  if (!explicitOptIn) throw new Error('Set CODEXIA_AUTH_TEST_DISPOSABLE=1 only for a disposable database');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('CODEXIA_AUTH_TEST_DATABASE_URL must be a valid PostgreSQL URL');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  const isLoopbackIpv4 = isIP(host) === 4 && Number(host.split('.', 1)[0]) === 127;
  const loopback = host === 'localhost' || isLoopbackIpv4 || (isIP(host) === 6 && host === '::1');
  if (!(parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') || !loopback || parsed.pathname !== '/codexia_auth_test') {
    throw new Error('Auth persistence acceptance tests require loopback PostgreSQL and database codexia_auth_test');
  }
  return parsed;
}

async function createAuthSchema(pool: Pool): Promise<void> {
  await pool.query('CREATE SCHEMA codexia_auth');
}

interface CookieJar {
  readonly values: Map<string, string>;
  remember(response: Response): void;
  header(): string;
}

function cookieJar(): CookieJar {
  const values = new Map<string, string>();
  return {
    values,
    remember(response) {
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';', 1)[0] ?? '';
        const separator = pair.indexOf('=');
        if (separator > 0) values.set(pair.slice(0, separator), pair.slice(separator + 1));
      }
    },
    header() {
      return [...values].map(([name, value]) => `${name}=${value}`).join('; ');
    },
  };
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
}

function requestHandler(runtime: ReturnType<typeof createBetterAuthRuntime>, url: string, init?: RequestInit): Promise<Response> {
  return runtime.handler(new Request(url, init));
}

test('auth persistence fixture rejects non-disposable database targets without contacting them', () => {
  assert.throws(
    () => assertDisposableDatabaseUrl('postgres://codexia:secret@127.0.0.1/codexia_auth_test', false),
    /CODEXIA_AUTH_TEST_DISPOSABLE/u,
  );
  assert.throws(
    () => assertDisposableDatabaseUrl('postgres://codexia:secret@db.example.test/codexia_auth_test', true),
    /loopback PostgreSQL/u,
  );
  assert.throws(() => assertDisposableDatabaseUrl('postgres://codexia:secret@127.0.0.1/codexia', true), /loopback PostgreSQL/u);
  assert.throws(
    () => assertDisposableDatabaseUrl('postgres://codexia:secret@127.database-attacker.test/codexia_auth_test', true),
    /loopback PostgreSQL/u,
  );
  assert.throws(() => assertDisposableDatabaseUrl('http://127.0.0.1/codexia_auth_test', true), /loopback PostgreSQL/u);
});

test('auth persistence fixture preserves an existing codexia_auth schema', {
  skip:
    process.env.CI !== 'true' && (!databaseUrl || !disposableDatabaseOptIn)
      ? 'Set explicit disposable PostgreSQL test configuration'
      : false,
  timeout: 30_000,
}, async () => {
  assert.ok(databaseUrl);
  assertDisposableDatabaseUrl(databaseUrl, disposableDatabaseOptIn);
  const pool = new Pool({ connectionString: databaseUrl });
  let schemaCreated = false;
  try {
    await createAuthSchema(pool);
    schemaCreated = true;
    await pool.query('CREATE TABLE codexia_auth.fixture_sentinel (value text PRIMARY KEY)');
    await pool.query("INSERT INTO codexia_auth.fixture_sentinel(value) VALUES ('preserve-me')");
    await assert.rejects(createAuthSchema(pool), /already exists/u);
    const sentinel = await pool.query('SELECT value FROM codexia_auth.fixture_sentinel');
    assert.deepEqual(
      sentinel.rows,
      [{ value: 'preserve-me' }],
      'an existing auth schema and its data must remain intact after setup refusal',
    );
  } finally {
    if (schemaCreated) await pool.query('DROP SCHEMA codexia_auth CASCADE');
    await pool.end();
  }
});

test('Better Auth PostgreSQL restart preserves opaque grants, session and refresh continuity', {
  skip:
    process.env.CI !== 'true' && (!databaseUrl || !disposableDatabaseOptIn)
      ? 'Set CODEXIA_AUTH_TEST_DISPOSABLE=1 and CODEXIA_AUTH_TEST_DATABASE_URL for a disposable PostgreSQL database'
      : false,
  timeout: 120_000,
}, async () => {
  assert.ok(databaseUrl);
  assertDisposableDatabaseUrl(databaseUrl, disposableDatabaseOptIn);

  process.env.NODE_ENV = 'test';
  const schemaPool = new Pool({ connectionString: databaseUrl });
  let schemaCreated = false;

  let firstRuntime: ReturnType<typeof createBetterAuthRuntime> | undefined;
  let secondRuntime: ReturnType<typeof createBetterAuthRuntime> | undefined;
  let authPort = 0;
  try {
    await createAuthSchema(schemaPool);
    schemaCreated = true;
    const portProbe = createHttpServer();
    authPort = await listen(portProbe);
    await new Promise<void>((resolve, reject) => portProbe.close(error => (error ? reject(error) : resolve())));
    const publicOrigin = `http://127.0.0.1:${authPort}`;
    const apiAudience = `${publicOrigin}/api`;
    const config = {
      databaseUrl,
      publicOrigin,
      authSecret: 'codexia-auth-persistence-fixture-secret-32-bytes-minimum',
      oauthIntrospectionClientId: 'codexia-persistence-introspection-client',
      oauthIntrospectionClientSecret: 'codexia-auth-persistence-introspection-secret',
      ownerSubject: 'fixture-enrolled-owner-id',
      apiAudience,
      ownerClientIds: ['codexia-persistence-fixture-owner-client'],
      allowInsecureLoopbackForTests: true,
    } as const;

    firstRuntime = createBetterAuthRuntime(config);
    const firstContext = await firstRuntime.auth.$context;
    await assert.rejects(verifyAuthSchema(firstRuntime.pool), /requires explicit maintenance/u);
    await firstContext.runMigrations();
    await verifyAuthSchema(firstRuntime.pool);
    await assert.rejects(verifyAuthSchema(firstRuntime.pool, true), /requires explicit maintenance/u);

    await firstRuntime.pool.query('ALTER TABLE codexia_auth.passkey ALTER COLUMN counter TYPE text');
    await assert.rejects(verifyAuthSchema(firstRuntime.pool), /requires explicit maintenance/u);
    await firstRuntime.pool.query('ALTER TABLE codexia_auth.passkey ALTER COLUMN counter TYPE integer USING counter::integer');
    await firstRuntime.pool.query('ALTER TABLE codexia_auth.passkey ADD COLUMN removed_field text');
    await assert.rejects(verifyAuthSchema(firstRuntime.pool), /requires explicit maintenance/u);
    await firstRuntime.pool.query('ALTER TABLE codexia_auth.passkey DROP COLUMN removed_field');
    await firstRuntime.pool.query('ALTER TABLE codexia_auth.passkey ADD CONSTRAINT counter_nonnegative CHECK (counter >= 0)');
    await assert.rejects(verifyAuthSchema(firstRuntime.pool), /requires explicit maintenance/u);
    await firstRuntime.pool.query('ALTER TABLE codexia_auth.passkey DROP CONSTRAINT counter_nonnegative');
    await verifyAuthSchema(firstRuntime.pool);

    // The serving runtime never signs up an IdP user: the already enrolled owner is linked beforehand.
    const enrolledOwner = await firstContext.internalAdapter.createUser(
      { id: 'fixture-enrolled-owner-id', email: 'fixture-owner@example.test', emailVerified: true, name: 'Fixture Owner' },
      { method: 'fixture' },
    );
    const authBase = `${publicOrigin}/api/auth`;
    // The composition root registers the public auth-methods plugin on the real handler.
    const authMethods = await requestHandler(firstRuntime, `${authBase}/codexia/auth-methods`);
    assert.equal(authMethods.status, 200);
    assert.deepEqual(await authMethods.json(), { passkey: true, oidc: false });
    // A fixture-issued owner session stands in for the Passkey ceremony, which has its own acceptance coverage.
    const ownerSession = await firstContext.internalAdapter.createSession(enrolledOwner.id);
    assert.ok(ownerSession, 'the enrolled owner must obtain a session');
    const cookies = cookieJar();
    cookies.values.set(
      firstContext.authCookies.sessionToken.name,
      encodeURIComponent(`${ownerSession.token}.${await makeSignature(ownerSession.token, firstContext.secret)}`),
    );

    const registered = await firstRuntime.auth.api.adminCreateOAuthClient({
      headers: new Headers({ cookie: cookies.header() }),
      body: {
        redirect_uris: [`${publicOrigin}/client/callback`],
        client_name: 'Codexia persistence fixture client',
        resources: [apiAudience],
        scope: 'codexia:api offline_access',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        application_type: 'native',
        require_pkce: true,
        skip_consent: false,
      },
    });
    const introspection = await firstRuntime.auth.api.adminCreateOAuthClient({
      headers: new Headers({ cookie: cookies.header() }),
      body: {
        client_name: 'Codexia persistence fixture introspector',
        resources: [apiAudience],
        scope: 'codexia:api',
        token_endpoint_auth_method: 'client_secret_post',
        redirect_uris: ['https://introspection.example.test/callback'],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        application_type: 'web',
        require_pkce: true,
        skip_consent: true,
      },
    });

    const verifier = 'codexia-persistence-fixture-verifier-with-sufficient-entropy-0123456789';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorizeUrl = new URL(`${authBase}/oauth2/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: registered.client_id,
      redirect_uri: `${publicOrigin}/client/callback`,
      scope: 'codexia:api offline_access',
      state: 'codexia-persistence-fixture-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: apiAudience,
    }).toString();
    const downstreamAuthorize = await requestHandler(firstRuntime, authorizeUrl.toString(), {
      redirect: 'manual',
      headers: { cookie: cookies.header() },
    });
    const consentLocation = downstreamAuthorize.headers.get('location');
    assert.equal(
      downstreamAuthorize.status,
      302,
      `OAuth authorization must redirect to the configured consent page (${await downstreamAuthorize.text()})`,
    );
    assert.ok(consentLocation, 'OAuth authorization must preserve its signed query on the consent redirect');
    const consentUrl = new URL(consentLocation, publicOrigin);
    const consent = await firstRuntime.auth.api.oauth2Consent({
      headers: new Headers({ cookie: cookies.header() }),
      body: { accept: true, oauth_query: consentUrl.searchParams.toString() },
    });
    const authorizationCode = new URL(consent.url, publicOrigin).searchParams.get('code');
    assert.ok(authorizationCode, 'consent must issue an authorization code');

    const requestToken = (runtime: ReturnType<typeof createBetterAuthRuntime>, fields: Record<string, string>) =>
      requestHandler(runtime, `${runtime.issuer}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields),
      });
    const initialResponse = await requestToken(firstRuntime, {
      grant_type: 'authorization_code',
      client_id: registered.client_id,
      code: authorizationCode,
      redirect_uri: `${publicOrigin}/client/callback`,
      code_verifier: verifier,
      resource: apiAudience,
    });
    const initial = (await initialResponse.json()) as Record<string, unknown>;
    assert.equal(initialResponse.status, 200, `OAuth token exchange failed (${JSON.stringify(initial)})`);
    const originalAccessToken = String(initial.access_token);
    const originalRefreshToken = String(initial.refresh_token);
    assert.ok(originalAccessToken && originalRefreshToken, 'OAuth token exchange must return access and refresh tokens');

    const firstSession = await requestHandler(firstRuntime, `${authBase}/get-session`, { headers: { cookie: cookies.header() } });
    assert.equal(firstSession.status, 200, 'the owner Cookie must resolve to the persisted Better Auth session');
    const firstSessionBody = (await firstSession.json()) as { user?: { id?: string; email?: string }; session?: { id?: string } };
    assert.equal(firstSessionBody.user?.email, 'fixture-owner@example.test');
    assert.ok(firstSessionBody.session?.id, 'the owner session must be persisted');

    // An existing non-owner user gets no session: the serving runtime refuses it before a row is written.
    const foreignId = 'fixture-preexisting-non-owner';
    await firstContext.internalAdapter.createUser(
      { id: foreignId, email: 'fixture-foreign@example.test', emailVerified: true, name: 'Fixture Non-Owner' },
      { method: 'fixture' },
    );
    assert.equal(await firstContext.internalAdapter.createSession(foreignId), null, 'a non-owner must not obtain a session');
    const savedForeign = await firstRuntime.pool.query<{ count: string }>(
      'SELECT count(*) AS count FROM codexia_auth."session" WHERE "userId" = $1',
      [foreignId],
    );
    assert.equal(Number(savedForeign.rows[0]?.count), 0, 'non-owner session creation must fail before persistence');
    assert.ok(firstSessionBody.user?.id);
    assert.equal(firstSessionBody.user.id, enrolledOwner.id);

    const ownerRuntime = createBetterAuthRuntime({ ...config, ownerSubject: firstSessionBody.user.id });
    try {
      assert.deepEqual(await ownerRuntime.checkOwnerSession(new Headers({ Origin: publicOrigin, Cookie: cookies.header() })), {
        status: 200,
        ownerId: firstSessionBody.user.id,
      });
      assert.deepEqual(await ownerRuntime.checkOwnerSession(new Headers({ Origin: publicOrigin })), { status: 401 });
      assert.deepEqual(
        await ownerRuntime.checkOwnerSession(new Headers({ Origin: 'https://attacker.example', Cookie: cookies.header() })),
        { status: 403 },
      );
      assert.deepEqual(
        await ownerRuntime.checkOwnerSession(
          new Headers({ Origin: publicOrigin, Cookie: cookies.header(), Authorization: 'Bearer unrelated' }),
        ),
        { status: 403 },
      );
    } finally {
      await ownerRuntime.pool.end();
    }
    const nonOwnerRuntime = createBetterAuthRuntime({ ...config, ownerSubject: 'different-owner-subject' });
    try {
      assert.deepEqual(await nonOwnerRuntime.checkOwnerSession(new Headers({ Origin: publicOrigin, Cookie: cookies.header() })), {
        status: 403,
      });
    } finally {
      await nonOwnerRuntime.pool.end();
    }

    // The first-owner enrollment listener registers no client for an anonymous caller.
    const enrollment = createBetterAuthBootstrap(
      {
        ...config,
        passkeyRpId: '127.0.0.1',
        passkeyBootstrap: { ownerId: enrolledOwner.id, ownerEmail: 'fixture-owner@example.test', ownerName: 'Fixture Owner' },
        apiAudience: 'http://127.0.0.1:1/api',
      },
      {},
    );
    const listener = createHttpServer(enrollment.listener);
    try {
      listener.listen(authPort, '127.0.0.1');
      await once(listener, 'listening');
      const anonymous = await fetch(`${publicOrigin}/register`, {
        method: 'POST',
        headers: { origin: publicOrigin, connection: 'close' },
      });
      assert.equal(anonymous.status, 401);
    } finally {
      await close(listener);
      await enrollment.close();
    }

    await firstRuntime.pool.end();
    firstRuntime = undefined;

    assert.ok(introspection.client_secret);
    secondRuntime = createBetterAuthRuntime({
      ...config,
      oauthIntrospectionClientId: introspection.client_id,
      oauthIntrospectionClientSecret: introspection.client_secret,
    });

    assert.equal(originalAccessToken.split('.').length, 1, 'OAuth access tokens must be opaque, not JWTs');

    const restoredSession = await requestHandler(secondRuntime, `${secondRuntime.issuer}/get-session`, {
      headers: { cookie: cookies.header() },
    });
    assert.equal(restoredSession.status, 200);
    const restoredSessionBody = (await restoredSession.json()) as { user?: { id?: string; email?: string }; session?: { id?: string } };
    assert.equal(restoredSessionBody.user?.email, 'fixture-owner@example.test', 'session must remain valid across runtime restart');
    assert.equal(restoredSessionBody.session?.id, firstSessionBody.session.id, 'restarted runtime must restore the same persisted session');

    const refreshedResponse = await requestToken(secondRuntime, {
      grant_type: 'refresh_token',
      client_id: registered.client_id,
      refresh_token: originalRefreshToken,
      resource: apiAudience,
    });
    const refreshed = (await refreshedResponse.json()) as Record<string, unknown>;
    assert.equal(refreshedResponse.status, 200, `refresh token must remain exchangeable after restart (${JSON.stringify(refreshed)})`);
    assert.notEqual(refreshed.refresh_token, originalRefreshToken, 'refresh exchange must rotate the persisted refresh token');
    assert.equal(refreshed.token_type, 'Bearer');

    const introspectionResponse = await requestHandler(secondRuntime, `${secondRuntime.issuer}/oauth2/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: introspection.client_id,
        client_secret: introspection.client_secret ?? '',
        token: String(refreshed.access_token),
      }),
    });
    const introspectionBody = (await introspectionResponse.json()) as { active?: boolean };
    assert.equal(introspectionResponse.status, 200);
    assert.equal(introspectionBody.active, true, 'restarted runtime must recognize the access token issued after persisted refresh');
    const restoredIntrospection = (await secondRuntime.introspectAccessToken(originalAccessToken)) as {
      active?: boolean;
      sub?: string;
      scope?: string;
    };
    assert.equal(restoredIntrospection.active, true, 'persisted opaque access token must remain introspectable after restart');
    assert.equal(restoredIntrospection.sub, firstSessionBody.user?.id, 'introspection must resolve the owner user');

    // Rejection evidence on the same database: the stored Client Secret never authenticates with a wrong root, wrong secret or altered ciphertext.
    const admitted = async (runtime: ReturnType<typeof createBetterAuthRuntime>) => {
      try {
        return ((await runtime.introspectAccessToken(originalAccessToken)) as { active?: boolean }).active === true;
      } catch {
        return false;
      }
    };
    const wrongSecretResponse = await requestHandler(secondRuntime, `${secondRuntime.issuer}/oauth2/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: introspection.client_id,
        client_secret: `${introspection.client_secret}x`,
        token: originalAccessToken,
      }),
    });
    const wrongSecretBody = (await wrongSecretResponse.json()) as { active?: boolean; error?: string };
    assert.ok(
      wrongSecretResponse.status >= 400 && wrongSecretResponse.status < 500,
      `a wrong Client Secret must be rejected (${wrongSecretResponse.status})`,
    );
    assert.notEqual(wrongSecretBody.active, true);
    assert.ok(wrongSecretBody.error, 'the rejection must carry an OAuth error');
    const wrongRootRuntime = createBetterAuthRuntime({
      ...config,
      authSecret: 'codexia-auth-persistence-WRONG-root-secret-32-bytes-minimum',
      oauthIntrospectionClientId: introspection.client_id,
      oauthIntrospectionClientSecret: introspection.client_secret,
    });
    try {
      assert.equal(await admitted(wrongRootRuntime), false, 'a different protected root must not decrypt the stored Client Secret');
    } finally {
      await wrongRootRuntime.pool.end();
    }
    const stored = await secondRuntime.pool.query<{ clientSecret: string }>(
      'SELECT "clientSecret" FROM codexia_auth."oauthClient" WHERE "clientId" = $1',
      [introspection.client_id],
    );
    const ciphertext = stored.rows[0]?.clientSecret;
    assert.ok(ciphertext && ciphertext !== introspection.client_secret, 'the Client Secret must not be stored in plaintext');
    const tampered = `${ciphertext.slice(0, -2)}${ciphertext.endsWith('00') ? '11' : '00'}`;
    await secondRuntime.pool.query('UPDATE codexia_auth."oauthClient" SET "clientSecret" = $2 WHERE "clientId" = $1', [
      introspection.client_id,
      tampered,
    ]);
    try {
      assert.equal(await admitted(secondRuntime), false, 'an altered ciphertext must fail closed');
    } finally {
      await secondRuntime.pool.query('UPDATE codexia_auth."oauthClient" SET "clientSecret" = $2 WHERE "clientId" = $1', [
        introspection.client_id,
        ciphertext,
      ]);
    }
    assert.equal(await admitted(secondRuntime), true, 'the original ciphertext and root admit again after restoration');

    // Concurrent rotation: two simultaneous exchanges of one refresh token never both succeed.
    const racedToken = String(refreshed.refresh_token);
    const restarted = secondRuntime;
    const raced = await Promise.all(
      [0, 1].map(() =>
        requestToken(restarted, {
          grant_type: 'refresh_token',
          client_id: registered.client_id,
          refresh_token: racedToken,
          resource: apiAudience,
        }),
      ),
    );
    assert.ok(raced.filter(response => response.status === 200).length <= 1, 'one refresh token must not mint two rotated successors');
    const live = await secondRuntime.pool.query<{ live: number }>(
      'SELECT count(*)::int AS live FROM codexia_auth."oauthRefreshToken" WHERE "clientId" = $1 AND revoked IS NULL',
      [registered.client_id],
    );
    assert.ok((live.rows[0]?.live ?? 0) <= 1, 'at most one unrevoked refresh token may remain after the race');
  } finally {
    if (firstRuntime) await firstRuntime.pool.end();
    if (secondRuntime) await secondRuntime.pool.end();
    if (schemaCreated) await schemaPool.query('DROP SCHEMA codexia_auth CASCADE');
    await schemaPool.end();
  }
});

/** A `none`-attestation registration response, as a user-verifying authenticator would return it. */
function registrationResponse(challenge: string, origin: string, rpId: string) {
  const { x, y } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  assert.ok(x && y);
  const credentialId = randomBytes(32);
  const text = (value: string) => Buffer.concat([Buffer.from([0x60 + value.length]), Buffer.from(value)]);
  const authData = Buffer.concat([
    createHash('sha256').update(rpId).digest(),
    Buffer.from([0x45]), // user present, user verified, attested credential data
    Buffer.alloc(4 + 16), // counter and AAGUID
    Buffer.from([0, credentialId.length]),
    credentialId,
    // COSE ES256 public key
    Buffer.from('a5010203262001215820', 'hex'),
    Buffer.from(x, 'base64url'),
    Buffer.from('225820', 'hex'),
    Buffer.from(y, 'base64url'),
  ]);
  const attestationObject = Buffer.concat([
    Buffer.from([0xa3]),
    text('fmt'),
    text('none'),
    text('attStmt'),
    Buffer.from([0xa0]),
    text('authData'),
    Buffer.from([0x58, authData.length]),
    authData,
  ]);
  const id = credentialId.toString('base64url');
  return {
    id,
    rawId: id,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin })).toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
      transports: [],
    },
  };
}

test('owner recovery replaces every previous Passkey and credential only when the new one is registered', {
  skip:
    process.env.CI !== 'true' && (!databaseUrl || !disposableDatabaseOptIn)
      ? 'Set explicit disposable PostgreSQL test configuration'
      : false,
  timeout: 60_000,
}, async () => {
  assert.ok(databaseUrl);
  assertDisposableDatabaseUrl(databaseUrl, disposableDatabaseOptIn);
  const origin = 'http://localhost:3000';
  const ownerId = 'fixture-recovered-owner';
  const config = {
    databaseUrl,
    publicOrigin: origin,
    passkeyRpId: 'localhost',
    authSecret: 'codexia-auth-recovery-fixture-secret-32-bytes-minimum',
    oauthIntrospectionClientId: 'codexia-recovery-introspection-client',
    oauthIntrospectionClientSecret: 'codexia-auth-recovery-introspection-secret',
    ownerSubject: ownerId,
    apiAudience: `${origin}/api`,
    ownerClientIds: ['codexia-recovery-owner-client'],
    allowInsecureLoopbackForTests: true,
  } as const;
  const schemaPool = new Pool({ connectionString: databaseUrl });
  let schemaCreated = false;
  let normal: ReturnType<typeof createBetterAuthRuntime> | undefined;
  let recovery: ReturnType<typeof createBetterAuthRuntime> | undefined;
  try {
    await createAuthSchema(schemaPool);
    schemaCreated = true;
    normal = createBetterAuthRuntime(config);
    const context = await normal.auth.$context;
    await context.runMigrations();
    await context.internalAdapter.createUser(
      { id: ownerId, email: 'recovered-owner@example.test', emailVerified: false, name: 'Recovered Owner' },
      { method: 'fixture' },
    );
    const addPasskey = (credentialID: string) =>
      context.adapter.create({
        model: 'passkey',
        data: {
          userId: ownerId,
          credentialID,
          publicKey: 'Zml4dHVyZQ==',
          counter: 0,
          deviceType: 'singleDevice',
          backedUp: false,
          createdAt: new Date(),
        },
      });
    await addPasskey('bG9zdC1rZXk');
    await addPasskey('c3BhcmUta2V5');
    const { token } = await normal.createPasskeyOwnerRecoveryGrant();

    // A previous Passkey can still sign in between the grant and the replacement.
    await context.internalAdapter.createSession(ownerId);
    await context.adapter.create({
      model: 'oauthClient',
      data: { clientId: config.ownerClientIds[0], redirectUris: [`${origin}/callback`] },
    });
    await context.adapter.create({
      model: 'oauthRefreshToken',
      data: {
        token: 'fixture-refresh-digest',
        clientId: config.ownerClientIds[0],
        userId: ownerId,
        scopes: ['offline_access'],
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const state = async () =>
      (
        await schemaPool.query(`SELECT
          (SELECT count(*)::int FROM codexia_auth.passkey) AS passkeys,
          (SELECT count(*)::int FROM codexia_auth."session") AS sessions,
          (SELECT count(*)::int FROM codexia_auth."oauthRefreshToken") AS grants`)
      ).rows[0];

    recovery = createBetterAuthRuntime(config, { nextClientId: () => 'unused', passkeyRecoveryOwnerId: ownerId });
    const register = async (runtime: ReturnType<typeof createBetterAuthRuntime>) => {
      const headers = { origin, 'x-codexia-owner-recovery': token };
      const options = await requestHandler(
        runtime,
        `${runtime.issuer}/passkey/generate-register-options?context=codexia-owner-recovery-v1`,
        { headers },
      );
      assert.equal(options.status, 200, await options.clone().text());
      const cookies = cookieJar();
      cookies.remember(options);
      const { challenge } = (await options.json()) as { challenge: string };
      return requestHandler(runtime, `${runtime.issuer}/passkey/verify-registration`, {
        method: 'POST',
        headers: { ...headers, cookie: cookies.header(), 'content-type': 'application/json' },
        body: JSON.stringify({ response: registrationResponse(challenge, origin, 'localhost'), createSession: true }),
      });
    };

    // Fail after the previous Passkeys were deleted: the whole transaction must roll back.
    await schemaPool.query(
      `CREATE FUNCTION codexia_auth.refuse_session() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$`,
    );
    await schemaPool.query(
      'CREATE TRIGGER refuse_session BEFORE INSERT ON codexia_auth."session" FOR EACH ROW EXECUTE FUNCTION codexia_auth.refuse_session()',
    );
    const completions = async () =>
      (
        await schemaPool.query(
          'SELECT count(*)::int AS count FROM codexia_auth.passkey_recovery_audit WHERE grant_expires_at = recorded_at',
        )
      ).rows[0].count;
    assert.equal((await register(recovery)).ok, false);
    assert.deepEqual(await state(), { passkeys: 2, sessions: 1, grants: 1 });
    assert.equal(await completions(), 0);
    await schemaPool.query('DROP TRIGGER refuse_session ON codexia_auth."session"');

    const registered = await register(recovery);
    assert.equal(registered.status, 200, await registered.clone().text());
    const { id } = (await registered.json()) as { id: string };
    assert.deepEqual(await state(), { passkeys: 1, sessions: 1, grants: 0 });
    assert.equal(await completions(), 1);
    assert.deepEqual((await schemaPool.query('SELECT id FROM codexia_auth.passkey')).rows, [{ id }]);
  } finally {
    await normal?.pool.end();
    await recovery?.pool.end();
    if (schemaCreated) await schemaPool.query('DROP SCHEMA codexia_auth CASCADE');
    await schemaPool.end();
  }
});
