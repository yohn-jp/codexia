// API process for mcp-load.mjs: the full profile's real HTTP/OAuth admission, module runtime and PostgreSQL adapter.
// Only token introspection is synthetic, so the disposable fixture needs no authorization server or TLS.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { delegationPreset } from '@codexia/contracts';
import { withOAuthGrantMutationLock } from '../../packages/api/dist/better-auth/mutation-lock.js';
import { createServer } from '../../packages/api/dist/server.js';
import { CoreStore } from '../../packages/core/dist/index.js';
import { createHostDatabasePool, createPostgresPersistence } from '../../packages/persistence-postgres/dist/index.js';
import { startPublicHostForwarder } from '../../tests/helpers/public-host-forwarder.mjs';
import { databaseTarget } from './postgres-fixture.mjs';

const projectId = process.argv[2];
const databaseUrl = process.env.CODEXIA_TEST_DATABASE_URL;
databaseTarget(databaseUrl);
const profile = await import('../../profiles/full/generated/server.mjs');
const persistence = createPostgresPersistence({
  connectionString: databaseUrl,
  max: Number(process.env.CODEXIA_PERF_POOL_MAX ?? 10),
});
const hostDatabase = createHostDatabasePool(databaseUrl);
const cacheDirectory = await mkdtemp(join(tmpdir(), 'codexia-mcp-load-'));

const issuer = 'https://mcp-load.codexia.test/api/auth';
const resource = 'https://mcp-load.codexia.test/api';
const tokens = new Map();
function issue(clientId, scope) {
  const token = randomBytes(32).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
  tokens.set(token, { active: true, iss: issuer, aud: resource, sub: 'owner', client_id: clientId, token_type: 'Bearer', scope, exp });
  return token;
}
const verifier = {
  issuer,
  audience: resource,
  ownerSubject: 'owner',
  introspectAccessToken: async token => tokens.get(token) ?? { active: false },
};

const server = createServer({
  store: new CoreStore({ persistence }),
  persistence,
  hostDatabase,
  profile: 'full',
  runtimeOptions: {
    manifests: profile.moduleManifests,
    enabled: profile.moduleManifests.map(manifest => manifest.id),
    loaders: profile.moduleLoaders,
    moduleDirectories: profile.moduleDirectories,
    workerEntries: profile.moduleWorkerEntries,
    cacheDirectory,
  },
  staticDir: resolve('app/dist'),
  // Production serializes every MCP mutation on this lock (better-auth.ts withCoauthorGrant). Without it, parallel
  // proposals queue on the project row and overstate how long author saves wait. The fixture client holds no grant.
  betterAuth: {
    issuer,
    audience: resource,
    withCoauthorGrant: async (_clientId, _projectId, action) => withOAuthGrantMutationLock(issuer, () => action(undefined)),
  },
  oauthOwner: { ...verifier, requiredScopes: ['codexia:api'], allowedClientIds: ['mcp-load-owner'] },
  oauthMcp: {
    ...verifier,
    ownerClientIds: ['mcp-load-owner'],
    delegationsFor: async clientId => (clientId === 'mcp-load-client' ? { [projectId]: delegationPreset('propose') } : undefined),
  },
});
await new Promise((ready, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', ready);
});
const forwarder = await startPublicHostForwarder({ upstreamPort: server.address().port, publicAuthority: new URL(resource).host });
const origin = `http://${forwarder.authority}`;
const health = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(60_000) });
await health.body?.cancel();
if (!health.ok) throw new Error(`API readiness returned HTTP ${health.status}`);

process.on('message', async message => {
  if (message !== 'stop') return;
  forwarder.close();
  server.closeAllConnections();
  await new Promise(closed => server.close(closed));
  await persistence.close();
  await hostDatabase.end();
  await rm(cacheDirectory, { recursive: true, force: true });
  process.exit(0);
});
process.send({
  origin,
  mcpToken: issue('mcp-load-client', 'mcp:read mcp:compute mcp:propose'),
  ownerToken: issue('mcp-load-owner', 'codexia:api'),
});
