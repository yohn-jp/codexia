import assert from 'node:assert/strict';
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

test('first-owner enrollment accepts approved Passkey-only and OIDC-only bootstrap paths', () => {
  const passkey = {
    passkeyBootstrap: {
      ownerId: 'owner-123',
      ownerEmail: 'owner@example.test',
      ownerName: 'Approved Owner',
    },
  };
  const oidc = { oidcIssuer: 'https://idp.example.test' };
  assert.doesNotThrow(() => assertInitialAuthBootstrapMode(passkey, undefined));
  assert.doesNotThrow(() => assertInitialAuthBootstrapMode(oidc, 'approved-idp-subject'));

  assert.throws(() => assertInitialAuthBootstrapMode({}, undefined), /exactly one approved/u);
  assert.throws(() => assertInitialAuthBootstrapMode(oidc, undefined), /exactly one approved/u);
  assert.throws(() => assertInitialAuthBootstrapMode({}, 'unbound-subject'), /exactly one approved/u);
  assert.throws(() => assertInitialAuthBootstrapMode(passkey, 'unbound-subject'), /exactly one approved/u);
  assert.throws(() => assertInitialAuthBootstrapMode({ ...passkey, ...oidc }, 'approved-idp-subject'), /exactly one approved/u);
});

test('Passkey bootstrap rejects origins that carry credentials, a path, a query or a fragment', () => {
  const production = 'https://api.codexia.example.test';
  const setup = 'https://bootstrap.api.codexia.example.test';
  for (const bad of ['https://user@', 'https://user:pw@']) {
    const url = bad + 'bootstrap.api.codexia.example.test';
    assert.throws(() => resolvePasskeyBootstrapRpId(production, url), /exact production and setup origins/u);
  }
  for (const suffix of ['/path', '?q=1', '#frag']) {
    assert.throws(() => resolvePasskeyBootstrapRpId(production, setup + suffix), /exact production and setup origins/u);
    assert.throws(() => resolvePasskeyBootstrapRpId(production + suffix, setup), /exact production and setup origins/u);
  }
});

test('bootstrap construction refuses shared origins, ambiguous clients, weak secrets and a missing RP ID', () => {
  const base = {
    publicOrigin: 'https://auth.codexia.example.test',
    apiAudience: 'https://api.codexia.example.test/api',
    ownerClientIds: ['ios-client'],
    oauthIntrospectionClientId: 'introspection-client',
    oauthIntrospectionClientSecret: 's'.repeat(32),
    ownerSubject: 'owner',
    passkeyBootstrap: {},
    passkeyRpId: 'api.codexia.example.test',
  };
  const identity = 'Bootstrap requires an isolated origin, exact owner identity, and distinct iOS and introspection client IDs';
  const rejects = (config: Record<string, unknown>, options: Record<string, unknown>, message: string) =>
    assert.throws(() => createBetterAuthBootstrap({ ...base, ...config } as never, options as never), { message });
  rejects({ apiAudience: 'https://auth.codexia.example.test/other' }, {}, identity);
  rejects({ ownerClientIds: ['a', 'b'] }, {}, identity);
  rejects({ ownerClientIds: [] }, {}, identity);
  rejects({ oauthIntrospectionClientId: 'ios-client' }, {}, identity);
  rejects({ oauthIntrospectionClientSecret: 'short' }, {}, identity);
  rejects({ oidcIssuer: 'https://issuer.example.test', passkeyBootstrap: undefined }, {}, identity);
  rejects({}, { passkeyRecoveryOwnerId: 'owner' }, identity);
  rejects({ passkeyBootstrap: undefined }, { passkeyRecoveryOwnerId: 'someone-else' }, identity);
  rejects({ passkeyBootstrap: undefined }, { ownerOidcSubject: 'has space' }, identity);
  rejects({ passkeyRpId: undefined }, {}, 'Passkey setup requires an RP ID derived from the production auth hostname');
});
