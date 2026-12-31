// Exact-path production identity and boundary probing; independent of deployment/polling controllers.
// Requests carry no Access or application credential: Cloudflare Access protects only first-owner setup.
/** @param {string} endpoint @param {URL} origin @param {typeof fetch} fetchImpl */
async function requestProbe(endpoint, origin, fetchImpl) {
  try {
    return await fetchImpl(new URL(endpoint, origin), {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      credentials: 'omit',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(`NETWORK: ${endpoint} unreachable; check origin, DNS, Tunnel and TLS.`);
  }
}

/** @param {Response} response */
function statusEvidence(response) {
  const ray = response.headers.get('cf-ray');
  return `HTTP ${response.status}${ray && /^[0-9a-f]+-[A-Z0-9]+$/u.test(ray) ? `, CF-Ray ${ray}` : ''}`;
}

/** @param {number} status */
function accessDenied(status) {
  return [301, 302, 303, 307, 308, 401, 403].includes(status);
}

/** @param {string} endpoint @param {URL} origin @param {typeof fetch} fetchImpl */
export async function readLiveJson(endpoint, origin, fetchImpl) {
  const response = await requestProbe(endpoint, origin, fetchImpl);
  if (response.headers.get('cf-mitigated') === 'challenge') {
    const evidence = statusEvidence(response);
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `EDGE_CHALLENGE: ${endpoint} (${evidence}); exclude only the exact GET identity paths from interactive edge challenges.`,
    );
  }
  if (!response.ok) {
    const evidence = statusEvidence(response);
    await response.body?.cancel().catch(() => undefined);
    if (accessDenied(response.status)) {
      throw new Error(`ACCESS_DENIED: ${endpoint} (${evidence}); this public identity path must not require Cloudflare Access.`);
    }
    throw new Error(`IDENTITY_UNAVAILABLE: ${endpoint} (${evidence}); check origin route and deployed identity artifact.`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`IDENTITY_INVALID_JSON: ${endpoint} (${statusEvidence(response)}).`);
  }
}

/** @param {Response} response @param {URL} origin */
function accessBoundaryDenied(response, origin) {
  if (response.status === 401 || response.status === 403) return true;
  if (!accessDenied(response.status)) return false;
  // A navigation redirect is not proof of authorization denial.
  const location = response.headers.get('location');
  if (!location) return false;
  try {
    const target = new URL(location, origin);
    return (
      target.protocol === 'https:' &&
      (target.origin === origin.origin || target.hostname.endsWith('.cloudflareaccess.com')) &&
      /^\/cdn-cgi\/access\/login(?:\/|$)/u.test(target.pathname)
    );
  } catch {
    return false;
  }
}

/** First-owner setup stays behind Cloudflare Access. @param {string} endpoint @param {URL} origin @param {typeof fetch} fetchImpl */
export async function assertAccessDenied(endpoint, origin, fetchImpl) {
  const response = await requestProbe(endpoint, origin, fetchImpl);
  const evidence = statusEvidence(response);
  await response.body?.cancel().catch(() => undefined);
  if (response.headers.get('cf-mitigated') === 'challenge') {
    throw new Error(
      `EDGE_CHALLENGE: anonymous request to ${endpoint} (${evidence}); cannot verify Access denial behind an interactive challenge.`,
    );
  }
  if (!accessBoundaryDenied(response, origin)) {
    throw new Error(
      `ACCESS_BOUNDARY: anonymous request to ${endpoint} was not denied (${evidence}). Check the owner setup Access application.`,
    );
  }
}

/** The product API and MCP never serve an anonymous request; the application's own authorization owns them. */
export async function assertAnonymousNotServed(endpoint, origin, fetchImpl) {
  const response = await requestProbe(endpoint, origin, fetchImpl);
  const evidence = statusEvidence(response);
  await response.body?.cancel().catch(() => undefined);
  if (response.ok) throw new Error(`APP_BOUNDARY: anonymous request to ${endpoint} was served (${evidence}).`);
}

export const IDENTITY_PROBE_PATHS = Object.freeze({ backend: '/api/version', frontend: '/desktop/update-identity.json' });
export const OWNER_SETUP_PATHS = Object.freeze(['/console/setup', '/api/auth/codexia/setup/status']);
export const APPLICATION_AUTHORIZED_PATHS = Object.freeze(['/api/projects', '/mcp']);

/** Canonical identity probe for protected frontend release preflight.
 * @template Backend, Frontend
 * @param {{origin:URL,fetchImpl?:typeof fetch,checkBoundary?:boolean,includeBackend?:boolean,includeFrontend?:boolean,validateBackend?:(value:unknown)=>Backend,validateFrontend:(value:unknown)=>Frontend}} options
 */
export async function probeScopedIdentityAccess({
  origin,
  fetchImpl = fetch,
  checkBoundary = false,
  includeBackend = true,
  includeFrontend = true,
  validateBackend,
  validateFrontend,
}) {
  const backend = includeBackend ? readLiveJson(IDENTITY_PROBE_PATHS.backend, origin, fetchImpl).then(validateBackend) : undefined;
  const deployed = includeFrontend ? readLiveJson(IDENTITY_PROBE_PATHS.frontend, origin, fetchImpl).then(validateFrontend) : undefined;
  const checks = [
    ...(backend ? [backend] : []),
    ...(deployed ? [deployed] : []),
    ...(checkBoundary
      ? [
          ...OWNER_SETUP_PATHS.map(path => assertAccessDenied(path, origin, fetchImpl)),
          ...APPLICATION_AUTHORIZED_PATHS.map(path => assertAnonymousNotServed(path, origin, fetchImpl)),
        ]
      : []),
  ];
  const results = await Promise.allSettled(checks);
  const errors = results
    .filter(result => result.status === 'rejected')
    .map(result => (result.reason instanceof Error ? result.reason.message : 'Probe failed'));
  if (errors.length) throw new Error(`Production deployment preflight failed:\n- ${errors.join('\n- ')}`);
  return { ...(backend ? { backend: await backend } : {}), ...(deployed ? { deployed: await deployed } : {}) };
}
