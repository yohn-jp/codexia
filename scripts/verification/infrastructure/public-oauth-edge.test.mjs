import assert from 'node:assert/strict';
import test from 'node:test';
import { probePublicOAuthEdge } from './public-oauth-edge.mjs';

const origin = 'https://api.codexia.example';
const projectBoundary = '/api/projects/00000000-0000-4000-8000-000000000000';
const projectMcpPath = `${projectBoundary}/modules/mcp/streamable`;
const protectedPaths = ['/api/console/backups/status', '/api/version', `${projectBoundary}/local-inference`, projectMcpPath];
const actionProbe = `${projectBoundary}/actions/edge-probe`;
const versionPath = '/api/browser/version';
const notificationPath = '/api/drive-sync/google/notifications';
const nativeApiPaths = [
  '/api/projects',
  '/api/session',
  '/api/projects/events',
  `${projectBoundary}/modules`,
  `${projectBoundary}/search`,
  actionProbe,
  '/api/v1/persistence/status',
];
const resourceUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
const resourceMetadata = {
  resource: `${origin}/mcp`,
  authorization_servers: [`${origin}/api/auth`],
  scopes_supported: ['offline_access', 'mcp:read', 'mcp:compute', 'mcp:propose'],
  bearer_methods_supported: ['header'],
};
const authorizationServer = {
  issuer: `${origin}/api/auth`,
  authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
  token_endpoint: `${origin}/api/auth/oauth2/token`,
  code_challenge_methods_supported: ['S256'],
};
const response = (body, status = 200, headers = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const htmlResponse = assets =>
  new Response(
    `<!doctype html><html><head><link rel="icon" href="/oauth/assets/icon.svg"><link rel="stylesheet" href="/oauth/assets/styles.css"></head><body><script type="module" src="${assets}"></script></body></html>`,
    {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    },
  );

function fixtureFetch(overrides = {}) {
  const calls = [];
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    assert.equal(url.origin, origin);
    assert.ok(
      url.pathname === projectMcpPath
        ? ['GET', 'POST'].includes(init.method)
        : init.method === (['/mcp', actionProbe, notificationPath].includes(url.pathname) ? 'POST' : 'GET'),
    );
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'manual');
    const headers = new Headers(init.headers);
    for (const name of ['authorization', 'cookie', 'cf-access-client-id', 'cf-access-client-secret', 'cf-access-jwt-assertion']) {
      assert.equal(headers.has(name), false, `public verification must not send ${name}`);
    }
    if (overrides[url.pathname]) return overrides[url.pathname](url, init);
    switch (url.pathname) {
      case '/.well-known/oauth-protected-resource/mcp':
        return response(resourceMetadata);
      case '/.well-known/oauth-authorization-server/api/auth':
        return response(authorizationServer);
      case '/api/auth/codexia/auth-methods':
        return response({ passkey: true, oidc: false });
      case '/api/auth/get-session':
        return new Response('null', { headers: { 'content-type': 'application/json' } });
      case '/oauth/login':
        return htmlResponse('/oauth/assets/login.js');
      case '/oauth/consent':
        return htmlResponse('/oauth/assets/consent.js');
      case '/oauth/assets/login.js':
        return new Response('login asset', { headers: { 'content-type': 'text/javascript; charset=utf-8' } });
      case '/oauth/assets/consent.js':
        return new Response('consent asset', { headers: { 'content-type': 'text/javascript; charset=utf-8' } });
      case '/oauth/assets/styles.css':
        return new Response('body{}', { headers: { 'content-type': 'text/css; charset=utf-8' } });
      case '/oauth/assets/icon.svg':
        return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
      case '/mcp':
        return response({ error: 'UNAUTHORIZED' }, 401, {
          'www-authenticate': `Bearer resource_metadata="${resourceUrl}", scope="offline_access mcp:read mcp:compute mcp:propose"`,
        });
      case notificationPath:
        return response({ code: 'NOT_FOUND', error: 'unknown channel' }, 404);
      case versionPath:
        return response({ name: 'codexia', version: '0.0.0', contractVersion: 1, profile: 'core', auth: [], runtime: {}, modules: [] });
      case '/api/projects':
      case '/api/session':
      case '/api/projects/events':
      case `${projectBoundary}/modules`:
      case `${projectBoundary}/search`:
      case actionProbe:
      case '/api/v1/persistence/status':
        return response({ code: 'UNAUTHORIZED', error: 'Authentication required' }, 401, { 'www-authenticate': 'Bearer realm="codexia"' });
      case '/desktop':
      case '/api/console/backups/status':
      case '/api/version':
      case `${projectBoundary}/local-inference`:
      case projectMcpPath:
        return response(null, 302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example' });
      default:
        return response({ error: 'not found' }, 404);
    }
  };
  return { calls, fetchImpl };
}

test('[TEST-EXT-001-001] public OAuth edge probe checks protocol metadata, MCP challenge, API denial and retained UI Access', async () => {
  const { calls, fetchImpl } = fixtureFetch();
  const result = await probePublicOAuthEdge({ origin, fetchImpl });
  assert.deepEqual(result, {
    resource: `${origin}/mcp`,
    issuer: `${origin}/api/auth`,
    mcpUnauthorizedStatus: 401,
    protectedApiUnauthorizedStatus: 401,
    uiAccessBoundaryStatus: 302,
    oauthLoginStatus: 200,
    oauthConsentStatus: 200,
    oauthStaticAssetCount: 6,
  });
  assert.deepEqual(
    new Set(calls.map(({ url }) => url.href)),
    new Set(
      [
        '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-authorization-server/api/auth',
        '/api/auth/codexia/auth-methods',
        '/api/auth/get-session',
        '/oauth/login',
        '/oauth/consent',
        '/oauth/assets/icon.svg',
        '/oauth/assets/styles.css',
        '/oauth/assets/login.js',
        '/oauth/assets/consent.js',
        '/mcp',
        ...nativeApiPaths,
        versionPath,
        notificationPath,
        '/desktop',
        ...protectedPaths,
      ].map(path => origin + path),
    ),
  );
  assert.deepEqual(
    calls
      .filter(({ url }) => url.pathname === projectMcpPath)
      .map(({ init }) => init.method)
      .sort(),
    ['GET', 'POST'],
  );
});

test('public OAuth metadata cannot be hidden behind an Access redirect or edge challenge', async () => {
  const { fetchImpl: redirected } = fixtureFetch({
    '/.well-known/oauth-protected-resource/mcp': () =>
      response(null, 302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example' }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: redirected }), /Access redirect or edge challenge/u);

  const { fetchImpl: challenged } = fixtureFetch({
    '/.well-known/oauth-protected-resource/mcp': () => response({ challenge: true }, 403, { 'cf-mitigated': 'challenge' }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: challenged }), /interactive edge challenge/u);
});

test('public OAuth probe rejects incorrect resource metadata and missing MCP bearer challenge', async () => {
  const { fetchImpl: wrongResource } = fixtureFetch({
    '/.well-known/oauth-protected-resource/mcp': () => response({ ...resourceMetadata, resource: `${origin}/` }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: wrongResource }), /public MCP resource/u);

  const { fetchImpl: missingRefreshScope } = fixtureFetch({
    '/mcp': () =>
      response({ error: 'unauthorized' }, 401, {
        'www-authenticate': `Bearer resource_metadata="${resourceUrl}", scope="mcp:read mcp:compute mcp:propose"`,
      }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: missingRefreshScope }), /expected OAuth protected-resource challenge/u);

  const { fetchImpl: missingChallenge } = fixtureFetch({
    '/mcp': () => response({ error: 'unauthorized' }, 401),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: missingChallenge }), /expected OAuth protected-resource challenge/u);
});

test('public OAuth probe requires dedicated auth pages and never opens the generic UI asset prefix', async () => {
  const { fetchImpl: accessBlocked } = fixtureFetch({
    '/oauth/login': () => response(null, 302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example' }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: accessBlocked }), /Access redirect or edge challenge/u);

  const { fetchImpl: genericAssets } = fixtureFetch({
    '/oauth/login': () => new Response('<html><script src="/assets/app.js"></script></html>', { headers: { 'content-type': 'text/html' } }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: genericAssets }), /outside the dedicated \/oauth\/assets\//u);

  const { fetchImpl: blockedAsset } = fixtureFetch({
    '/oauth/assets/login.js': () => response(null, 302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example' }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: blockedAsset }), /Access redirect or edge challenge/u);
});

test('public OAuth probe requires the exact auth-method and session endpoints without Access', async () => {
  for (const path of ['/api/auth/codexia/auth-methods', '/api/auth/get-session']) {
    const { fetchImpl: accessBlocked } = fixtureFetch({
      [path]: () => response(null, 302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example' }),
    });
    await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: accessBlocked }), /Access redirect or edge challenge/u);
  }
});

test('anonymous protected API requests must reach Codexia admission instead of an edge denial', async () => {
  for (const denied of [
    () => response(null, 302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example' }),
    () => new Response('<html>Access denied</html>', { status: 403, headers: { 'content-type': 'text/html' } }),
    () => response({ code: 'OAUTH_MCP_SCOPE_REQUIRED', error: 'Scope required' }, 403),
  ]) {
    const { fetchImpl } = fixtureFetch({ '/api/projects': denied });
    await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl }), /was not denied by API authentication/u);
  }

  const { fetchImpl: html401 } = fixtureFetch({
    '/api/projects': () => new Response('<html>Access denied</html>', { status: 401, headers: { 'content-type': 'text/html' } }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: html401 }), /did not return JSON/u);

  const { fetchImpl: unrelated401 } = fixtureFetch({
    '/api/projects': () => response({ error: 'Unauthorized' }, 401),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: unrelated401 }), /did not return the Codexia API authentication error/u);
});

test('native access separation does not turn protected management, identity, inference or MCP module paths into public protocol routes', async () => {
  for (const path of protectedPaths) {
    const { fetchImpl } = fixtureFetch({ [path]: () => response({ code: 'UNAUTHORIZED', error: 'Authentication required' }, 401) });
    await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl }), /did not remain behind the Access boundary/u);
  }
  const { fetchImpl: unrelatedVersion } = fixtureFetch({ [versionPath]: () => response({ version: '0.0.0' }) });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: unrelatedVersion }), /did not return the Codexia version identity/u);
  for (const path of nativeApiPaths) {
    const { fetchImpl } = fixtureFetch({
      [path]: () => response(null, 302, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/example' }),
    });
    await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl }), /was not denied by API authentication/u);
  }
});

test('public OAuth probe rejects anonymous data access and a public UI entry', async () => {
  const { fetchImpl: openApi } = fixtureFetch({
    '/api/projects': () => response([{ id: 'project-1' }]),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: openApi }), /was not denied by API authentication/u);

  const { fetchImpl: openUi } = fixtureFetch({
    '/desktop': () => response({ public: true }),
  });
  await assert.rejects(probePublicOAuthEdge({ origin, fetchImpl: openUi }), /did not remain behind the static UI Access boundary/u);
});

test('public OAuth probe accepts only a bare HTTPS origin', async () => {
  const { fetchImpl } = fixtureFetch();
  await assert.rejects(probePublicOAuthEdge({ origin: 'http://api.codexia.example', fetchImpl }), /HTTPS origin/u);
  await assert.rejects(probePublicOAuthEdge({ origin: `${origin}/prefix`, fetchImpl }), /without credentials, path/u);
});
