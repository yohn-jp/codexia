import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertBackendCompatibility,
  assertBackendIdentity,
  assertFrontendIdentity,
  assertFrontendReleaseAdmission,
  readFrontendReleaseConfiguration,
  assertCertifiedBackendFrontendCompatibility,
  frontendPreflightOutputs,
  probeLiveDeployment,
  probeLiveFrontendForBackendDeployment,
  readCertifiedBackendApiEpoch,
  verifyFrontendCompatibility,
} from './verify-compatibility.mjs';

const frontend = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: 'a'.repeat(40), profile: 'full', apiEpoch: 1 };
const backend = { name: 'codexia', auth: ['oauth-owner', 'oauth-mcp'], version: '0.1.3', profile: 'full', apiEpoch: 1 };
const env = { CODEXIA_PUBLIC_ORIGIN: 'https://example.invalid', CODEXIA_ACCESS_CLIENT_ID: 'ci-id', CODEXIA_ACCESS_CLIENT_SECRET: 'test-secret', GITHUB_SHA: frontend.sourceSha };
const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'cf-ray': 'abcdef-NRT' } });
const allowedPaths = ['/api/version', '/desktop/update-identity.json'];
const normal = (url, options) => {
  assert.equal(url.origin, env.CODEXIA_PUBLIC_ORIGIN);
  assert.equal(options.redirect, 'manual');
  const authenticated = options.headers['CF-Access-Client-Id'] === env.CODEXIA_ACCESS_CLIENT_ID;
  if (!authenticated || !allowedPaths.includes(url.pathname)) return response({}, 403);
  assert.equal(options.headers['CF-Access-Client-Secret'], env.CODEXIA_ACCESS_CLIENT_SECRET);
  return response(url.pathname === '/api/version' ? backend : frontend);
};

test('the current standalone release pair has a shared API epoch and rejects either mixed pairing with epoch 1', () => {
  const required = JSON.parse(readFileSync(new URL('../../../deploy/frontend-compatibility.json', import.meta.url), 'utf8')).apiEpoch;
  const provided = JSON.parse(readFileSync(new URL('../../../deploy/update-compatibility.json', import.meta.url), 'utf8')).apiEpoch;
  const candidateFrontend = { ...frontend, apiEpoch: required };
  const candidateBackend = { ...backend, apiEpoch: provided };

  assertBackendCompatibility(candidateBackend, candidateFrontend.profile, required);
  assertCertifiedBackendFrontendCompatibility(candidateFrontend, provided);
  assert.throws(() => assertBackendCompatibility(backend, candidateFrontend.profile, required), /API epochs are incompatible/u);
  assert.throws(() => assertCertifiedBackendFrontendCompatibility(frontend, provided), /API epochs are incompatible/u);
});

test('preflight checks two identities and both anonymous and out-of-scope denial without redirecting', async () => {
  const calls = [];
  const observed = await probeLiveDeployment({ env, checkBoundary: true, fetchImpl: async (url, options) => {
    calls.push(`${url.pathname} ${Boolean(options.headers['CF-Access-Client-Id'])}`);
    return normal(url, options);
  } });
  assert.deepEqual(observed, { backend, deployed: frontend });
  assert.deepEqual(calls.sort(), [
    '/ true', '/api/ready true', '/api/version false', '/api/version true',
    '/desktop/update-identity.json false', '/desktop/update-identity.json true',
  ]);
});
test('backend recovery checks the authenticated deployed frontend and Access boundary without requiring live backend identity', async () => {
  const calls = [];
  const deployed = await probeLiveFrontendForBackendDeployment({ env, checkBoundary: true, fetchImpl: async (url, options) => {
    const authenticated = Boolean(options.headers['CF-Access-Client-Id']);
    calls.push(`${url.pathname} ${authenticated}`);
    if (url.pathname === '/api/version' && authenticated) throw new Error('backend identity must not gate backend recovery');
    return normal(url, options);
  } });
  assert.deepEqual(deployed, frontend);
  assert.deepEqual(calls.sort(), [
    '/ true', '/api/ready true', '/api/version false',
    '/desktop/update-identity.json false', '/desktop/update-identity.json true',
  ]);
});
test('backend recovery requires the deployed full frontend epoch to match the certified candidate epoch', () => {
  assert.equal(assertCertifiedBackendFrontendCompatibility(frontend, 1), frontend);
  assert.throws(() => assertCertifiedBackendFrontendCompatibility(frontend, 2), /API epochs are incompatible/u);
  assert.throws(() => assertCertifiedBackendFrontendCompatibility(frontend, undefined), /Certified backend API epoch is invalid/u);
  assert.throws(() => assertCertifiedBackendFrontendCompatibility({ ...frontend, apiEpoch: undefined }, 1), /Frontend API epoch is invalid/u);
});
test('backend recovery reads only a positive safe integer epoch from the verified certificate output', () => {
  assert.equal(readCertifiedBackendApiEpoch({ CODEXIA_EXPECTED_BACKEND_API_EPOCH: '1' }), 1);
  for (const value of [undefined, '', '0', '-1', '1.0', '2x', '9007199254740992']) {
    assert.throws(() => readCertifiedBackendApiEpoch({ CODEXIA_EXPECTED_BACKEND_API_EPOCH: value }),
      /Certified backend API epoch is missing or invalid/u);
  }
});
test('preflight reports both independent failures, status and ray without disclosing response or credentials', async () => {
  await assert.rejects(probeLiveDeployment({ env, fetchImpl: async url => response({ secret: env.CODEXIA_ACCESS_CLIENT_SECRET }, url.pathname === '/api/version' ? 403 : 404) }), error => {
    assert.match(error.message, /ACCESS_DENIED: \/api\/version \(HTTP 403, CF-Ray abcdef-NRT\)/);
    assert.match(error.message, /IDENTITY_UNAVAILABLE: \/desktop\/update-identity.json \(HTTP 404/);
    assert.doesNotMatch(error.message, /test-secret|ci-id/);
    return true;
  });
});
test('preflight rejects an unexpectedly accessible non-probe route and anonymous identity', async () => {
  await assert.rejects(probeLiveDeployment({ env, checkBoundary: true, fetchImpl: async (url, options) =>
    url.pathname === '/api/ready' || (url.pathname === '/api/version' && !options.headers['CF-Access-Client-Id']) ? response({}) : normal(url, options) }),
    /ACCESS_BOUNDARY: anonymous request to \/api\/version[\s\S]*ACCESS_BOUNDARY: CI token request to \/api\/ready/);
});
test('release admission still rejects incompatible epoch and skips exact deployed identity', async () => {
  const exact = await verifyFrontendCompatibility({ frontend, env, fetchImpl: async (url, options) => normal(url, options) });
  assert.equal(exact.deploy, false);
  await assert.rejects(verifyFrontendCompatibility({ frontend: { ...frontend, apiEpoch: 2 }, env, fetchImpl: async (url, options) => normal(url, options) }), /API epochs are incompatible/);
});

test('promoted frontend keeps its PR producer identity while release source remains the merge SHA',async()=>{
  const mergeSha='c'.repeat(40),producerSha='d'.repeat(40);
  const promotedEnv={...env,GITHUB_SHA:mergeSha,CODEXIA_FRONTEND_PRODUCER_SHA:producerSha};
  const promoted={...frontend,sourceSha:producerSha};
  const result=await verifyFrontendCompatibility({frontend:promoted,env:promotedEnv,fetchImpl:async(url,options)=>
    url.pathname==='/api/version'?normal(url,options):response({...promoted,version:'0.1.0',sourceSha:'e'.repeat(40)})
  });
  assert.equal(result.deploy,true);
  assert.deepEqual(frontendPreflightOutputs(frontend),{frontendVersion:frontend.version,frontendSourceSha:frontend.sourceSha,
    frontendProfile:frontend.profile,frontendApiEpoch:String(frontend.apiEpoch)});
  await assert.rejects(verifyFrontendCompatibility({frontend:promoted,env:{...promotedEnv,CODEXIA_FRONTEND_PRODUCER_SHA:'f'.repeat(40)},fetchImpl:normal}),/artifact source mismatch/);
});
test('preflight distinguishes redirects, network failures, and invalid JSON', async () => {
  await assert.rejects(probeLiveDeployment({ env, fetchImpl: async url => url.pathname === '/api/version' ? new Response('', { status: 302, headers: { location: 'https://example.invalid/login' } }) : new Response('not JSON') }), /ACCESS_DENIED[\s\S]*IDENTITY_INVALID_JSON/);
  await assert.rejects(probeLiveDeployment({ env, fetchImpl: async () => { throw Error('test-secret'); } }), error => {
    assert.match(error.message, /NETWORK: \/api\/version/);
    assert.doesNotMatch(error.message, /test-secret/);
    return true;
  });
});

test('ordinary navigation redirects cannot prove a denied Access boundary', async () => {
  const fetchImpl = async (url, options) => url.pathname === '/' ? new Response('', { status: 302, headers: { location: '/desktop/' } }) : normal(url, options);
  await assert.rejects(probeLiveDeployment({ env, checkBoundary: true, fetchImpl }), /ACCESS_BOUNDARY: CI token request to \//);
  const accessRedirect = async (url, options) => url.pathname === '/' ? new Response('', { status: 302, headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example.invalid' } }) : normal(url, options);
  await probeLiveDeployment({ env, checkBoundary: true, fetchImpl: accessRedirect });
});

test('early preflight can reject the required Full profile and API epoch before an artifact is built', () => {
  assert.doesNotThrow(() => assertBackendCompatibility(backend, 'full', 1));
  assert.throws(() => assertBackendCompatibility(backend, 'core', 1), /Backend profile mismatch/);
  assert.throws(() => assertBackendCompatibility(backend, 'full', 2), /API epochs are incompatible/);
  assert.throws(() => assertBackendCompatibility(backend, 'full', undefined), /Required frontend API epoch is invalid/);
});

test('invalid live identity fields never disclose their values in preflight diagnostics', async () => {
  await assert.rejects(probeLiveDeployment({ env, fetchImpl: async url =>
    response(url.pathname === '/api/version' ? { ...backend, name: 'unexpected-private-value' } : { ...frontend, format: 'another-private-value' })
  }), error => {
    assert.match(error.message, /Live backend identity name is invalid/);
    assert.match(error.message, /Frontend identity format is invalid/);
    assert.doesNotMatch(error.message, /private-value/);
    return true;
  });
});

test('post-deploy identity mismatch does not disclose untrusted additional response fields', async () => {
  await assert.rejects(verifyFrontendCompatibility({
    frontend, env, mode: 'deployed',
    fetchImpl: async () => response({ ...frontend, unexpected: 'private-value' }),
  }), error => {
    assert.match(error.message, /Deployed frontend identity does not match/);
    assert.doesNotMatch(error.message, /private-value/);
    return true;
  });
});

test('interactive edge challenges on identity paths are distinct from Access denial', async () => {
  const challenged = () => new Response('private-body', { status: 403, headers: { 'cf-mitigated': 'challenge', 'cf-ray': 'abcdef-NRT' } });
  await assert.rejects(probeLiveDeployment({ env, fetchImpl: async (url, options) =>
    url.pathname === '/api/version' ? challenged() : normal(url, options)
  }), error => {
    assert.match(error.message, /EDGE_CHALLENGE: \/api\/version/);
    assert.doesNotMatch(error.message, /ACCESS_DENIED|private-body/);
    return true;
  });
  await assert.rejects(probeLiveDeployment({ env, checkBoundary: true, fetchImpl: async (url, options) =>
    url.pathname === '/api/version' && !options.headers['CF-Access-Client-Id'] ? challenged() : normal(url, options)
  }), /EDGE_CHALLENGE: anonymous identity request to \/api\/version/);
  await probeLiveDeployment({ env, checkBoundary: true, fetchImpl: async (url, options) =>
    !allowedPaths.includes(url.pathname) ? challenged() : normal(url, options)
  });
});

const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);

test('frontend and backend identities reject every malformed field for its own reason', () => {
  assert.equal(assertFrontendIdentity(frontend), frontend);
  assert.equal(assertBackendIdentity(backend), backend);
  const configured = { ...frontend, deploymentConfigIdentity: 'a'.repeat(64), deploymentConfigMode: 'repository' };
  assert.equal(assertFrontendIdentity(configured), configured, 'control: a complete configuration identity');
  for (const bad of [null, undefined, 'x', [], 1]) rejectsWith(() => assertFrontendIdentity(bad), /Frontend identity is invalid/u, 'identity ' + bad);
  const cases = [
    [{ format: 'codexia-frontend-identity/v2' }, /Frontend identity format is invalid/u],
    [{ version: '1.0' }, /Frontend version is invalid/u], [{ version: 1 }, /Frontend version is invalid/u],
    [{ version: '01.0.0' }, /Frontend version is invalid/u],
    [{ sourceSha: 'A'.repeat(40) }, /Frontend source SHA is invalid/u], [{ sourceSha: undefined }, /Frontend source SHA is invalid/u],
    [{ profile: 'standard' }, /Frontend profile is invalid/u],
    [{ apiEpoch: 0 }, /Frontend API epoch is invalid/u], [{ apiEpoch: 1.5 }, /Frontend API epoch is invalid/u], [{ apiEpoch: '1' }, /Frontend API epoch is invalid/u],
    [{ deploymentConfigIdentity: 'a'.repeat(64) }, /deployment configuration identity is invalid/u],
    [{ deploymentConfigMode: 'repository' }, /deployment configuration identity is invalid/u],
    [{ deploymentConfigIdentity: 'a'.repeat(63), deploymentConfigMode: 'repository' }, /deployment configuration identity is invalid/u],
    [{ deploymentConfigIdentity: 'a'.repeat(64), deploymentConfigMode: 'production' }, /deployment configuration identity is invalid/u],
  ];
  for (const [change, expected] of cases) rejectsWith(() => assertFrontendIdentity({ ...frontend, ...change }), expected, JSON.stringify(change));

  for (const bad of [null, undefined, 'x', []]) rejectsWith(() => assertBackendIdentity(bad), /Live backend identity is invalid/u, 'backend ' + bad);
  const backendCases = [
    [{ name: 'other' }, /Live backend identity name is invalid/u],
    [{ auth: ['oauth-owner'] }, /standalone OAuth identity/u],
    [{ version: '1.0' }, /Live backend version is invalid/u],
    [{ profile: 'standard' }, /Live backend profile is invalid/u],
    [{ apiEpoch: 0 }, /Live backend API epoch is missing or invalid/u],
    [{ apiEpoch: undefined }, /Live backend API epoch is missing or invalid/u],
  ];
  for (const [change, expected] of backendCases) rejectsWith(() => assertBackendIdentity({ ...backend, ...change }), expected, JSON.stringify(change));
});

test('release admission allows only newer versions and treats an equal version as an immutable identity', () => {
  const configured = { ...frontend, deploymentConfigIdentity: 'a'.repeat(64), deploymentConfigMode: 'repository' };
  assert.equal(assertFrontendReleaseAdmission(frontend, { ...frontend, version: '0.1.3', sourceSha: 'b'.repeat(40) }), true);
  assert.equal(assertFrontendReleaseAdmission(configured, configured), false);
  rejectsWith(() => assertFrontendReleaseAdmission(frontend, { ...frontend, version: '0.1.1' }), /is older than deployed frontend/u, 'older');
  const immutable = [
    [{ sourceSha: 'b'.repeat(40) }, /belongs to a different source/u],
    [{ profile: 'core' }, /has a different profile/u],
    [{ apiEpoch: 2 }, /has a different API epoch/u],
    [{ deploymentConfigIdentity: 'b'.repeat(64) }, /different deployment configuration/u],
    [{ deploymentConfigMode: 'fixture' }, /different configuration mode/u],
  ];
  for (const [change, expected] of immutable) rejectsWith(() => assertFrontendReleaseAdmission(configured, { ...configured, ...change }), expected, JSON.stringify(change));
  rejectsWith(() => assertFrontendReleaseAdmission(configured, { ...frontend }), /different deployment configuration/u, 'candidate drops the configuration identity');
  rejectsWith(() => assertFrontendReleaseAdmission(null, frontend), /Frontend identity is invalid/u, 'deployed');
  rejectsWith(() => assertFrontendReleaseAdmission(frontend, null), /Frontend identity is invalid/u, 'candidate');
});

test('profile and epoch requirements and the public origin configuration are refused by reason', () => {
  assertBackendCompatibility(backend, 'full', 1);
  rejectsWith(() => assertBackendCompatibility(backend, 'standard', 1), /Required frontend profile is invalid/u, 'profile');
  rejectsWith(() => assertBackendCompatibility(backend, 'full', 0), /Required frontend API epoch is invalid/u, 'epoch');
  rejectsWith(() => assertBackendCompatibility(backend, 'core', 1), /Backend profile mismatch/u, 'profile mismatch');
  rejectsWith(() => assertBackendCompatibility(backend, 'full', 2), /API epochs are incompatible/u, 'epoch mismatch');
  assert.equal(assertCertifiedBackendFrontendCompatibility(frontend, 1), frontend);
  rejectsWith(() => assertCertifiedBackendFrontendCompatibility({ ...frontend, profile: 'core' }, 1), /requires the Full frontend profile/u, 'core frontend');
  rejectsWith(() => assertCertifiedBackendFrontendCompatibility(frontend, 0), /Certified backend API epoch is invalid/u, 'candidate epoch');

  const configuration = readFrontendReleaseConfiguration(env);
  assert.equal(configuration.origin.href, 'https://example.invalid/');
  for (const origin of [undefined, '', ' https://example.invalid', 'https://example.invalid ', 'not a url', 'example.invalid']) {
    rejectsWith(() => readFrontendReleaseConfiguration({ ...env, CODEXIA_PUBLIC_ORIGIN: origin }), /must be configured as the HTTPS application origin/u, 'origin ' + origin);
  }
  for (const origin of ['http://example.invalid', 'https://example.invalid/path', 'https://example.invalid/?q=1', 'https://example.invalid/#x']) {
    rejectsWith(() => readFrontendReleaseConfiguration({ ...env, CODEXIA_PUBLIC_ORIGIN: origin }), /must be an HTTPS origin without a path, query, or fragment/u, 'origin ' + origin);
  }
  for (const change of [{ CODEXIA_ACCESS_CLIENT_ID: undefined }, { CODEXIA_ACCESS_CLIENT_ID: '' }, { CODEXIA_ACCESS_CLIENT_ID: ' id' },
    { CODEXIA_ACCESS_CLIENT_SECRET: undefined }, { CODEXIA_ACCESS_CLIENT_SECRET: 'secret ' }]) {
    rejectsWith(() => readFrontendReleaseConfiguration({ ...env, ...change }), /must both be configured for the live Access gate/u, JSON.stringify(change));
  }
});

test('a frontend artifact must be the Full profile built from the exact producer source before any live request', async () => {
  const never = () => { throw new Error('no live request is allowed'); };
  await assert.rejects(verifyFrontendCompatibility({ frontend: { ...frontend, profile: 'core' }, env, fetchImpl: never }), /Production frontend artifact must use the Full profile/u);
  await assert.rejects(verifyFrontendCompatibility({ frontend, env: { ...env, GITHUB_SHA: 'b'.repeat(40) }, fetchImpl: never }), /Frontend artifact source mismatch/u);
  await assert.rejects(verifyFrontendCompatibility({ frontend, env: { ...env, CODEXIA_FRONTEND_PRODUCER_SHA: 'b'.repeat(40) }, fetchImpl: never }), /Frontend artifact source mismatch/u);
  await assert.rejects(verifyFrontendCompatibility({ frontend: null, env, fetchImpl: never }), /Frontend identity is invalid/u);
});
