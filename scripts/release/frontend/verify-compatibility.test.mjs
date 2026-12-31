import assert from 'node:assert/strict';
import test from 'node:test';
import { readApiEpoch, readBackendCompatibility } from '../../shared/api-epoch.mjs';
import {
  assertBackendCompatibility,
  assertCertifiedBackendFrontendCompatibility,
  frontendPreflightOutputs,
  probeLiveDeployment,
  probeLiveFrontendForBackendDeployment,
  readCertifiedBackendApiEpoch,
  verifyFrontendCompatibility,
} from './verify-compatibility.mjs';

const frontend = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: 'a'.repeat(40), profile: 'full', apiEpoch: 1 };
const backend = { name: 'codexia', auth: ['oauth-owner', 'oauth-mcp'], version: '0.1.3', profile: 'full', apiEpoch: 1 };
const env = {
  CODEXIA_PUBLIC_ORIGIN: 'https://example.invalid',
  GITHUB_SHA: frontend.sourceSha,
};
const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'cf-ray': 'abcdef-NRT' } });
const identityPaths = ['/api/version', '/desktop/update-identity.json'];
const normal = (url, options) => {
  assert.equal(url.origin, env.CODEXIA_PUBLIC_ORIGIN);
  assert.equal(options.redirect, 'manual');
  assert.equal(options.credentials, 'omit');
  assert.deepEqual(Object.keys(options.headers), ['Accept', 'Cache-Control']);
  if (!identityPaths.includes(url.pathname)) return response({}, url.pathname.includes('setup') ? 403 : 401);
  return response(url.pathname === '/api/version' ? backend : frontend);
};
const setupPaths = ['/api/auth/codexia/setup/status', '/console/setup'];
const boundaryPaths = [...setupPaths, '/api/projects', '/mcp'];

test('the current standalone release pair has a shared API epoch and rejects either mixed pairing with epoch 1', () => {
  const required = readApiEpoch();
  const provided = readBackendCompatibility().apiEpoch;
  const candidateFrontend = { ...frontend, apiEpoch: required };
  const candidateBackend = { ...backend, apiEpoch: provided };

  assertBackendCompatibility(candidateBackend, candidateFrontend.profile, required);
  assertCertifiedBackendFrontendCompatibility(candidateFrontend, provided);
  assert.throws(() => assertBackendCompatibility(backend, candidateFrontend.profile, required), /API epochs are incompatible/u);
  assert.throws(() => assertCertifiedBackendFrontendCompatibility(frontend, provided), /API epochs are incompatible/u);
});

test('preflight reads both identities anonymously and checks the setup and application boundaries', async () => {
  const calls = [];
  const observed = await probeLiveDeployment({
    env,
    checkBoundary: true,
    fetchImpl: async (url, options) => {
      calls.push(url.pathname);
      return normal(url, options);
    },
  });
  assert.deepEqual(observed, { backend, deployed: frontend });
  assert.deepEqual(calls.sort(), [...identityPaths, ...boundaryPaths].sort());
});
test('backend recovery checks the deployed frontend and boundaries without requiring live backend identity', async () => {
  const calls = [];
  const deployed = await probeLiveFrontendForBackendDeployment({
    env,
    checkBoundary: true,
    fetchImpl: async (url, options) => {
      calls.push(url.pathname);
      return normal(url, options);
    },
  });
  assert.deepEqual(deployed, frontend);
  assert.deepEqual(calls.sort(), ['/desktop/update-identity.json', ...boundaryPaths].sort());
});
test('backend recovery requires the deployed full frontend epoch to match the certified candidate epoch', () => {
  assert.equal(assertCertifiedBackendFrontendCompatibility(frontend, 1), frontend);
  assert.throws(() => assertCertifiedBackendFrontendCompatibility(frontend, 2), /API epochs are incompatible/u);
  assert.throws(() => assertCertifiedBackendFrontendCompatibility(frontend, undefined), /Certified backend API epoch is invalid/u);
  assert.throws(
    () => assertCertifiedBackendFrontendCompatibility({ ...frontend, apiEpoch: undefined }, 1),
    /Frontend API epoch is invalid/u,
  );
});
test('backend recovery reads only a positive safe integer epoch from the verified certificate output', () => {
  assert.equal(readCertifiedBackendApiEpoch({ CODEXIA_EXPECTED_BACKEND_API_EPOCH: '1' }), 1);
  for (const value of [undefined, '', '0', '-1', '1.0', '2x', '9007199254740992']) {
    assert.throws(
      () => readCertifiedBackendApiEpoch({ CODEXIA_EXPECTED_BACKEND_API_EPOCH: value }),
      /Certified backend API epoch is missing or invalid/u,
    );
  }
});
test('preflight reports both independent failures, status and ray without disclosing the response', async () => {
  await assert.rejects(
    probeLiveDeployment({
      env,
      fetchImpl: async url => response({ secret: 'test-secret' }, url.pathname === '/api/version' ? 403 : 404),
    }),
    error => {
      assert.match(error.message, /ACCESS_DENIED: \/api\/version \(HTTP 403, CF-Ray abcdef-NRT\)/);
      assert.match(error.message, /IDENTITY_UNAVAILABLE: \/desktop\/update-identity.json \(HTTP 404/);
      assert.doesNotMatch(error.message, /test-secret/);
      return true;
    },
  );
});
test('preflight rejects an unprotected setup path and an anonymously served application route', async () => {
  await assert.rejects(
    probeLiveDeployment({
      env,
      checkBoundary: true,
      fetchImpl: async (url, options) => (['/console/setup', '/mcp'].includes(url.pathname) ? response({}) : normal(url, options)),
    }),
    /ACCESS_BOUNDARY: anonymous request to \/console\/setup[\s\S]*APP_BOUNDARY: anonymous request to \/mcp/,
  );
});
test('release admission still rejects incompatible epoch and skips exact deployed identity', async () => {
  const exact = await verifyFrontendCompatibility({ frontend, env, fetchImpl: async (url, options) => normal(url, options) });
  assert.equal(exact.deploy, false);
  await assert.rejects(
    verifyFrontendCompatibility({ frontend: { ...frontend, apiEpoch: 2 }, env, fetchImpl: async (url, options) => normal(url, options) }),
    /API epochs are incompatible/,
  );
});

test('promoted frontend keeps its PR producer identity while release source remains the merge SHA', async () => {
  const mergeSha = 'c'.repeat(40),
    producerSha = 'd'.repeat(40);
  const promotedEnv = { ...env, GITHUB_SHA: mergeSha, CODEXIA_FRONTEND_PRODUCER_SHA: producerSha };
  const promoted = { ...frontend, sourceSha: producerSha };
  const result = await verifyFrontendCompatibility({
    frontend: promoted,
    env: promotedEnv,
    fetchImpl: async (url, options) =>
      url.pathname === '/api/version' ? normal(url, options) : response({ ...promoted, version: '0.1.0', sourceSha: 'e'.repeat(40) }),
  });
  assert.equal(result.deploy, true);
  assert.deepEqual(frontendPreflightOutputs(frontend), {
    frontendVersion: frontend.version,
    frontendSourceSha: frontend.sourceSha,
    frontendProfile: frontend.profile,
    frontendApiEpoch: String(frontend.apiEpoch),
  });
  await assert.rejects(
    verifyFrontendCompatibility({
      frontend: promoted,
      env: { ...promotedEnv, CODEXIA_FRONTEND_PRODUCER_SHA: 'f'.repeat(40) },
      fetchImpl: normal,
    }),
    /artifact source mismatch/,
  );
});
test('preflight distinguishes redirects, network failures, and invalid JSON', async () => {
  await assert.rejects(
    probeLiveDeployment({
      env,
      fetchImpl: async url =>
        url.pathname === '/api/version'
          ? new Response('', { status: 302, headers: { location: 'https://example.invalid/login' } })
          : new Response('not JSON'),
    }),
    /ACCESS_DENIED[\s\S]*IDENTITY_INVALID_JSON/,
  );
  await assert.rejects(
    probeLiveDeployment({
      env,
      fetchImpl: async () => {
        throw Error('test-secret');
      },
    }),
    error => {
      assert.match(error.message, /NETWORK: \/api\/version/);
      assert.doesNotMatch(error.message, /test-secret/);
      return true;
    },
  );
});

test('ordinary navigation redirects cannot prove a denied Access boundary', async () => {
  const redirect = location => async (url, options) =>
    url.pathname === '/console/setup' ? new Response('', { status: 302, headers: { location } }) : normal(url, options);
  await assert.rejects(
    probeLiveDeployment({ env, checkBoundary: true, fetchImpl: redirect('/desktop/') }),
    /ACCESS_BOUNDARY: anonymous request to \/console\/setup/,
  );
  await probeLiveDeployment({
    env,
    checkBoundary: true,
    fetchImpl: redirect('https://team.cloudflareaccess.com/cdn-cgi/access/login/example.invalid'),
  });
});

test('early preflight can reject the required Full profile and API epoch before an artifact is built', () => {
  assert.doesNotThrow(() => assertBackendCompatibility(backend, 'full', 1));
  assert.throws(() => assertBackendCompatibility(backend, 'core', 1), /Backend profile mismatch/);
  assert.throws(() => assertBackendCompatibility(backend, 'full', 2), /API epochs are incompatible/);
  assert.throws(() => assertBackendCompatibility(backend, 'full', undefined), /Required frontend API epoch is invalid/);
});

test('invalid live identity fields never disclose their values in preflight diagnostics', async () => {
  await assert.rejects(
    probeLiveDeployment({
      env,
      fetchImpl: async url =>
        response(
          url.pathname === '/api/version'
            ? { ...backend, name: 'unexpected-private-value' }
            : { ...frontend, format: 'another-private-value' },
        ),
    }),
    error => {
      assert.match(error.message, /Live backend identity name is invalid/);
      assert.match(error.message, /Frontend identity format is invalid/);
      assert.doesNotMatch(error.message, /private-value/);
      return true;
    },
  );
});

test('post-deploy identity mismatch does not disclose untrusted additional response fields', async () => {
  await assert.rejects(
    verifyFrontendCompatibility({
      frontend,
      env,
      mode: 'deployed',
      fetchImpl: async () => response({ ...frontend, unexpected: 'private-value' }),
    }),
    error => {
      assert.match(error.message, /Deployed frontend identity does not match/);
      assert.doesNotMatch(error.message, /private-value/);
      return true;
    },
  );
});

test('interactive edge challenges on identity paths are distinct from Access denial', async () => {
  const challenged = () => new Response('private-body', { status: 403, headers: { 'cf-mitigated': 'challenge', 'cf-ray': 'abcdef-NRT' } });
  await assert.rejects(
    probeLiveDeployment({
      env,
      fetchImpl: async (url, options) => (url.pathname === '/api/version' ? challenged() : normal(url, options)),
    }),
    error => {
      assert.match(error.message, /EDGE_CHALLENGE: \/api\/version/);
      assert.doesNotMatch(error.message, /ACCESS_DENIED|private-body/);
      return true;
    },
  );
  await assert.rejects(
    probeLiveDeployment({
      env,
      checkBoundary: true,
      fetchImpl: async (url, options) => (url.pathname === '/console/setup' ? challenged() : normal(url, options)),
    }),
    /EDGE_CHALLENGE: anonymous request to \/console\/setup/,
  );
});
