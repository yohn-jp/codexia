import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { CODEXIA_OWNER_SCOPE, delegationPreset, registerChangeSet } from '@codexia/contracts';
import { CoreStore } from '@codexia/core';
import { declaredInput, defineModuleAction } from '@codexia/module-runtime/module-actions';
import type { ProjectId } from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { oauthGrantId } from '../src/auth-credentials.js';
import { withMemberMutationLock } from '../src/better-auth/mutation-lock.js';
import { createBetterAuthRuntime } from '../src/better-auth.js';
import { type MemberAccessStore, PostgresMemberAccessStore } from '../src/member-access.js';
import { recordOwnerPasskeySession } from '../src/owner-security.js';
import { createServer } from '../src/server.js';
import { assertDisposableAuthFixtureDatabaseUrl } from './fixtures/better-auth-server.js';
import { startOidcProvider } from './fixtures/oidc-provider.js';

const AUTH_SECRET = 'codexia-fixture-auth-secret-at-least-32-bytes-long';
const OWNER_ID = 'owner-1';
const MCP_CLIENT_ID = 'https://mcp-client.example.com/oauth/client.json';
const MCP_REDIRECT_URI = 'https://mcp-client.example.com/callback';

async function freePort(): Promise<number> {
  const probe = createHttpServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return address.port;
}

/** What the TLS terminator in front of the backend sends. `fetch` cannot set Host, so the request is made directly. */
function forward(
  backend: string,
  path: string,
  init: { method: string; headers: Record<string, string>; body?: string | undefined },
): Promise<Response> {
  const headers = { ...init.headers, host: 'codexia.test', 'x-forwarded-proto': 'https' };
  return new Promise((resolve, reject) => {
    const outgoing = request(new URL(path, backend), { method: init.method, headers }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', chunk => chunks.push(chunk as Buffer));
      incoming.on('error', reject);
      incoming.on('end', () => {
        const received = new Headers();
        for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
          received.append(incoming.rawHeaders[index] ?? '', incoming.rawHeaders[index + 1] ?? '');
        }
        const body = chunks.length ? Buffer.concat(chunks) : null;
        resolve(new Response(body, { status: incoming.statusCode ?? 500, headers: received }));
      });
    });
    outgoing.on('error', reject);
    outgoing.end(init.body);
  });
}

/** A browser-like cookie jar against the public origin. */
function browser(origin: string, backend: string) {
  const jar = new Map<string, string>();
  async function send(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { origin, ...init.headers };
    if (jar.size) headers.cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const target = new URL(path, origin);
    const response = await forward(backend, `${target.pathname}${target.search}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ''] = line.split(';', 1);
      const index = pair.indexOf('=');
      const value = pair.slice(index + 1);
      if (value) jar.set(pair.slice(0, index), value);
      else jar.delete(pair.slice(0, index));
    }
    return response;
  }
  return { send, jar };
}

async function expectStatus(response: Response, status: number): Promise<Record<string, never>> {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return (text ? JSON.parse(text) : {}) as Record<string, never>;
}

test('[TEST-AUTH-006-001] invited users are admitted once, start without permissions and lose access when suspended', {
  skip: !process.env.CODEXIA_AUTH_TEST_DATABASE_URL,
  timeout: 180_000,
}, async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL ?? '';
  assertDisposableAuthFixtureDatabaseUrl(databaseUrl);
  process.env.NODE_ENV = 'test';
  await initializeFreshPostgresSchema(databaseUrl);
  const hostDatabase = new Pool({ connectionString: databaseUrl });
  await hostDatabase.query('DROP SCHEMA IF EXISTS codexia_auth CASCADE; CREATE SCHEMA codexia_auth');
  await hostDatabase.query('DELETE FROM project_member; DELETE FROM member');
  const persistence = createPostgresPersistence(databaseUrl);
  const idp = await startOidcProvider();
  const port = await freePort();
  const origin = 'https://codexia.test';
  const backend = `http://127.0.0.1:${port}`;
  const accessStore = new PostgresMemberAccessStore(() => hostDatabase);
  // Lets a test act between the reads of one request.
  let afterRead: (userId: string) => void = () => {};
  const memberAccess: MemberAccessStore = {
    read: async userId => {
      const access = await accessStore.read(userId);
      afterRead(userId);
      return access;
    },
    list: () => accessStore.list(),
    assign: (userId, createProjects, projects) => accessStore.assign(userId, createProjects, projects),
    setActive: (userId, active) => accessStore.setActive(userId, active),
  };
  const config = {
    databaseUrl,
    publicOrigin: origin,
    authSecret: AUTH_SECRET,
    oauthIntrospectionClientId: 'unregistered',
    oauthIntrospectionClientSecret: 'unregistered-secret-at-least-16',
    ownerSubject: OWNER_ID,
    ownerClientIds: ['owner-client'],
    oidcAllowedOrigins: [idp.issuer],
    allowInsecureLoopbackForTests: true,
    memberAccess,
    fetchMetadataForTests: (async () =>
      Response.json({
        client_id: MCP_CLIENT_ID,
        client_name: 'Member MCP client',
        redirect_uris: [MCP_REDIRECT_URI],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: 'mcp:read mcp:compute mcp:propose offline_access',
      })) satisfies typeof fetch,
    existingProjectIds: (ids: readonly string[]) =>
      persistence.read(async reader => {
        assert.ok(reader.listProjectPage);
        return (await reader.listProjectPage(ids.length, undefined, ids as ProjectId[])).map(project => project.id);
      }),
  };
  // The introspection client is registered first, because the serving runtime is configured with its credentials.
  const registrar = createBetterAuthRuntime(config);
  const registry = await registrar.auth.$context;
  await registry.runMigrations();
  await registry.adapter.create({
    model: 'user',
    forceAllowId: true,
    data: { id: OWNER_ID, name: 'Owner', email: 'owner@example.test', emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
  });
  const session = await registry.internalAdapter.createSession(OWNER_ID);
  const signature = createHmac('sha256', AUTH_SECRET).update(session.token).digest('base64');
  const ownerCookie = encodeURIComponent(`${session.token}.${signature}`);
  const introspector = await registrar.auth.api.adminCreateOAuthClient({
    headers: new Headers({ cookie: `${registry.authCookies.sessionToken.name}=${ownerCookie}` }),
    body: {
      client_name: 'Introspection',
      redirect_uris: [`${origin}/oauth/introspection`],
      scope: CODEXIA_OWNER_SCOPE,
      resources: [registrar.audience, registrar.mcpResource],
      token_endpoint_auth_method: 'client_secret_post',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      require_pkce: true,
    },
  });
  await registrar.pool.end();
  const runtime = createBetterAuthRuntime({
    ...config,
    oauthIntrospectionClientId: introspector.client_id,
    oauthIntrospectionClientSecret: introspector.client_secret ?? '',
  });
  const context = await runtime.auth.$context;
  const mcpSource = await import(new URL('../../../modules/mcp/src/index.ts', import.meta.url).href);
  // A settings change from a module; the shipped one that has it pulls packages this lane does not install.
  const settingsManifest = {
    id: 'semantic',
    version: '1.0.0',
    contractVersion: 1,
    dependencies: [],
    provides: [],
    requires: [],
    serverEntry: './dist/index.js',
    statePaths: ['meta/scriptorium/modules/semantic'],
    locality: 'local',
  } as const;
  const settingsAction = defineModuleAction(
    'semantic.settings.update',
    'propose',
    declaredInput(z.object({ rerankerEnabled: z.boolean() })),
    async (input, actionContext) => {
      const changeSet = await registerChangeSet(
        actionContext,
        {
          operations: [
            {
              type: 'module.artifact.save',
              effect: 'project-settings',
              path: 'meta/scriptorium/modules/semantic/settings.json',
              content: `${JSON.stringify(input)}\n`,
            },
          ],
        },
        actionContext.signal,
      );
      return { ok: true, snapshot: actionContext.reader.snapshot, data: { changeSet } };
    },
  );
  let jobGate: Promise<void> | undefined;
  let releaseJob = () => {};
  let markJobStarted = () => {};
  const delayedSettingsAction = {
    ...settingsAction,
    id: 'semantic.settings.delayed',
    job: { type: 'zukan-proposal' },
    async invoke(...args: Parameters<typeof settingsAction.invoke>) {
      assert.ok(jobGate);
      markJobStarted();
      await jobGate;
      return settingsAction.invoke(...args);
    },
  };
  t.after(() => releaseJob());
  const moduleCache = await mkdtemp(joinPath(tmpdir(), 'codexia-members-mcp-'));
  const server = createServer({
    profile: 'core',
    runtimeOptions: {
      // Only the settings action is exercised, so the search dependencies stay out.
      manifests: [mcpSource.mcpManifest as never, settingsManifest as never],
      enabled: ['mcp', 'semantic'],
      loaders: {
        mcp: mcpSource.createModule as never,
        semantic: (() => ({
          manifest: settingsManifest,
          actions: [settingsAction, delayedSettingsAction],
          ui: [],
          dispose: async () => {},
        })) as never,
      },
      cacheDirectory: moduleCache,
    },
    store: new CoreStore({ persistence }),
    persistence,
    staticDir: process.cwd(),
    hostDatabase,
    betterAuth: runtime,
    memberAccess,
    trustProxy: true,
    oauthOwner: {
      issuer: runtime.issuer,
      audience: runtime.audience,
      ownerSubject: OWNER_ID,
      requiredScopes: [CODEXIA_OWNER_SCOPE],
      allowedClientIds: ['owner-client'],
      introspectAccessToken: runtime.introspectAccessToken,
    },
    oauthMcp: {
      issuer: runtime.issuer,
      audience: runtime.mcpResource,
      ownerSubject: OWNER_ID,
      ownerClientIds: ['owner-client'],
      delegationsFor: runtime.mcpClientDelegations,
      isActiveMember: runtime.isActiveMember,
      introspectAccessToken: runtime.introspectAccessToken,
    },
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await runtime.pool.end();
    await persistence.close();
    await hostDatabase.end();
    await idp.close();
    await rm(moduleCache, { recursive: true, force: true });
  });

  const owner = browser(origin, backend);
  owner.jar.set(context.authCookies.sessionToken.name, ownerCookie);

  /** Follows the provider redirect back to the registered callback in the same browser. */
  async function callback(authorizationUrl: string, client: ReturnType<typeof browser>): Promise<Response> {
    const provider = await fetch(authorizationUrl, { redirect: 'manual' });
    const location = provider.headers.get('location');
    assert.ok(location, `provider refused: ${provider.status}`);
    return client.send(location);
  }

  const oidc = '/api/auth/codexia/owner-security/oidc';
  const command = async (name: string, extra: Record<string, unknown> = {}) => {
    const { revision } = await expectStatus(await owner.send(oidc), 200);
    return owner.send(`${oidc}/${name}`, { body: { operationId: randomUUID(), revision, ...extra } });
  };
  await expectStatus(
    await command('stage', { issuer: idp.issuer, clientId: 'managed-client', clientSecret: 'managed-client-secret-value' }),
    200,
  );
  const link = await expectStatus(await command('link'), 200);
  await callback(link.url as unknown as string, owner);
  await expectStatus(await command('activate'), 200);

  const members = '/api/auth/codexia/owner-security/members';
  const invite = async (target: Record<string, unknown>) => {
    const created = (await expectStatus(await owner.send(`${members}/invite`, { body: target }), 200)) as unknown as {
      invitationId: string;
      url: string;
    };
    const token = new URL(created.url).hash.replace('#invitation=', '');
    return { invitationId: created.invitationId, token };
  };
  const start = (client: ReturnType<typeof browser>, token: string) =>
    client.send('/api/auth/codexia/invitation/start', { body: { token } });
  const join = async (token: string) => {
    const client = browser(origin, backend);
    const started = (await expectStatus(await start(client, token), 200)) as unknown as { url: string };
    const finished = await callback(started.url, client);
    return { client, location: finished.headers.get('location') ?? '' };
  };
  const signIn = async () => {
    const client = browser(origin, backend);
    const response = await client.send('/api/auth/sign-in/sso', {
      body: { providerId: 'codexia-owner-oidc', callbackURL: `${origin}/` },
    });
    const started = (await expectStatus(response, 200)) as unknown as { url: string };
    await callback(started.url, client);
    return client;
  };
  const userCount = () => context.adapter.count({ model: 'user' });
  /** Authorization code with PKCE, consented by the browser's own session. */
  async function prepareMcpCode(client: ReturnType<typeof browser>, scope = 'mcp:read offline_access'): Promise<() => Promise<Response>> {
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: MCP_CLIENT_ID,
      redirect_uri: MCP_REDIRECT_URI,
      scope,
      state: randomUUID(),
      prompt: 'consent',
      resource: runtime.mcpResource,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    const issuerPath = new URL(runtime.issuer).pathname;
    const pending = (await expectStatus(
      await client.send(`${issuerPath}/oauth2/authorize?${query}`, { headers: { accept: 'application/json' } }),
      200,
    )) as unknown as { url: string };
    const consented = (await expectStatus(
      await client.send(`${issuerPath}/oauth2/consent`, {
        body: { accept: true, oauth_query: new URL(pending.url, origin).searchParams.toString() },
      }),
      200,
    )) as unknown as { url: string };
    return () =>
      forward(backend, `${issuerPath}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: MCP_CLIENT_ID,
          code: new URL(consented.url, origin).searchParams.get('code') ?? '',
          redirect_uri: MCP_REDIRECT_URI,
          code_verifier: verifier,
          resource: runtime.mcpResource,
        }).toString(),
      });
  }
  async function authorizeMcp(client: ReturnType<typeof browser>, scope = 'mcp:read offline_access'): Promise<string> {
    const exchange = await prepareMcpCode(client, scope);
    return ((await expectStatus(await exchange(), 200)) as unknown as { access_token: string }).access_token;
  }

  // An identity nobody invited gets no user.
  idp.subject = 'stranger';
  idp.email = 'stranger@example.test';
  const stranger = await signIn();
  assert.equal((await stranger.send('/api/session')).status, 401);
  assert.equal(await userCount(), 1);

  // A revoked, an expired and an unverified-email invitation admit nobody.
  const revoked = await invite({ subject: 'member-a' });
  await expectStatus(await owner.send(`${members}/invitation-revoke`, { body: { invitationId: revoked.invitationId } }), 200);
  assert.notEqual((await start(browser(origin, backend), revoked.token)).status, 200);
  const expired = await invite({ subject: 'member-a' });
  await hostDatabase.query(`UPDATE codexia_auth.member_invitation SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
    expired.invitationId,
  ]);
  assert.notEqual((await start(browser(origin, backend), expired.token)).status, 200);
  const byEmail = await invite({ email: 'member-b@example.test' });
  idp.subject = 'member-b';
  idp.email = 'member-b@example.test';
  idp.emailVerified = false;
  await join(byEmail.token);
  assert.equal(await userCount(), 1);
  idp.emailVerified = true;

  // An ID token for another audience or issuer, or signed by an unknown key, admits nobody.
  for (const tamper of [{ audienceOverride: 'other-client' }, { issuerOverride: `${idp.issuer}/other` }, { foreignKey: true }]) {
    Object.assign(idp, tamper);
    await join(byEmail.token).catch(() => undefined);
    Object.assign(idp, { audienceOverride: undefined, issuerOverride: undefined, foreignKey: false });
    assert.equal(await userCount(), 1, JSON.stringify(tamper));
  }

  // The invited subject joins once, and the token cannot admit another identity afterwards.
  const forA = await invite({ subject: 'member-a' });
  idp.subject = 'someone-else';
  idp.email = 'else@example.test';
  await join(forA.token);
  assert.equal(await userCount(), 1);
  idp.subject = 'member-a';
  idp.email = 'member-a@example.test';
  const a = (await join(forA.token)).client;
  assert.equal(await userCount(), 2);
  assert.notEqual((await start(browser(origin, backend), forA.token)).status, 200);
  idp.subject = 'member-b';
  idp.email = 'member-b@example.test';
  const b = (await join(byEmail.token)).client;
  assert.equal(await userCount(), 3);

  const sessionOf = async (client: ReturnType<typeof browser>) => {
    const session = (await expectStatus(await client.send('/api/session'), 200)) as unknown as {
      userId: string;
      principal: { role: string; createProjects: boolean; projects: unknown[] };
    };
    assert.equal(session.principal.role, 'member');
    return { userId: session.userId, ...session.principal };
  };
  const joinedA = await sessionOf(a);
  const joinedB = await sessionOf(b);
  assert.deepEqual([joinedA.createProjects, joinedA.projects], [false, []]);

  // Without permissions nothing is listed, reachable by ID, creatable or administrable.
  const projects = '/api/v1/persistence/projects';
  const workA = await persistence.transaction(tx => tx.createProject({ title: 'Work A' }));
  const workB = await persistence.transaction(tx => tx.createProject({ title: 'Work B' }));
  const listed = async (client: ReturnType<typeof browser>) =>
    ((await expectStatus(await client.send(projects), 200)) as unknown as { projects: { id: ProjectId }[] }).projects.map(item => item.id);
  assert.deepEqual(await listed(a), []);
  assert.equal((await a.send(`${projects}/${workA.id}/documents`)).status, 404);
  assert.equal((await a.send(projects, { body: { title: 'Mine', settings: {} } })).status, 403);
  assert.equal((await a.send(members)).status, 403);
  assert.equal((await a.send(oidc)).status, 403);

  const grant = (userId: string, projectId: string, permissions: string[], createProjects = false) =>
    owner.send(`${members}/access`, { body: { userId, createProjects, projects: [{ projectId, permissions }] } });
  const createDocument = (client: ReturnType<typeof browser>, projectId: string) =>
    client.send(`${projects}/${projectId}/documents`, {
      body: { kind: 'scene', title: 'Scene', orderKey: '0001', markdown: 'text' },
      headers: { 'idempotency-key': `member-${randomUUID()}` },
    });
  await expectStatus(await grant(joinedA.userId, workA.id, ['read']), 200);
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write']), 200);
  assert.deepEqual(await listed(a), [workA.id]);
  assert.deepEqual(await listed(b), [workB.id]);
  assert.equal((await createDocument(a, workA.id)).status, 403);
  assert.equal((await createDocument(a, workB.id)).status, 404);
  await expectStatus(await createDocument(b, workB.id), 201);
  await expectStatus(await grant(joinedA.userId, workA.id, ['read', 'write']), 200);
  await expectStatus(await createDocument(a, workA.id), 201);

  // Creating a work needs its own permission and assigns the creator.
  await expectStatus(await grant(joinedA.userId, workA.id, ['read'], true), 200);
  const own = (await expectStatus(await a.send(projects, { body: { title: 'Mine', settings: {} } }), 201)) as unknown as {
    project: { id: ProjectId };
  };
  assert.deepEqual(new Set(await listed(a)), new Set([workA.id, own.project.id]));
  assert.deepEqual(await listed(b), [workB.id]);

  // A member's external AI reaches only what both the member and its own delegation allow.
  // OIDC linking replaced the initial Owner session. Model a new Passkey authentication for MCP management.
  const passkeySession = await context.internalAdapter.createSession(OWNER_ID);
  await recordOwnerPasskeySession(context.internalAdapter, passkeySession);
  const passkeySignature = createHmac('sha256', AUTH_SECRET).update(passkeySession.token).digest('base64');
  owner.jar.clear();
  owner.jar.set(context.authCookies.sessionToken.name, encodeURIComponent(`${passkeySession.token}.${passkeySignature}`));
  const mcpClients = '/api/auth/codexia/owner-security/mcp-clients';
  const { revision } = (await expectStatus(await owner.send(mcpClients), 200)) as unknown as { revision: number };
  await expectStatus(
    await owner.send(`${mcpClients}/set`, {
      body: { clientId: MCP_CLIENT_ID, delegations: { [workA.id]: delegationPreset('propose') }, revision },
    }),
    200,
  );
  const delegation = '/api/auth/codexia/member/mcp-clients';
  assert.equal(
    (await b.send(`${delegation}/set`, { body: { clientId: MCP_CLIENT_ID, delegations: { [workA.id]: delegationPreset('read') } } }))
      .status,
    400,
  );
  await expectStatus(
    await b.send(`${delegation}/set`, { body: { clientId: MCP_CLIENT_ID, delegations: { [workB.id]: delegationPreset('read') } } }),
    200,
  );
  const token = await authorizeMcp(b);
  const mcpProjects = async () => {
    const response = await forward(backend, '/api/projects', { method: 'GET', headers: { authorization: `Bearer ${token}` } });
    const body = (await response.json()) as { projects?: { id: string }[] };
    return { status: response.status, ids: body.projects?.map(project => project.id) };
  };
  assert.deepEqual(await mcpProjects(), { status: 200, ids: [workB.id] });
  await expectStatus(await grant(joinedB.userId, workA.id, ['read']), 200);
  assert.notEqual((await mcpProjects()).status, 200, 'losing the assignment ends the delegated access');
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write']), 200);
  assert.equal((await mcpProjects()).status, 401, 'restoring a removed assignment must not revive the old token');
  // Removing a registered client ends everyone's grant, without affecting another client or a human session.
  const otherClient = 'https://mcp-client.example.com/oauth/other-client.json';
  const ownerRevision = async () => ((await expectStatus(await owner.send(mcpClients), 200)) as unknown as { revision: number }).revision;
  await expectStatus(
    await owner.send(`${mcpClients}/set`, {
      body: { clientId: otherClient, delegations: { [workA.id]: delegationPreset('read') }, revision: await ownerRevision() },
    }),
    200,
  );
  const assignClient = (client: ReturnType<typeof browser>, clientId: string, projectId: string) =>
    client.send(`${delegation}/set`, { body: { clientId, delegations: { [projectId]: delegationPreset('read') } } });
  await expectStatus(await assignClient(a, MCP_CLIENT_ID, workA.id), 200);
  await expectStatus(await assignClient(a, otherClient, workA.id), 200);
  const staleCode = await prepareMcpCode(b);
  const codeRows = await hostDatabase.query<{ id: string; value: string }>(
    `SELECT id, value FROM codexia_auth.verification WHERE value LIKE '{"type":"authorization_code",%'`,
  );
  const codeRow = codeRows.rows.find(row => JSON.parse(row.value).userId === joinedB.userId);
  assert.ok(codeRow);
  const { type, ...codeValue } = JSON.parse(codeRow.value);
  await hostDatabase.query('UPDATE codexia_auth.verification SET value=$2 WHERE id=$1', [
    codeRow.id,
    JSON.stringify({ ...codeValue, type }, null, 2),
  ]);
  const revocations: string[] = [];
  const unsubscribe = runtime.subscribeCredentialRevocations(revocation => {
    if (revocation.kind === 'oauth-grant') revocations.push(revocation.oauthGrantId);
  });
  await expectStatus(await owner.send(`${mcpClients}/remove`, { body: { clientId: MCP_CLIENT_ID, revision: await ownerRevision() } }), 200);
  unsubscribe();
  const clientsOf = async (client: ReturnType<typeof browser>) =>
    ((await expectStatus(await client.send(delegation), 200)) as unknown as { clients: { clientId: string }[] }).clients.map(
      item => item.clientId,
    );
  assert.deepEqual(await clientsOf(a), [otherClient]);
  assert.deepEqual(await clientsOf(b), []);
  assert.deepEqual(
    new Set(revocations),
    new Set([OWNER_ID, joinedA.userId, joinedB.userId].map(userId => oauthGrantId(runtime.issuer, userId, MCP_CLIENT_ID))),
  );
  await sessionOf(a);
  await sessionOf(b);
  await expectStatus(
    await owner.send(`${mcpClients}/set`, {
      body: { clientId: MCP_CLIENT_ID, delegations: { [workA.id]: delegationPreset('propose') }, revision: await ownerRevision() },
    }),
    200,
  );
  assert.deepEqual(await clientsOf(a), [otherClient]);
  assert.deepEqual(await clientsOf(b), []);
  assert.notEqual((await staleCode()).status, 200, 'a code issued before withdrawal must not be redeemable after re-registration');
  await expectStatus(await assignClient(b, MCP_CLIENT_ID, workB.id), 200);
  const renewed = await authorizeMcp(b);
  assert.equal((await forward(backend, '/api/projects', { method: 'GET', headers: { authorization: `Bearer ${renewed}` } })).status, 200);

  // Effects that exceed the granted operations are refused, including those reached through a wider route.
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'approve']), 200);
  const scratch = await b.send(`/api/projects/${workB.id}/scratch`, {
    body: { text: 'note' },
    headers: { 'idempotency-key': `member-${randomUUID()}` },
  });
  assert.equal(scratch.status, 403);
  assert.equal((await b.send(`${projects}/${workB.id}/archive`)).status, 403);
  const { version: projectVersion } = (await persistence.read(reader => reader.getProject(workB.id))) as unknown as { version: number };
  const hidden = await new CoreStore({ persistence }).proposePublishingSnapshotRecord(
    workB.id,
    { projectId: workB.id, projectVersion },
    { key: 'share-grants', value: { version: 1, grants: [] }, expectedVersion: null, idempotencyKey: randomUUID() },
    'owner',
  );
  const feed = (await expectStatus(await b.send(`${projects}/${workB.id}/review-feed`), 200)) as unknown as { items: { id: string }[] };
  assert.deepEqual(
    feed.items.filter(item => item.id === hidden.id),
    [],
  );
  const ownerFeed = (await expectStatus(await owner.send(`${projects}/${workB.id}/review-feed`), 200)) as unknown as {
    items: { id: string }[];
  };
  assert.ok(ownerFeed.items.some(item => item.id === hidden.id));
  await expectStatus(await a.send(`${projects}/${workB.id}/review-feed`), 404);
  const decided = await b.send(`${projects}/${workB.id}/changesets/${hidden.id}/approve`, { body: { expectedVersion: 1 } });
  assert.equal(decided.status, 404);

  // A member's external AI proposes and co-authors through MCP, within what the member holds at the moment of change.
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write', 'propose', 'approve']), 200);
  const delegate = async (coauthorProjectIds: string[], manage = false) => {
    const grant = delegationPreset(coauthorProjectIds.length ? 'apply' : 'propose');
    if (!manage) grant.effects['project-settings'] = 'propose';
    await expectStatus(
      await b.send(`${delegation}/set`, {
        body: { clientId: MCP_CLIENT_ID, delegations: { [workB.id]: grant } },
      }),
      200,
    );
    return authorizeMcp(b, 'mcp:read mcp:propose offline_access');
  };
  const invokeAction = async (accessToken: string, actionId: string, input: object) => {
    const response = await forward(backend, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'invoke_action',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'invoke_action',
          arguments: { action_id: actionId, input },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'members-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const text = await response.text();
    return { status: response.status, text };
  };
  const saveExpression = (accessToken: string, expression: string) =>
    invokeAction(accessToken, 'core.vocabulary.save', { expression, idempotencyKey: randomUUID() });
  const allChangeSets = async () =>
    (await hostDatabase.query('SELECT status FROM change_set WHERE project_id = $1 ORDER BY created_at, id', [workB.id])).rows.map(
      row => row.status as string,
    );
  const earlier = (await allChangeSets()).length;
  const changeSets = async () => (await allChangeSets()).slice(earlier);

  const proposing = await delegate([]);
  const proposedOverMcp = await saveExpression(proposing, 'proposed expression');
  assert.equal(proposedOverMcp.status, 200, proposedOverMcp.text);
  assert.deepEqual(await changeSets(), ['proposed'], proposedOverMcp.text);
  const coauthoring = await delegate([workB.id]);
  assert.equal((await saveExpression(proposing, 'ended with its consent')).status, 401);
  const coauthored = await saveExpression(coauthoring, 'coauthored expression');
  assert.deepEqual(await changeSets(), ['proposed', 'applied'], coauthored.text);
  const coauthoredId = (
    await hostDatabase.query<{ id: string }>(
      "SELECT id FROM change_set WHERE project_id=$1 AND status='applied' ORDER BY created_at DESC LIMIT 1",
      [workB.id],
    )
  ).rows[0]?.id;
  assert.ok(coauthoredId);
  // A member cookie is not the OAuth client, even for the same person and a shared work.
  const memberDetail = await expectStatus(await b.send(`${projects}/${workB.id}/changesets/${coauthoredId}`), 200);
  assert.ok(!Object.hasOwn(memberDetail, 'receipt'));
  const privateKeys = /"(?:grantRevision|subject|approvedBy|authorId)"/u;
  assert.doesNotMatch(JSON.stringify(memberDetail), privateKeys);
  const memberFeed = (await expectStatus(await b.send(`${projects}/${workB.id}/review-feed`), 200)) as unknown as {
    items: { id: string; changeSet?: Record<string, unknown>; receipt?: unknown }[];
  };
  const memberRow = memberFeed.items.find(item => item.id === coauthoredId);
  assert.ok(memberRow?.changeSet);
  assert.equal(memberRow.receipt, null);
  assert.ok(!Object.hasOwn(memberRow.changeSet, 'authorId'));
  assert.ok(!Object.hasOwn(memberRow.changeSet, 'approvedBy'));
  assert.ok(!memberFeed.items.some(item => item.id === hidden.id));
  const ownerDetail = await expectStatus(await owner.send(`${projects}/${workB.id}/changesets/${coauthoredId}`), 200);
  assert.match(JSON.stringify(ownerDetail), /"grantRevision"/u);

  // A settings change stays a proposal without `manage`, even for a co-authoring client.
  const settingsStates = async () =>
    (
      await hostDatabase.query(
        `SELECT status FROM change_set WHERE project_id = $1 AND operations @> '[{"type":"module.artifact.save"}]'`,
        [workB.id],
      )
    ).rows
      .map(row => row.status as string)
      .sort();
  const reranker = await invokeAction(coauthoring, 'semantic.settings.update', { rerankerEnabled: true });
  assert.deepEqual(await settingsStates(), ['proposed'], reranker.text);
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write', 'propose', 'approve', 'manage']), 200);
  await invokeAction(await delegate([workB.id], true), 'semantic.settings.update', { rerankerEnabled: false });
  assert.deepEqual(await settingsStates(), ['applied', 'proposed']);
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write', 'propose', 'approve']), 200);
  const coauthoringAgain = await delegate([workB.id]);

  // The permission is withdrawn after the request was admitted and before it changes anything.
  const withdrawDuringRequest = async (kept: string[], send: () => Promise<{ status: number; text: string }>) => {
    let reads = 0;
    afterRead = userId => {
      if (userId === joinedB.userId) reads += 1;
    };
    /** Holds the member lock, runs the request up to it and returns how many reads that took. */
    const whileQueued = async (change: () => Promise<unknown>) => {
      let pending: Promise<{ status: number; text: string }> | undefined;
      await withMemberMutationLock(joinedB.userId, async () => {
        reads = 0;
        pending = send();
        // The request has reached the lock once it stops reading the assignment.
        for (let seen = -1; seen !== reads || reads === 0; ) {
          seen = reads;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        await change();
      });
      assert.ok(pending);
      return pending;
    };
    const result = await whileQueued(() =>
      hostDatabase.query('UPDATE project_member SET permissions = $3 WHERE project_id = $1 AND user_id = $2', [
        workB.id,
        joinedB.userId,
        kept,
      ]),
    );
    afterRead = () => {};
    return result;
  };
  const beforeRace = (await changeSets()).length;
  const raced = await withdrawDuringRequest(['read', 'write', 'approve'], () => saveExpression(coauthoringAgain, 'raced expression'));
  assert.match(raced.text, /MEMBER_OPERATION_DENIED|not permitted|isError/u);
  assert.equal((await changeSets()).length, beforeRace, 'the request admitted before the withdrawal changed nothing');
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write', 'propose', 'approve']), 200);

  // A domain job continues after the HTTP 202 response and must recheck the
  // member's current assignment at proposal registration, not at acceptance.
  for (const withdraw of [false, true]) {
    jobGate = new Promise<void>(resolve => {
      releaseJob = resolve;
    });
    const jobStarted = new Promise<void>(resolve => {
      markJobStarted = resolve;
    });
    const before = await allChangeSets();
    const accepted = await b.send(`/api/projects/${workB.id}/actions/semantic.settings.delayed`, {
      headers: { Prefer: 'respond-async' },
      body: { input: { rerankerEnabled: true } },
    });
    const { id: jobId } = (await expectStatus(accepted, 202)) as unknown as { id: string };
    assert.ok(jobId);
    assert.equal(accepted.headers.get('preference-applied'), 'respond-async');
    await jobStarted;
    assert.equal((await expectStatus(await b.send(`/api/jobs/${jobId}`), 200)).status, 'running');
    await expectStatus(await a.send(`/api/jobs/${jobId}`), 404);
    if (withdraw) await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write', 'approve']), 200);
    releaseJob();
    let completed: { status: string; errorCode?: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = (await expectStatus(await owner.send(`/api/jobs/${jobId}`), 200)) as unknown as { status: string; errorCode?: string };
      if (job.status === 'done' || job.status === 'error') {
        completed = job;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(completed);
    if (withdraw) {
      assert.equal(completed.status, 'error');
      assert.equal(completed.errorCode, 'MEMBER_OPERATION_DENIED');
      assert.deepEqual(await allChangeSets(), before);
    } else {
      assert.equal(completed.status, 'done');
      assert.deepEqual(await allChangeSets(), [...before, 'proposed']);
    }
  }
  await expectStatus(await grant(joinedB.userId, workB.id, ['read', 'write', 'propose', 'approve']), 200);

  // The audit identifies the member to the owner; an assigned reader cannot read private attribution.
  await expectStatus(await b.send(`${projects}/${workB.id}/audit`), 403);
  const auditEntries = (await expectStatus(await owner.send(`${projects}/${workB.id}/audit`), 200)) as unknown as {
    entries: { actorMember?: boolean; actorId: string | null }[];
  };
  assert.ok(auditEntries.entries.some(entry => entry.actorMember === true && entry.actorId === joinedB.userId));

  // Suspension ends the delegated access, and enabling the account does not bring it back.
  const delegated = await delegate([workB.id]);
  for (const active of [false, true]) {
    await expectStatus(await owner.send(`${members}/status`, { body: { userId: joinedB.userId, active } }), 200);
    assert.equal((await saveExpression(delegated, 'after suspension')).status, 401);
    assert.equal((await b.send('/api/session')).status, 401);
  }
  idp.subject = 'member-b';
  idp.email = 'member-b@example.test';
  const returned = await signIn();
  await expectStatus(await returned.send('/api/session'), 200);

  // A subject invitation needs an email claim, but not a verified one; without it nothing is consumed.
  const forD = await invite({ subject: 'member-d' });
  idp.subject = 'member-d';
  idp.email = undefined;
  await join(forD.token);
  assert.equal(await userCount(), 3);
  idp.email = 'member-d@example.test';
  idp.emailVerified = false;
  await join(forD.token);
  assert.equal(await userCount(), 4);
  idp.emailVerified = true;

  // Two invitations for one identity, completed at the same time, still produce one user.
  const twice = [await invite({ subject: 'member-c' }), await invite({ subject: 'member-c' })];
  idp.subject = 'member-c';
  idp.email = 'member-c@example.test';
  await Promise.all(twice.map(({ token: invitation }) => join(invitation)));
  assert.equal(await userCount(), 5);

  // Suspension ends the existing session at once, and signing in again does not revive the account.
  await expectStatus(await owner.send(`${members}/status`, { body: { userId: joinedA.userId, active: false } }), 200);
  assert.equal((await a.send('/api/session')).status, 401);
  idp.subject = 'member-a';
  idp.email = 'member-a@example.test';
  assert.equal((await (await signIn()).send('/api/session')).status, 401);
  assert.equal((await returned.send('/api/session')).status, 200);
  assert.equal(await userCount(), 5);
  idp.subject = 'member-b';
  idp.email = 'member-b@example.test';
  const b2 = await signIn();
  await expectStatus(await b2.send('/api/session'), 200);

  // A session ended while a change waits for the member lock stops that change, and a token revocation answers only
  // once the change under way has finished.
  const documentCount = async () =>
    (await hostDatabase.query('SELECT count(*)::int AS count FROM document WHERE project_id = $1', [workB.id])).rows[0].count as number;
  const beforeSessionRace = await documentCount();
  const settle = () => new Promise(resolve => setTimeout(resolve, 1000));
  let ended: Promise<Response> | undefined;
  let waiting: Promise<Response> | undefined;
  let revoked_: Promise<Response> | undefined;
  let answered = false;
  await withMemberMutationLock(joinedB.userId, async () => {
    ended = owner.send(`${members}/revoke-sessions`, { body: { userId: joinedB.userId } });
    await settle();
    waiting = createDocument(b2, workB.id);
    revoked_ = forward(backend, `${new URL(runtime.issuer).pathname}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: MCP_CLIENT_ID, token: 'unknown-token' }).toString(),
    }).finally(() => {
      answered = true;
    });
    await settle();
    assert.equal(answered, false);
  });
  assert.ok(ended && waiting && revoked_);
  await expectStatus(await ended, 200);
  assert.equal((await waiting).status, 401);
  await revoked_;
  assert.equal(await documentCount(), beforeSessionRace);

  const audited = await hostDatabase.query('SELECT DISTINCT operation FROM codexia_auth.member_audit');
  const operations = new Set(audited.rows.map(row => row.operation));
  for (const operation of ['invitation.create', 'member.join', 'member.sign-in.denied']) assert.ok(operations.has(operation), operation);
});
