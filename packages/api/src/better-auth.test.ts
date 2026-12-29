import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeGrant, issueGrantToken, peekGrant } from './better-auth/grants.js';
import { createLockedAuthHandler, withOAuthGrantMutationLock } from './better-auth/mutation-lock.js';
import { createLegacyOidcPlugin } from './better-auth/oauth-provider.js';
import { requiresRegistrationSession, resolveAuthRuntimeMode } from './better-auth/runtime-policy.js';
import { createSessionOperations } from './better-auth/session.js';
import { type BetterAuthRuntimeConfig, createBetterAuthRuntime } from './better-auth.js';

const baseConfig: BetterAuthRuntimeConfig = {
  databaseUrl: 'postgres://codexia_auth_runtime:placeholder@127.0.0.1:5432/codexia',
  publicOrigin: 'https://codexia.example.test',
  oidcIssuer: 'https://idp.example.test',
  oidcClientId: 'codexia-web',
  oidcClientSecret: 'fixture-oidc-client-secret-with-enough-length',
  authSecret: 'fixture-auth-secret-with-at-least-thirty-two-bytes',
  oauthIntrospectionClientId: 'codexia-introspector',
  oauthIntrospectionClientSecret: 'fixture-introspection-secret-with-enough-length',
  ownerClientIds: ['codexia-web'],
};

test('Better Auth runtime rejects insecure production origins before opening PostgreSQL', () => {
  assert.throws(() => createBetterAuthRuntime({ ...baseConfig, publicOrigin: 'http://codexia.example.test' }), /absolute HTTPS URL/u);
});

test('Better Auth keeps the Passkey RP ID at the parent auth hostname for isolated setup origins', async () => {
  const runtime = createBetterAuthRuntime({
    ...baseConfig,
    publicOrigin: 'https://setup.codexia.example.test',
    passkeyRpId: 'codexia.example.test',
  });
  await runtime.pool.end();
  assert.throws(
    () =>
      createBetterAuthRuntime({
        ...baseConfig,
        publicOrigin: 'https://setup.codexia.example.test',
        passkeyRpId: 'unrelated.example.org',
      }),
    /public auth hostname or its parent domain/u,
  );
});

test('Better Auth runtime rejects non-PostgreSQL or URL-overridden auth database settings before connecting', () => {
  assert.throws(() => createBetterAuthRuntime({ ...baseConfig, databaseUrl: 'https://example.test/auth' }), /absolute PostgreSQL URL/u);
  assert.throws(
    () => createBetterAuthRuntime({ ...baseConfig, databaseUrl: `${baseConfig.databaseUrl}?options=-c%20search_path=public` }),
    /without query or fragment/u,
  );
});

test('Better Auth supports Passkey-first bootstrap without upstream OIDC', async () => {
  const runtime = createBetterAuthRuntime({
    ...baseConfig,
    oidcIssuer: undefined,
    oidcClientId: undefined,
    oidcClientSecret: undefined,
    passkeyBootstrap: {
      ownerId: 'operator-approved-owner',
      ownerEmail: 'owner@example.test',
      ownerName: 'Codexia Owner',
    },
  });
  await runtime.pool.end();
});

test('legacy OIDC refuses sign-up in every serving runtime and only the pinned bootstrap may enroll the approved subject', () => {
  const oidc = {
    issuer: 'https://idp.example.test',
    configuredIssuer: 'https://idp.example.test',
    clientId: 'codexia-web',
    clientSecret: 'x'.repeat(24),
  };
  const signUpDisabled = (subject: string | undefined) =>
    (createLegacyOidcPlugin(oidc, subject) as unknown as { options: { config: { disableSignUp?: boolean }[] } }).options.config[0]
      ?.disableSignUp;
  assert.equal(signUpDisabled(undefined), true);
  assert.equal(signUpDisabled('approved-subject'), false);
});

test('OAuth consent context is denied to a session that is not the configured owner', async () => {
  const auth = {
    api: {
      getSession: async () => ({ session: { createdAt: new Date() }, user: { id: 'not-the-owner' } }),
      getOAuthClientPublicPrelogin: async () => assert.fail('a non-owner must not reach client lookup'),
      getOAuthClient: async () => assert.fail('a non-owner must not reach client lookup'),
    },
    $context: Promise.reject(new Error('unused')),
  };
  auth.$context.catch(() => undefined);
  const operations = createSessionOperations(auth as never, {
    ownerSubject: 'the-owner',
    origin: 'https://codexia.example.test',
    authSecret: baseConfig.authSecret,
    audience: 'https://codexia.example.test/api',
    mcpResource: 'https://codexia.example.test/mcp',
  });
  await assert.rejects(
    operations.getConsentContext(new Headers({ cookie: 'x=y' }), 'client_id=c'),
    /limited to the owner and active members/u,
  );
});

test('Better Auth refuses partial upstream OIDC settings', () => {
  assert.throws(() => createBetterAuthRuntime({ ...baseConfig, oidcClientSecret: undefined }), /configured together/u);
  assert.throws(() => createBetterAuthRuntime({ ...baseConfig, oidcIssuer: undefined }), /configured together/u);
});

test('Better Auth validates Passkey owner bootstrap identity before opening PostgreSQL', () => {
  assert.throws(
    () =>
      createBetterAuthRuntime({
        ...baseConfig,
        passkeyBootstrap: { ownerId: ' ', ownerEmail: 'owner@example.test', ownerName: 'Codexia Owner' },
      }),
    /stable owner ID/u,
  );
  assert.throws(
    () =>
      createBetterAuthRuntime({
        ...baseConfig,
        passkeyBootstrap: { ownerId: 'owner', ownerEmail: 'not-an-email', ownerName: 'Codexia Owner' },
      }),
    /email/u,
  );
});

test('normal Better Auth registers the owner security endpoints only for the established owner runtime', async () => {
  const runtime = createBetterAuthRuntime({ ...baseConfig, ownerSubject: 'established-owner' });
  try {
    const context = await runtime.auth.$context;
    assert.equal(context.hasPlugin('codexia-owner-security'), true);
    assert.equal(context.hasPlugin('cimd'), true);
    assert.equal('ownerSecurityIdentity' in runtime.auth.api, true);
    assert.equal('ownerSecurityRevokeConsent' in runtime.auth.api, true);
  } finally {
    await runtime.pool.end();
  }
});

test('ordinary owner security policy stays outside operator setup and recovery runtimes', async () => {
  const config = { ...baseConfig, ownerSubject: 'established-owner' };
  const configure = () => 'unused-setup-client';
  const runtimes = [
    createBetterAuthRuntime(config, { nextClientId: configure, ownerSetup: () => undefined }),
    createBetterAuthRuntime(config, { nextClientId: configure, passkeyRecoveryOwnerId: config.ownerSubject }),
  ];
  try {
    for (const runtime of runtimes) {
      const context = await runtime.auth.$context;
      assert.equal(context.hasPlugin('codexia-owner-security'), false);
      assert.equal(context.hasPlugin('cimd'), false);
    }
  } finally {
    await Promise.all(runtimes.map(runtime => runtime.pool.end()));
  }
});

test('Better Auth runtime classifies every approved mode explicitly and refuses ambiguous combinations', () => {
  const owner = { ...baseConfig, ownerSubject: 'established-owner' };
  const passkeyBootstrap = { ownerId: 'first-owner', ownerEmail: 'owner@example.test', ownerName: 'Owner' };
  const nextClientId = () => 'client';
  const cases: ReadonlyArray<
    [
      string,
      ReturnType<typeof resolveAuthRuntimeMode>['kind'],
      boolean,
      BetterAuthRuntimeConfig,
      Parameters<typeof resolveAuthRuntimeMode>[1],
    ]
  > = [
    ['normal owner', 'normal-owner', true, owner, undefined],
    ['read-only verification', 'limited-owner', true, { ...owner, readOnlyDatabase: true }, undefined],
    ['offline migration without an owner', 'limited-owner', true, baseConfig, undefined],
    ['setup-only', 'setup-only', false, baseConfig, { nextClientId, ownerSetup: () => undefined }],
    ['first-owner enrollment', 'first-owner-enrollment', false, { ...baseConfig, passkeyBootstrap }, undefined],
    ['first-owner enrollment listener', 'first-owner-enrollment', false, { ...baseConfig, passkeyBootstrap }, { nextClientId }],
    ['owner recovery', 'owner-recovery', false, owner, { nextClientId, passkeyRecoveryOwnerId: 'established-owner' }],
    ['legacy OIDC bootstrap', 'bootstrap-oidc', true, owner, { nextClientId, ownerOidcSubject: 'subject' }],
  ];
  for (const [name, kind, requiresSession, config, bootstrap] of cases) {
    const mode = resolveAuthRuntimeMode(config, bootstrap);
    assert.equal(mode.kind, kind, name);
    assert.equal(requiresRegistrationSession(mode), requiresSession, name);
  }
  assert.throws(
    () => resolveAuthRuntimeMode({ ...baseConfig, passkeyBootstrap }, { nextClientId, ownerSetup: () => undefined }),
    /mutually exclusive/u,
  );
  assert.throws(
    () => resolveAuthRuntimeMode({ ...owner, passkeyBootstrap }, { nextClientId, passkeyRecoveryOwnerId: 'established-owner' }),
    /mutually exclusive/u,
  );
  assert.throws(
    () => createBetterAuthRuntime({ ...owner, passkeyBootstrap }, { nextClientId, passkeyRecoveryOwnerId: 'established-owner' }),
    /mutually exclusive/u,
  );
});

test('sign-out reports success only when authoritative admission confirms the old Cookie has ended', async () => {
  const issuer = 'https://codexia.example.test/api/auth';
  const handler = async () => new Response('ok', { headers: { 'set-cookie': 'session=; Max-Age=0' } });
  const request = new Request(`${issuer}/sign-out`, { method: 'POST', headers: { cookie: 'session=old' } });
  for (const outcome of ['ended', 'active', 'unreadable']) {
    const locked = createLockedAuthHandler(
      {
        handler,
        api: {
          getSession: async () => {
            if (outcome === 'unreadable') throw new Error('database unavailable');
            return outcome === 'ended' ? null : { user: { id: 'owner' } };
          },
        },
      },
      issuer,
      true,
    );
    const response = await locked(request);
    assert.equal(response.status, outcome === 'ended' ? 200 : 503);
    assert.equal(response.headers.has('set-cookie'), outcome === 'ended');
  }
});

test('the existing OAuth writer lock orders a coauthor commit with mode changes and grant revocation', async () => {
  const issuer = 'https://codexia.example.test/api/auth';
  const events: string[] = [];
  const handler = createLockedAuthHandler(
    {
      handler: async request => {
        events.push(new URL(request.url).pathname);
        return new Response('ok');
      },
      api: { getSession: async () => ({ user: { id: 'owner' } }) },
    },
    issuer,
    true,
  );
  let release!: () => void;
  let started!: () => void;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const entered = new Promise<void>(resolve => {
    started = resolve;
  });
  const writing = withOAuthGrantMutationLock(issuer, async () => {
    started();
    await hold;
    events.push('committed');
  });
  await entered;
  const changes = [
    handler(new Request(`${issuer}/codexia/owner-security/mcp-clients/set`, { method: 'POST' })),
    handler(new Request(`${issuer}/oauth2/token`, { method: 'POST' })),
    handler(new Request(`${issuer}/oauth2/revoke`, { method: 'POST' })),
    handler(new Request(`${issuer}/codexia/owner-security/revoke-consent`, { method: 'POST' })),
  ];
  assert.deepEqual(events, []);
  release();
  await Promise.all([writing, ...changes]);
  // Withdrawals first wait for a sign-in callback, so grants already queued behind the writer go ahead of them.
  assert.deepEqual(events, [
    'committed',
    '/api/auth/oauth2/token',
    '/api/auth/oauth2/revoke',
    '/api/auth/codexia/owner-security/mcp-clients/set',
    '/api/auth/codexia/owner-security/revoke-consent',
  ]);
});

test('Better Auth mutation locks serialize Passkey deletion per user and OAuth grants only for the normal owner runtime', async () => {
  const issuer = 'https://codexia.example.test/api/auth';
  const active: string[] = [];
  let overlap = false;
  const handler = async (request: Request) => {
    active.push(request.url);
    if (active.length > 1) overlap = true;
    await new Promise(resolve => setTimeout(resolve, 15));
    active.pop();
    return new Response('ok');
  };
  const auth = (userId: string) => ({ handler, api: { getSession: async () => ({ user: { id: userId } }) } });
  const request = (path: string) => new Request(`${issuer}${path}`, { method: 'POST' });
  const serialized = createLockedAuthHandler(auth('owner'), issuer, true);
  await Promise.all([
    serialized(request('/oauth2/token')),
    serialized(request('/oauth2/revoke')),
    serialized(request('/passkey/verify-registration')),
    serialized(request('/sign-out')),
    serialized(request('/get-session')),
    serialized(request('/revoke-other-sessions')),
  ]);
  assert.equal(overlap, false);
  overlap = false;
  await Promise.all([serialized(request('/passkey/delete-passkey')), serialized(request('/passkey/delete-passkey'))]);
  assert.equal(overlap, false);
  overlap = false;
  const nonOwner = createLockedAuthHandler(auth('owner'), issuer, false);
  await Promise.all([nonOwner(request('/oauth2/token')), nonOwner(request('/oauth2/revoke'))]);
  assert.equal(overlap, true);
  const unsigned = createLockedAuthHandler({ handler, api: { getSession: async () => null } }, issuer, true);
  assert.equal((await unsigned(request('/passkey/delete-passkey'))).status, 200);
  // Passkey deletion locks are per user: another user's deletion does not wait for this one.
  const bySession = new Map<string, string>([
    ['a', 'user-a'],
    ['b', 'user-b'],
  ]);
  const perUser = createLockedAuthHandler(
    {
      handler,
      api: { getSession: async ({ headers }) => ({ user: { id: bySession.get(headers.get('x-session') ?? '') ?? 'none' } }) },
    },
    issuer,
    true,
  );
  const deletion = (session: string) =>
    perUser(new Request(`${issuer}/passkey/delete-passkey`, { method: 'POST', headers: { 'x-session': session } }));
  overlap = false;
  await Promise.all([deletion('a'), deletion('b')]);
  assert.equal(overlap, true);
  // A rejected handler releases the lock so the next mutation for the same key still runs.
  let attempts = 0;
  const failing = createLockedAuthHandler(
    {
      handler: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('mutation failed');
        return new Response('ok');
      },
      api: { getSession: async () => ({ user: { id: 'owner' } }) },
    },
    issuer,
    true,
  );
  const [rejected, afterRejection] = await Promise.allSettled([failing(request('/oauth2/consent')), failing(request('/oauth2/consent'))]);
  assert.equal(rejected.status, 'rejected');
  assert.equal(afterRejection.status, 'fulfilled');
});

test('Better Auth one-time grants compare digests, honor expiry, and burn on a wrong token', async () => {
  const { token, digest } = issueGrantToken();
  assert.notEqual(token, digest);
  const store = new Map<string, { value: string; expiresAt: Date }>();
  const adapter = {
    async findVerificationValue(id: string) {
      return store.get(id) ?? null;
    },
    async consumeVerificationValue(id: string) {
      const row = store.get(id) ?? null;
      store.delete(id);
      return row;
    },
  } as unknown as Parameters<typeof consumeGrant>[0];
  const live = () => store.set('grant', { value: digest, expiresAt: new Date(Date.now() + 60_000) });
  live();
  assert.equal(await peekGrant(adapter, 'grant', token), true);
  assert.equal(await peekGrant(adapter, 'grant', ''), false);
  assert.equal(await peekGrant(adapter, 'grant', `${token}x`), false);
  assert.equal(await consumeGrant(adapter, 'grant', 'wrong'), false);
  assert.equal(await consumeGrant(adapter, 'grant', token), false, 'a wrong attempt consumes the single-use grant');
  live();
  assert.equal(await consumeGrant(adapter, 'grant', token), true);
  assert.equal(await consumeGrant(adapter, 'grant', token), false);
  store.set('grant', { value: digest, expiresAt: new Date(Date.now() - 1) });
  assert.equal(await peekGrant(adapter, 'grant', token), false);
  assert.equal(await consumeGrant(adapter, 'grant', token), false);
});
