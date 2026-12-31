#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { operations } from '../../../app/src/generated/http/client.operations.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const YAML = createRequire(path.join(root, 'packages/http-contract/package.json'))('yaml');
const read = relative => readFile(path.join(root, relative), 'utf8');
const workerConfig = JSON.parse(await read('edge/frontend/wrangler.jsonc'));
const edgePackage = JSON.parse(await read('edge/frontend/package.json'));
const edgeLock = YAML.parse(await read('edge/frontend/pnpm-lock.yaml'));
const uiRoutes = JSON.parse(await read('deploy/cloudflare/ui-routes.json'));
const publicProtocolPaths = JSON.parse(await read('deploy/cloudflare/public-protocol-paths.json'));
const [
  staticHeaders,
  staticRedirects,
  apiSource,
  apiClient,
  apiQuadlet,
  databaseQuadlet,
  databaseNetwork,
  databaseVolume,
  connectorUnit,
  gateSocket,
  gateService,
  backendDockerfile,
] = await Promise.all([
  read('edge/frontend/static/_headers'),
  read('edge/frontend/static/_redirects'),
  read('packages/api/src/server.ts'),
  read('app/src/api-transport.ts'),
  read('deploy/quadlet/codexia-api.container'),
  read('deploy/quadlet/codexia-db.container'),
  read('deploy/quadlet/codexia-data.network'),
  read('deploy/quadlet/codexia-postgres.volume'),
  read('deploy/systemd/codexia-cloudflared.service'),
  read('deploy/systemd/codexia-api.socket'),
  read('deploy/systemd/codexia-api-gate.service'),
  read('Dockerfile.backend'),
]);
assert.equal(workerConfig.name, 'codexia-frontend');
const wranglerVersion = edgePackage.devDependencies.wrangler;
const lockedWrangler = edgeLock.importers?.['.']?.devDependencies?.wrangler;
assert.match(wranglerVersion, /^\d+\.\d+\.\d+$/u, 'Wrangler must have an exact version pin');
assert.equal(lockedWrangler?.specifier, wranglerVersion);
assert.equal(lockedWrangler?.version?.split('(', 1)[0], wranglerVersion, 'Wrangler lockfile resolution must match the manifest pin');
assert.match(edgeLock.packages?.[`wrangler@${wranglerVersion}`]?.resolution?.integrity ?? '', /^sha512-[A-Za-z0-9+/]+=*$/u);
assert.equal(workerConfig.$schema, './node_modules/wrangler/config-schema.json');
assert.equal(workerConfig.workers_dev, false, 'workers.dev must stay disabled');
assert.equal(workerConfig.preview_urls, false, 'Worker preview URLs must stay disabled');
assert.equal(workerConfig.assets.directory, '../../app/dist');
assert.equal(workerConfig.main, undefined, 'Static frontend must not execute Worker code');
assert.equal(workerConfig.assets.binding, undefined);
assert.equal(workerConfig.assets.run_worker_first, undefined);
assert.equal(workerConfig.assets.html_handling, 'none');
assert.equal(workerConfig.assets.not_found_handling, 'none');
assert.deepEqual(uiRoutes.routes, ['/*']);
assert.deepEqual(uiRoutes.originRoutes, ['/api*', '/health*', '/mcp*', '/.well-known/*']);
assert.equal(uiRoutes.apiPrefix, '/api/');
assert.match(staticHeaders, /script-src 'self';/u);
assert.match(
  staticHeaders,
  /style-src 'self' 'unsafe-inline' https:\/\/fonts\.googleapis\.com; font-src 'self' https:\/\/fonts\.gstatic\.com;/u,
);
assert.match(staticHeaders, /X-Frame-Options: DENY/u);
assert.match(staticHeaders, /X-Robots-Tag: noindex, nofollow/u);
assert.ok(staticRedirects.split('\n').includes('/ /index.html 200'));
assert.ok(staticRedirects.split('\n').every(line => !['/api', '/health', '/mcp', '/assets'].some(prefix => line.startsWith(prefix))));
assert.equal(operations.apiSessionGet.path, '/api/session', 'the UI API client must keep using same-origin API paths');
assert.doesNotMatch(apiClient, /VITE_API_URL/u, 'the frontend API origin is same-origin and must not be injected at build time');
assert.match(apiSource, /CODEXIA_CORS_ALLOWED_ORIGINS/u, 'cross-origin browser access must remain deploy-time opt-in');

assert.match(apiQuadlet, /^Image=CODEXIA_BACKEND_IMAGE$/mu);
assert.match(apiQuadlet, /^Secret=codexia-auth-database-url,type=env,target=CODEXIA_AUTH_DATABASE_URL$/mu);
assert.doesNotMatch(apiQuadlet, /CODEXIA_AUTH_TOKEN|codexia-auth-token/u);
assert.doesNotMatch(apiQuadlet, /GITHUB_TOKEN|github-token/u, 'PostgreSQL authoring does not mount Git credentials');
assert.match(apiQuadlet, /CODEXIA_DATABASE_PASSWORD_FILE=\/run\/secrets\/app-password/u);
assert.match(apiSource, /CODEXIA_DATABASE_URL is required for Codexia authoring/u, 'PostgreSQL startup is always required');
assert.match(apiQuadlet, /^Environment=CODEXIA_PROFILE=CODEXIA_BACKEND_PROFILE$/mu);
assert.match(apiQuadlet, /Requires=codexia-db\.service/u);
assert.match(apiQuadlet, /Network=codexia-data\.network/u);
assert.match(apiQuadlet, /HealthCmd=.*\/health\/ready/u);
assert.match(apiQuadlet, /Network=codexia\.network/u);
assert.doesNotMatch(apiQuadlet, /^PublishPort=/mu);
assert.doesNotMatch(apiQuadlet, /CODEXIA_TRUST_PROXY/u);
assert.ok(apiQuadlet.includes('Volume=/var/lib/codexia-origin:/run/codexia:rw'));
assert.ok(apiQuadlet.includes('Environment=CODEXIA_API_SOCKET=/run/codexia/api.sock'));
assert.match(connectorUnit, /^SupplementaryGroups=codexia-ingress$/mu);
assert.match(gateSocket, /^SocketGroup=codexia-ingress$/mu);
assert.match(gateSocket, /^SocketMode=0660$/mu);
assert.match(gateService, /^SupplementaryGroups=codexia-origin$/mu);
const databaseImageLines = databaseQuadlet.match(/^[\t ]*Image[\t ]*=.*$/gmu) ?? [];
assert.equal(databaseImageLines.length, 1, 'the database Quadlet must declare exactly one image');
const databaseImage = /^Image=(\S+)$/u.exec(databaseImageLines[0])?.[1];
assert.match(
  databaseImage ?? '',
  /^docker\.io\/library\/postgres:18\.[0-9]+-bookworm@sha256:[0-9a-f]{64}$/u,
  'the live database must use an immutable official PostgreSQL 18 image',
);
const dbBaseRuntime = await read('scripts/deployment/host/base-runtime.mjs');
const dbVerifier = await read('scripts/deployment/host/db-container.mjs');
assert.match(dbBaseRuntime, /codexia-db\.service/u);
assert.match(dbBaseRuntime, /systemctl.*--user/u);
assert.match(dbBaseRuntime, /convergeStateBackend\(/u, 'the base operation owns the State backend convergence');
assert.match(dbVerifier, /databaseImage\(`Image=\$\{image\}`\)/u, 'the shared database verifier must reject a noncanonical image pin');
assert.doesNotMatch(
  dbBaseRuntime + dbVerifier,
  /postgres(?::[0-9]+(?:\.[0-9]+)?-bookworm)?@sha256:[a-f0-9]{64}/u,
  'database admission must not copy the canonical image digest',
);
const backupHelper = await read('deploy/backup/backup.sh');
assert.doesNotMatch(
  backupHelper,
  /postgres(?::[0-9]+(?:\.[0-9]+)?-bookworm)?@sha256:[a-f0-9]{64}/u,
  'offline backup and isolated restore must not copy the canonical PostgreSQL image digest',
);
assert.match(
  backupHelper,
  /\.\.\/quadlet\/codexia-db\.container/u,
  'offline backup and isolated restore must resolve the PostgreSQL image from the canonical Quadlet',
);
assert.match(databaseQuadlet, /Network=codexia-data\.network/u);
assert.match(databaseQuadlet, /^Volume=codexia-postgres\.volume:\/var\/lib\/postgresql$/mu);
assert.match(databaseQuadlet, /POSTGRES_USER=codexia_admin/u);
assert.match(databaseQuadlet, /POSTGRES_PASSWORD_FILE=\/run\/secrets\/admin-password/u);
assert.match(
  databaseQuadlet,
  /\/etc\/codexia\/postgres\/010-create-app-role\.sh:\/docker-entrypoint-initdb\.d\/010-create-app-role\.sh:ro,Z/u,
);
assert.match(databaseQuadlet, /codexia-postgres-app-password/u);
assert.doesNotMatch(databaseQuadlet, /^PublishPort=/mu, 'PostgreSQL must not publish a host port');
assert.match(await read('deploy/postgres/010-create-app-role.sh'), /CREATE ROLE codexia LOGIN/u);
assert.match(await read('deploy/postgres/010-create-app-role.sh'), /ALTER DATABASE codexia OWNER TO codexia_owner/u);
assert.match(databaseQuadlet, /HealthCmd=pg_isready -U codexia -d codexia/u);
assert.match(databaseNetwork, /Internal=true/u, 'PostgreSQL must be isolated from the Tunnel network');
assert.match(databaseVolume, /VolumeName=codexia-postgres/u);
assert.match(connectorUnit, /^LoadCredential=cloudflared-token:\/etc\/codexia\/cloudflared\/tunnel\.token$/mu);
assert.match(
  connectorUnit,
  /^ExecStart=\/usr\/bin\/cloudflared tunnel --no-autoupdate --metrics 127\.0\.0\.1:2000 run --token-file=%d\/cloudflared-token$/mu,
);
assert.doesNotMatch(connectorUnit, /^\w*=.*codexia-(?:api|db)/mu, 'the host connector must remain independent of application services');
assert.deepEqual(gateSocket.match(/^Listen\w+=.*$/gmu), ['ListenStream=/run/codexia-ingress.sock']);
assert.match(gateSocket, /^Service=codexia-api-gate\.service$/mu);
assert.match(gateSocket, /^WantedBy=sockets\.target$/mu);
assert.match(gateService, /^ExecStart=\S*systemd-socket-proxyd --connections-max=256 \/var\/lib\/codexia-origin\/api\.sock$/mu);
assert.doesNotMatch(gateService, /^(?:Requires|Wants)=.*codexia-(?:api\.service|db|cloudflared)/mu);
assert.match(backendDockerfile, /--server-only/u);
assert.ok(uiRoutes.originRoutes.includes('/api*'));
assert.ok(uiRoutes.originRoutes.includes('/mcp*'));
assert.ok(uiRoutes.originRoutes.includes('/.well-known/*'));
const publicEndpointPaths = Object.fromEntries(Object.entries(publicProtocolPaths).map(([key, endpoint]) => [key, endpoint.path]));
assert.deepEqual(publicEndpointPaths, {
  mcp: '/mcp',
  protected_resource_metadata: '/.well-known/oauth-protected-resource/mcp',
  authorization_server_metadata: '/.well-known/oauth-authorization-server/api/auth',
  oauth_authorize: '/api/auth/oauth2/authorize',
  oauth_token: '/api/auth/oauth2/token',
  oauth_introspect: '/api/auth/oauth2/introspect',
  oauth_revoke: '/api/auth/oauth2/revoke',
  oauth_consent: '/api/auth/oauth2/consent',
  oauth_consent_context: '/api/auth/oauth2/consent-context',
  oauth_auth_methods: '/api/auth/codexia/auth-methods',
  auth_session: '/api/auth/get-session',
  passkey_authentication_options: '/api/auth/passkey/generate-authenticate-options',
  passkey_authentication_verify: '/api/auth/passkey/verify-authentication',
  sso_sign_in: '/api/auth/sign-in/sso',
  sso_callback: '/api/auth/sso/callback/codexia-owner-oidc',
  drive_sync_notifications: '/api/drive-sync/google/notifications',
  oauth_login_page: '/oauth/login',
  oauth_consent_page: '/oauth/consent',
  oauth_static_assets: '/oauth/assets/*',
  native_session: '/api/session',
  native_projects: '/api/projects',
  native_project_events: '/api/projects/events',
  native_project_modules: '/api/projects/*/modules',
  native_project_search: '/api/projects/*/search',
  native_project_action: '/api/projects/*/actions/*',
  native_persistence: '/api/v1/persistence/*',
  native_browser_version: '/api/browser/version',
});
// The HTTP contract owns the MCP route; the public contract may only publish a route it declares.
assert.ok(
  (await read('packages/http-contract/src/routes-core.tsp')).includes(`@route("${publicProtocolPaths.mcp.path}")`),
  'The published MCP path is not a declared HTTP route',
);
for (const endpoint of Object.values(publicProtocolPaths)) {
  assert.equal(typeof endpoint.name, 'string');
  assert.ok(endpoint.name.startsWith('Codexia '));
}
assert.ok(
  !Object.values(publicProtocolPaths).some(endpoint => endpoint.path === '/assets/*'),
  'the generic UI asset bundle is not a protocol path',
);
assert.ok(
  Object.values(publicProtocolPaths)
    .filter(endpoint => endpoint.path.startsWith('/oauth/'))
    .every(endpoint => !uiRoutes.originRoutes.some(route => endpoint.path.startsWith(route.replace(/\*$/u, '')))),
  'static OAuth pages and assets must continue to be served by the existing static Worker route',
);
assert.deepEqual(
  Object.values(publicProtocolPaths)
    .filter(endpoint => endpoint.path.startsWith('/api/auth/passkey/'))
    .map(endpoint => endpoint.path),
  ['/api/auth/passkey/generate-authenticate-options', '/api/auth/passkey/verify-authentication'],
  'only unauthenticated Passkey sign-in endpoints may be exposed',
);
assert.ok(
  !Object.values(publicProtocolPaths).some(endpoint =>
    /(?:registration|register|admin|provider|passkey\/(?:add|list|update|delete))/u.test(endpoint.path),
  ),
  'OAuth client registration, admin, provider management, and Passkey management are not published protocol paths',
);
const release = await read('.github/workflows/frontend-release.yml');
const preflight = await read('.github/workflows/production-preflight.yml');
assert.match(release, /needs: \[source, preflight, build\]/u);
assert.match(release, /workflow_run:[\s\S]*?types: \[completed\]/u);
assert.match(release, /source-gate\.mjs frontend/u);
assert.doesNotMatch(release, /timeout-minutes: 70/u, 'Frontend release must not reserve a runner while waiting for Verify');
const preflightJob = release.split('  preflight:\n')[1].split('  build:\n')[0];
assert.match(preflightJob, /environment: codexia-production/u);
assert.match(preflightJob, /verify-compatibility\.mjs preflight/u);
assert.doesNotMatch(
  preflightJob,
  /uses: \.\/\.github\/workflows\//u,
  'Production preflight must obtain secrets directly from the production environment',
);
assert.doesNotMatch(release + preflight, /CODEXIA_ACCESS_CLIENT/u, 'Production probes hold no Access credential');
assert.doesNotMatch(preflightJob, /CLOUDFLARE_API_TOKEN|wrangler deploy/u);
assert.match(preflight, /verify-compatibility\.mjs preflight/u);
assert.doesNotMatch(preflight, /CLOUDFLARE_API_TOKEN|wrangler deploy/u);

console.info('Deployment configuration is consistent: UI/API routes, same-origin auth, Worker assets, GHCR Quadlet and secret mounts.');
