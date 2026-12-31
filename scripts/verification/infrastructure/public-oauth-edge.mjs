#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MCP_CLIENT_SCOPES } from '../../../packages/contracts/src/oauth-metadata.ts';
import { IDENTITY_PROBE_PATHS } from './identity-probe-client.mjs';

// The MCP and discovery paths come from the public contract, so a path change cannot leave this probe behind.
const PUBLIC_PATHS = JSON.parse(readFileSync(new URL('../../../deploy/cloudflare/public-protocol-paths.json', import.meta.url), 'utf8'));
const PROTECTED_RESOURCE_PATH = PUBLIC_PATHS.protected_resource_metadata.path;
const AS_METADATA_PATH = PUBLIC_PATHS.authorization_server_metadata.path;
const MCP_PATH = PUBLIC_PATHS.mcp.path;
const PROTECTED_API_PATH = PUBLIC_PATHS.native_projects.path;
const SENTINEL_PROJECT = '00000000-0000-4000-8000-000000000000';
const VERSION_PATH = PUBLIC_PATHS.native_browser_version.path;
const NATIVE_API_PROBES = Object.entries(PUBLIC_PATHS)
  .filter(([, route]) => route.nativeAccess && route.path !== VERSION_PATH)
  .map(([key, route]) => ({
    path:
      key === 'native_persistence'
        ? route.path.replace('*', 'status')
        : route.path.replace('*', SENTINEL_PROJECT).replace('*', 'edge-probe'),
    method: key === 'native_project_action' ? 'POST' : 'GET',
  }));
// A syntactically valid sentinel UUID is sufficient: these protected paths must be rejected before reaching Codexia.
const PROJECT_BOUNDARY = `${PROTECTED_API_PATH}/${SENTINEL_PROJECT}`;
const PROJECT_MCP_PATH = `${PROJECT_BOUNDARY}/modules/mcp/streamable`;
const PROTECTED_UI_PATH = '/desktop';
const AUTH_METHODS_PATH = '/api/auth/codexia/auth-methods';
const AUTH_SESSION_PATH = PUBLIC_PATHS.auth_session.path;
const DRIVE_NOTIFICATION_PATH = PUBLIC_PATHS.drive_sync_notifications.path;
const OAUTH_LOGIN_PATH = '/oauth/login';
const OAUTH_CONSENT_PATH = '/oauth/consent';

function assertOrigin(value) {
  let origin;
  try {
    origin = new URL(value);
  } catch {
    throw new Error('CODEXIA_PUBLIC_ORIGIN must be an absolute HTTPS origin.');
  }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('CODEXIA_PUBLIC_ORIGIN must be an HTTPS origin without credentials, path, query or fragment.');
  }
  return origin;
}

function evidence(response) {
  const ray = response.headers.get('cf-ray');
  return `HTTP ${response.status}${ray && /^[0-9a-f]+-[A-Z0-9]+$/u.test(ray) ? `, CF-Ray ${ray}` : ''}`;
}

function requireStatus(response, expected, path) {
  if (response.headers.get('cf-mitigated') === 'challenge') {
    throw new Error(`${path} returned an interactive edge challenge (${evidence(response)}).`);
  }
  if (response.status !== expected) {
    throw new Error(`${path} returned ${evidence(response)}; expected HTTP ${expected} without an Access redirect or edge challenge.`);
  }
  if (response.headers.has('location')) {
    throw new Error(`${path} returned a redirect despite a public protocol route (${evidence(response)}).`);
  }
}

async function readJson(response, path) {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new Error(`${path} did not return JSON (${evidence(response)}).`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`${path} returned invalid JSON (${evidence(response)}).`);
  }
}

/**
 * Read-only, anonymous verification of the public OAuth/MCP edge boundary.
 * It never sends Authorization, Cookie, or Cloudflare Access service-token headers.
 * @param {{origin:string|URL,fetchImpl?:typeof fetch}} options
 */
export async function probePublicOAuthEdge({ origin: inputOrigin, fetchImpl = fetch }) {
  const origin = assertOrigin(inputOrigin instanceof URL ? inputOrigin.toString() : inputOrigin);
  const expectedResource = new URL(MCP_PATH, origin).toString();
  const expectedIssuer = new URL('/api/auth', origin).toString();
  const protectedResourceUrl = new URL(PROTECTED_RESOURCE_PATH, origin).toString();

  async function request(path, { accept = 'application/json', method = 'GET' } = {}) {
    const headers = new Headers({ Accept: accept, 'Cache-Control': 'no-cache' });
    for (const forbidden of ['authorization', 'cookie', 'cf-access-client-id', 'cf-access-client-secret', 'cf-access-jwt-assertion']) {
      if (headers.has(forbidden)) throw new Error('Public edge verification must not send user or Access credentials.');
    }
    try {
      return await fetchImpl(new URL(path, origin), {
        method,
        headers,
        credentials: 'omit',
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`${path} is unreachable; check the HTTPS origin, DNS, Tunnel and TLS.`);
    }
  }

  async function readPublicJson(path) {
    const response = await request(path);
    requireStatus(response, 200, path);
    return readJson(response, path);
  }

  async function readPublicOAuthPage(path) {
    const response = await request(path, { accept: 'text/html' });
    requireStatus(response, 200, path);
    if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${path} did not return the dedicated OAuth HTML document (${evidence(response)}).`);
    }
    const html = await response.text();
    if (!/<html\b/iu.test(html)) throw new Error(`${path} did not return an HTML document.`);
    const references = [...html.matchAll(/\b(?:src|href)=["']([^"']+)["']/giu)].map(match => match[1]);
    if (references.length === 0) throw new Error(`${path} has no dedicated OAuth assets.`);

    const assets = new Set();
    for (const reference of references) {
      let assetUrl;
      try {
        assetUrl = new URL(reference, origin);
      } catch {
        throw new Error(`${path} contains an invalid asset reference.`);
      }
      if (assetUrl.origin !== origin.origin || !assetUrl.pathname.startsWith('/oauth/assets/') || assetUrl.search || assetUrl.hash) {
        throw new Error(`${path} references an asset outside the dedicated /oauth/assets/ prefix.`);
      }
      assets.add(assetUrl.pathname);
    }

    for (const assetPath of assets) {
      const assetResponse = await request(assetPath, { accept: '*/*' });
      requireStatus(assetResponse, 200, assetPath);
      if ((assetResponse.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
        await assetResponse.body?.cancel().catch(() => undefined);
        throw new Error(`${assetPath} returned HTML instead of a static asset (${evidence(assetResponse)}).`);
      }
      await assetResponse.body?.cancel().catch(() => undefined);
    }
    return { status: response.status, assets: assets.size };
  }

  const resource = await readPublicJson(PROTECTED_RESOURCE_PATH);
  if (
    resource?.resource !== expectedResource ||
    !Array.isArray(resource.authorization_servers) ||
    resource.authorization_servers.length !== 1 ||
    resource.authorization_servers[0] !== expectedIssuer ||
    !Array.isArray(resource.scopes_supported) ||
    resource.scopes_supported.length !== MCP_CLIENT_SCOPES.length ||
    !MCP_CLIENT_SCOPES.every(scope => resource.scopes_supported.includes(scope)) ||
    JSON.stringify(resource.bearer_methods_supported) !== JSON.stringify(['header'])
  ) {
    throw new Error(`${PROTECTED_RESOURCE_PATH} does not publish the public MCP resource, issuer and limited MCP scopes.`);
  }

  const authorizationServer = await readPublicJson(AS_METADATA_PATH);
  if (
    authorizationServer?.issuer !== expectedIssuer ||
    authorizationServer.authorization_endpoint !== new URL(PUBLIC_PATHS.oauth_authorize.path, origin).toString() ||
    authorizationServer.token_endpoint !== new URL(PUBLIC_PATHS.oauth_token.path, origin).toString() ||
    !Array.isArray(authorizationServer.code_challenge_methods_supported) ||
    !authorizationServer.code_challenge_methods_supported.includes('S256')
  ) {
    throw new Error('Authorization server metadata advertises an unexpected issuer, OAuth endpoint or PKCE method.');
  }

  await readPublicJson(AUTH_METHODS_PATH);
  await readPublicJson(AUTH_SESSION_PATH);
  const oauthLogin = await readPublicOAuthPage(OAUTH_LOGIN_PATH);
  const oauthConsent = await readPublicOAuthPage(OAUTH_CONSENT_PATH);

  const mcp = await request(MCP_PATH, { accept: 'application/json, text/event-stream', method: 'POST' });
  requireStatus(mcp, 401, MCP_PATH);
  const challenge = mcp.headers.get('www-authenticate') ?? '';
  const requestedScopes = /(?:^|, )scope="([^"]+)"/u.exec(challenge)?.[1]?.split(' ');
  if (
    !challenge.includes(`resource_metadata="${protectedResourceUrl}"`) ||
    requestedScopes?.length !== MCP_CLIENT_SCOPES.length ||
    !MCP_CLIENT_SCOPES.every(scope => requestedScopes.includes(scope))
  ) {
    throw new Error(`${MCP_PATH} did not return the expected OAuth protected-resource challenge (${evidence(mcp)}).`);
  }
  await mcp.body?.cancel().catch(() => undefined);

  async function requireApiDenial({ path, method }) {
    const response = await request(path, { method });
    // An anonymous request must reach Codexia's API admission, not an Access challenge or an unrelated edge denial.
    if (response.status !== 401 || response.headers.has('location') || response.headers.get('cf-mitigated') === 'challenge') {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${path} was not denied by API authentication without a token (${evidence(response)}).`);
    }
    const denial = await readJson(response, path);
    if (denial?.code !== 'UNAUTHORIZED' || typeof denial.error !== 'string' || !denial.error.trim()) {
      throw new Error(`${path} did not return the Codexia API authentication error (${evidence(response)}).`);
    }
    return response.status;
  }

  const [protectedApiUnauthorizedStatus, version] = await Promise.all([
    requireApiDenial(NATIVE_API_PROBES.find(probe => probe.path === PROTECTED_API_PATH)),
    readPublicJson(VERSION_PATH),
    ...NATIVE_API_PROBES.filter(probe => probe.path !== PROTECTED_API_PATH).map(requireApiDenial),
  ]);
  if (version?.name !== 'codexia' || typeof version.version !== 'string' || !version.version)
    throw new Error(`${VERSION_PATH} did not return the Codexia version identity.`);

  // A notification without a channel must be rejected by Codexia itself, not stopped at Access.
  const notification = await request(DRIVE_NOTIFICATION_PATH, { method: 'POST' });
  if (![404, 503].includes(notification.status) || notification.headers.has('location') || notification.headers.has('cf-mitigated')) {
    await notification.body?.cancel().catch(() => undefined);
    throw new Error(`${DRIVE_NOTIFICATION_PATH} did not reject an unknown notification channel (${evidence(notification)}).`);
  }
  await readJson(notification, DRIVE_NOTIFICATION_PATH);

  async function requireAccessBoundary(path, { method = 'GET', label = 'Access boundary' } = {}) {
    const response = await request(path, { method, accept: 'text/html' });
    const redirect = [301, 302, 303, 307, 308].includes(response.status);
    let denied =
      [401, 403].includes(response.status) && !(response.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
    if (redirect) {
      try {
        const target = new URL(response.headers.get('location') ?? '', origin);
        denied =
          target.protocol === 'https:' &&
          (target.origin === origin.origin || target.hostname.endsWith('.cloudflareaccess.com')) &&
          /^\/cdn-cgi\/access\/login(?:\/|$)/u.test(target.pathname);
      } catch {
        denied = false;
      }
    }
    await response.body?.cancel().catch(() => undefined);
    if (!denied || response.headers.get('cf-mitigated') === 'challenge') {
      throw new Error(`${path} did not remain behind the ${label} (${evidence(response)}).`);
    }
    return response.status;
  }

  const [uiAccessBoundaryStatus] = await Promise.all([
    requireAccessBoundary(PROTECTED_UI_PATH, { label: 'static UI Access boundary' }),
    requireAccessBoundary('/api/console/backups/status'),
    requireAccessBoundary(IDENTITY_PROBE_PATHS.backend),
    requireAccessBoundary(`${PROJECT_BOUNDARY}/local-inference`),
    requireAccessBoundary(PROJECT_MCP_PATH),
    requireAccessBoundary(PROJECT_MCP_PATH, { method: 'POST' }),
  ]);

  return {
    resource: resource.resource,
    issuer: authorizationServer.issuer,
    mcpUnauthorizedStatus: mcp.status,
    protectedApiUnauthorizedStatus,
    uiAccessBoundaryStatus,
    oauthLoginStatus: oauthLogin.status,
    oauthConsentStatus: oauthConsent.status,
    oauthStaticAssetCount: oauthLogin.assets + oauthConsent.assets,
  };
}

async function main() {
  const origin = process.env.CODEXIA_PUBLIC_ORIGIN;
  if (!origin) throw new Error('Set CODEXIA_PUBLIC_ORIGIN to the HTTPS production origin. No credentials are needed.');
  await probePublicOAuthEdge({ origin });
  console.log(
    'Verified public OAuth metadata, dedicated login/consent HTML and assets, MCP challenge, protected API denial, and UI Access boundary.',
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Public OAuth edge verification failed.');
    process.exitCode = 1;
  });
}
