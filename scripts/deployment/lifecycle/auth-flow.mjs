// Disposable HTTPS peer and owner OAuth flow driver for the push deployment lifecycle.
// The owner session is issued by seed-owner.mjs; there is no upstream identity provider here.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { request as requestHttp } from 'node:http';
import { createServer, request as requestHttps } from 'node:https';
import { fileURLToPath } from 'node:url';

const apiOrigin = 'https://codexia-lifecycle-proxy:4443';
const apiIssuer = `${apiOrigin}/api/auth`;
const apiAudience = `${apiOrigin}/api`;
const readFixtureCert = () => readFileSync('/fixture/tls.crt');

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function pkceChallenge(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

function randomValue() {
  return randomBytes(32).toString('base64url');
}

async function readBody(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

function proxyToApi(request, response) {
  const headers = {
    ...request.headers,
    'x-forwarded-host': new URL(apiOrigin).host,
    'x-forwarded-proto': 'https',
  };
  // The fixture acts as the sole proxy and supplies its own forwarding information.
  delete headers.forwarded;
  delete headers['x-forwarded-for'];

  const upstream = requestHttp(
    'http://codexia-api:3000',
    {
      socketPath: process.env.FIXTURE_API_SOCKET,
      method: request.method,
      path: request.url,
      headers,
    },
    result => {
      response.writeHead(result.statusCode, result.headers);
      result.on('error', () => response.destroy());
      result.pipe(response);
    },
  );
  upstream.on('error', () => {
    if (response.headersSent) response.destroy();
    else sendJson(response, { error: 'upstream_unavailable' }, 502);
  });
  request.on('error', () => upstream.destroy());
  request.pipe(upstream);
}

function serve() {
  const apiHost = new URL(apiOrigin).host;
  const server = createServer({ cert: readFixtureCert(), key: readFileSync('/fixture/tls.key') }, (request, response) => {
    const url = new URL(request.url ?? '/', apiOrigin);
    if (request.headers.host !== apiHost || url.origin !== apiOrigin) {
      return sendJson(response, { error: 'invalid_host' }, 403);
    }
    proxyToApi(request, response);
  });
  server.listen(4443, '0.0.0.0');
}

function httpsRequest(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = requestHttps(
      url,
      {
        ca: readFixtureCert(),
        method,
        headers: { ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) },
        signal: AbortSignal.timeout(10_000),
      },
      async result => {
        try {
          const body = (await readBody(result)).toString('utf8');
          resolve({ status: result.statusCode, headers: result.headers, body });
        } catch (error) {
          reject(error);
        }
      },
    );
    request.on('error', error => reject(new Error(`HTTPS ${method} ${new URL(url).pathname} failed: ${error.message}`, { cause: error })));
    request.end(body);
  });
}

function expectStatus(response, status, step) {
  requireCondition(response.status === status, `${step} returned HTTP ${response.status}`);
  return response;
}

function jsonResponse(response, step, status = 200) {
  expectStatus(response, status, step);
  try {
    return JSON.parse(response.body);
  } catch {
    throw new Error(`${step} returned invalid JSON`);
  }
}

function assertUrl(value, origin, path, step) {
  requireCondition(typeof value === 'string' && value.length > 0, `${step} did not supply a URL`);
  const url = new URL(value, origin);
  requireCondition(
    url.origin === origin && url.pathname === path && !url.username && !url.password && !url.hash,
    `${step} returned an unexpected URL`,
  );
  return url;
}

function sessionClient(origin, sessionCookie) {
  const cookies = new Map(sessionCookie.split('; ').map(pair => [pair.slice(0, pair.indexOf('=')), pair]));
  return async (path, options = {}) => {
    const url = new URL(path, origin);
    requireCondition(url.origin === origin, 'Session request left its origin');
    const cookie = [...cookies.values()].join('; ');
    const result = await httpsRequest(url, {
      ...options,
      headers: { ...(cookie ? { cookie } : {}), ...options.headers },
    });
    for (const line of result.headers['set-cookie'] ?? []) {
      const pair = line.split(';', 1)[0];
      const index = pair.indexOf('=');
      if (index < 1) continue;
      const name = pair.slice(0, index);
      if (/;\s*max-age=0(?:;|$)/iu.test(line)) cookies.delete(name);
      else cookies.set(name, pair);
    }
    return result;
  };
}

async function discover() {
  const url = `${apiOrigin}/.well-known/oauth-authorization-server/api/auth`;
  const discovery = jsonResponse(await httpsRequest(url), 'API authorization-server metadata');
  requireCondition(
    discovery.issuer === apiIssuer &&
      discovery.authorization_endpoint === `${apiIssuer}/oauth2/authorize` &&
      discovery.token_endpoint === `${apiIssuer}/oauth2/token` &&
      discovery.code_challenge_methods_supported?.includes('S256'),
    'API authorization-server metadata did not match the fixture contract',
  );
  return discovery;
}

async function assertOwnerSession(accessToken, expectedOwnerId) {
  const session = jsonResponse(
    await httpsRequest(`${apiOrigin}/api/session`, {
      headers: { authorization: `Bearer ${accessToken}` },
    }),
    'Protected API session',
  );
  requireCondition(
    session.authenticated === true &&
      session.authorScope === 'owner' &&
      (expectedOwnerId === undefined || session.userId === expectedOwnerId),
    'Protected API session did not identify the registered owner',
  );
}

function signedOAuthQuery(url) {
  // Match the Better Auth client plugin. Carry only the server-selected signed fields.
  const signedNames = new Set(['sig', 'ba_param', ...url.searchParams.getAll('ba_param')]);
  requireCondition(url.searchParams.has('sig') && url.searchParams.has('ba_param'), 'Missing signed OAuth authorization query');
  return new URLSearchParams([...url.searchParams].filter(([name]) => signedNames.has(name))).toString();
}

async function readSessionCookie() {
  const { sessionCookie } = JSON.parse((await readBody(process.stdin)).toString('utf8'));
  requireCondition(typeof sessionCookie === 'string' && sessionCookie.includes('='), 'The seeded owner session cookie is required');
  return sessionCookie;
}

async function authorize(iosClientId, ownerSubject) {
  requireCondition(typeof iosClientId === 'string' && iosClientId.length > 0, 'The registered iOS client ID is required');
  const sessionCookie = await readSessionCookie();
  const discovery = await discover();
  const request = sessionClient(apiOrigin, sessionCookie);
  const redirectUri = 'jp.yohn.codexia:/oauth2redirect';
  const scopes = 'codexia:api offline_access';
  const verifier = randomValue();
  const state = randomValue();
  const authorizeUrl = new URL(discovery.authorization_endpoint);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: iosClientId,
    redirect_uri: redirectUri,
    scope: scopes,
    state,
    prompt: 'consent',
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: 'S256',
    resource: apiAudience,
  });
  const pending = jsonResponse(await request(authorizeUrl, { headers: { accept: 'application/json' } }), 'Owner client authorization');
  const consentPage = assertUrl(pending.url, apiOrigin, '/oauth/consent', 'Owner client authorization');
  const oauthQuery = signedOAuthQuery(consentPage);
  const postJson = async (path, body, step) =>
    jsonResponse(
      await request(path, {
        method: 'POST',
        headers: { origin: apiOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
      }),
      step,
    );

  const context = await postJson('/api/auth/oauth2/consent-context', {}, 'Owner consent context');
  requireCondition(
    context.client?.name === 'Codexia iOS' && context.redirectUri === redirectUri && context.requestedScopes?.join(' ') === scopes,
    'Owner consent context did not match the registered request',
  );
  const consent = await postJson('/api/auth/oauth2/consent', { accept: true }, 'Owner consent');
  const redirect = new URL(consent.url);
  requireCondition(redirect.href.startsWith(`${redirectUri}?`), 'Owner consent did not return the registered iOS callback');
  const code = redirect.searchParams.get('code');
  requireCondition(
    code && redirect.searchParams.get('state') === state && redirect.searchParams.get('iss') === apiIssuer,
    'Owner consent did not return an authorization code bound to the request and issuer',
  );

  const grant = await exchangeOwnerGrant(discovery.token_endpoint, iosClientId, ownerSubject, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  return { ...grant, sessionRequest: request };
}

async function exchangeOwnerGrant(endpoint, iosClientId, ownerSubject, grant) {
  const token = jsonResponse(
    await httpsRequest(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...grant, client_id: iosClientId, resource: apiAudience }).toString(),
    }),
    'Owner OAuth grant exchange',
  );
  requireCondition(
    token.token_type === 'Bearer' &&
      typeof token.access_token === 'string' &&
      typeof token.refresh_token === 'string' &&
      token.refresh_token.length > 0,
    'Owner OAuth grant did not return access and refresh tokens',
  );

  const accessToken = token.access_token;
  requireCondition(!accessToken.includes('.') && accessToken.length >= 32, 'Owner access token was not an opaque credential');
  await assertOwnerSession(accessToken, ownerSubject);
  return { accessToken, refreshToken: token.refresh_token, expiresIn: token.expires_in };
}

async function backendSmoke(iosClientId, ownerSubject) {
  requireCondition(typeof ownerSubject === 'string' && ownerSubject.length > 0, 'The registered owner ID is required');
  const { accessToken, sessionRequest } = await authorize(iosClientId, ownerSubject);
  const authorization = `Bearer ${accessToken}`;
  const createProject = async title => {
    const project = jsonResponse(
      await httpsRequest(`${apiOrigin}/api/projects`, {
        method: 'POST',
        headers: { authorization, origin: apiOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      }),
      'Owner project creation',
      201,
    );
    requireCondition(typeof project.id === 'string' && project.id.length > 0, 'Owner project creation returned no project ID');
    expectStatus(
      await httpsRequest(`${apiOrigin}/api/projects/${encodeURIComponent(project.id)}/snapshot?projection=editor`, {
        headers: { authorization },
      }),
      200,
      'Owner snapshot read',
    );
    return project.id;
  };
  const legacyProject = await createProject('Legacy snapshot compatibility');
  const incompatibleProject = await createProject('Legacy snapshot with different projection');

  const signOut = origin => sessionRequest('/api/auth/sign-out', { method: 'POST', headers: { origin } });
  expectStatus(await signOut('https://foreign.invalid'), 403, 'Cross-origin sign-out');
  const active = jsonResponse(await sessionRequest('/api/auth/get-session'), 'Session after rejected sign-out');
  requireCondition(active?.user?.id === ownerSubject, 'Cross-origin sign-out removed the owner session');
  expectStatus(await signOut(apiOrigin), 200, 'Same-origin sign-out');
  const cleared = jsonResponse(await sessionRequest('/api/auth/get-session'), 'Session after sign-out');
  requireCondition(cleared === null, 'Same-origin sign-out left an active session');
  return { legacyProject, incompatibleProject };
}

async function probe(accessToken) {
  requireCondition(typeof accessToken === 'string' && accessToken.length > 0, 'A live bearer token is required');
  await discover();
  await assertOwnerSession(accessToken);
  return { opaqueAccessTokenVerified: true };
}

async function main() {
  const [command, argument, ownerSubject] = process.argv.slice(2);
  if (command === 'serve') return serve();
  let result;
  if (command === 'authorize') {
    const { accessToken, refreshToken, expiresIn } = await authorize(argument, ownerSubject);
    result = { accessToken, refreshToken, expiresIn };
  } else if (command === 'refresh') {
    const { refreshToken } = JSON.parse((await readBody(process.stdin)).toString('utf8'));
    requireCondition(typeof refreshToken === 'string' && refreshToken.length > 0, 'Original owner refresh token is required');
    const discovery = await discover();
    const { accessToken } = await exchangeOwnerGrant(discovery.token_endpoint, argument, ownerSubject, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    result = { accessToken };
  } else if (command === 'backend-smoke') result = await backendSmoke(argument, ownerSubject);
  else if (command === 'probe') {
    const accessToken = argument === '-' ? (await readBody(process.stdin)).toString('utf8').trim() : argument;
    result = await probe(accessToken);
  } else {
    throw new Error('Expected serve, authorize, refresh, backend-smoke, or probe');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch(error => {
    process.stderr.write(`Auth lifecycle fixture: ${error.message}\n`);
    process.exitCode = 1;
  });
}
