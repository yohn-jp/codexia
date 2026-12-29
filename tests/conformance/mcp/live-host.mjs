import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { delegationPreset } from '@codexia/contracts';
import { createServer } from '../../../packages/api/dist/server.js';
import { assertDisposableAuthFixtureDatabaseUrl } from '../../../packages/api/test/fixtures/better-auth-server.ts';
import { CoreStore } from '../../../packages/core/dist/index.js';
import { ModuleRuntime } from '../../../packages/module-runtime/dist/index.js';
import {
  createHostDatabasePool,
  createPostgresPersistence,
  initializeFreshPostgresSchema,
} from '../../../packages/persistence-postgres/dist/index.js';
import { startPublicHostForwarder } from '../../helpers/public-host-forwarder.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export async function startLiveHost(databaseUrl, tempRoot) {
  if (!databaseUrl) throw new Error('CODEXIA_MCP_CONFORMANCE_DATABASE_URL must name a dedicated disposable PostgreSQL database');
  if (process.env.CODEXIA_AUTH_TEST_DISPOSABLE !== '1')
    throw new Error('CODEXIA_AUTH_TEST_DISPOSABLE=1 is required before database writes');
  if (!/^\/codexia_perf_mcp_conformance(?:_[a-z0-9_]+)?$/u.test(URL.parse(databaseUrl)?.pathname ?? '')) {
    throw new Error('The database must be dedicated to MCP conformance');
  }
  assertDisposableAuthFixtureDatabaseUrl(databaseUrl);
  await initializeFreshPostgresSchema(databaseUrl);
  const persistence = createPostgresPersistence(databaseUrl);
  const hostDatabase = createHostDatabasePool(databaseUrl);
  let runtime;
  let server;
  let forwarder;
  try {
    const cacheDirectory = resolve(tempRoot, 'module-cache');
    const directory = resolve(root, 'modules/mcp');
    const metadata = JSON.parse(
      await (await import('node:fs/promises')).readFile(resolve(directory, 'package.json'), 'utf8'),
    ).codexiaModule;
    runtime = new ModuleRuntime({
      manifests: [metadata],
      enabled: ['mcp'],
      moduleDirectories: { mcp: directory },
      loaders: { mcp: async () => (await import(pathToFileURL(resolve(directory, metadata.serverEntry)).href)).createModule({}) },
      cacheDirectory,
      workerEntries: {},
    });
    const store = new CoreStore({ persistence });
    const project = { id: randomUUID(), title: 'MCP conformance isolated project' };
    const unassignedProject = { id: randomUUID(), title: 'MCP conformance unassigned project' };
    await persistence.transaction(async tx => {
      await tx.createProject(project);
      await tx.createProject(unassignedProject);
    });

    const issuer = 'https://mcp-conformance.codexia.test/api/auth';
    const resource = 'https://mcp-conformance.codexia.test/mcp';
    const mcpClientId = 'mcp-conformance-client';
    const iosClientId = 'mcp-conformance-ios';
    const tokenStates = new Map();
    const issue = async (clientId, scope, { expired = false } = {}) => {
      const token = randomBytes(32).toString('base64url');
      tokenStates.set(token, {
        active: true,
        iss: issuer,
        aud: resource,
        sub: 'owner',
        client_id: clientId,
        token_type: 'Bearer',
        scope,
        exp: expired ? Math.floor(Date.now() / 1000) - 30 : Math.floor(Date.now() / 1000) + 300,
      });
      return token;
    };
    const introspectAccessToken = async token => tokenStates.get(token) ?? { active: false };
    const verifier = { issuer, audience: resource, ownerSubject: 'owner', introspectAccessToken };
    const options = {
      store,
      persistence,
      hostDatabase,
      runtime,
      staticDir: resolve(root, 'app/dist'),
      profile: 'mcp-conformance-isolated',
      betterAuth: { issuer, audience: resource },
      oauthOwner: { ...verifier, requiredScopes: ['codexia:api'], allowedClientIds: [iosClientId] },
      oauthMcp: {
        ...verifier,
        ownerClientIds: [iosClientId],
        delegationsFor: async clientId => (clientId === mcpClientId ? { [project.id]: delegationPreset('propose') } : undefined),
      },
    };
    server = createServer(options);
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolveListen();
      });
    });
    const address = server.address();
    forwarder = await startPublicHostForwarder({ upstreamPort: address.port, publicAuthority: new URL(resource).host });
    const baseUrl = `http://${forwarder.authority}`;
    // Listening opens the socket; the first request waits for Fastify readiness.
    const readiness = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(60_000) }).catch(cause => {
      throw new Error('Live MCP fixture did not become ready', { cause });
    });
    await readiness.body?.cancel();
    if (!readiness.ok) throw new Error(`Live MCP fixture readiness returned HTTP ${readiness.status}`);
    const tokens = {
      full: await issue(mcpClientId, 'mcp:read mcp:compute mcp:propose'),
      read: await issue(mcpClientId, 'mcp:read'),
      owner: await issue(iosClientId, 'codexia:api'),
      expired: await issue(mcpClientId, 'mcp:read', { expired: true }),
      wrongScope: await issue(mcpClientId, 'codexia:api'),
    };
    return {
      baseUrl,
      projectId: project.id,
      unassignedProjectId: unassignedProject.id,
      tokens,
      async close() {
        forwarder.close();
        await new Promise((resolveClose, rejectClose) => server.close(error => (error ? rejectClose(error) : resolveClose())));
        await runtime.shutdown();
        await persistence.close();
        await hostDatabase.end();
      },
    };
  } catch (error) {
    forwarder?.close();
    if (server?.listening) await new Promise(resolveClose => server.close(() => resolveClose()));
    await runtime?.shutdown().catch(() => undefined);
    await persistence.close().catch(() => undefined);
    await hostDatabase.end().catch(() => undefined);
    throw error;
  }
}
