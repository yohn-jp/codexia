import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as nodeHttpRequest } from 'node:http';
import { request as nodeHttpsRequest } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { CODEXIA_OWNER_SCOPE, delegationPreset } from '@codexia/contracts';
import { Pool } from 'pg';
import { WebSocket } from 'ws';
import type { EventStreamClock } from '../src/event-streams.js';
import { assertDisposableAuthFixtureDatabaseUrl, startBetterAuthFixture } from './fixtures/better-auth-server.js';

type ManualTimer = { readonly id: number; unref(): ManualTimer };
type ScheduledTask = { readonly id: number; dueAt: number; readonly intervalMs: number | undefined; readonly callback: () => void };

class ControlledEventStreamClock implements EventStreamClock {
  private nextId = 0;
  private readonly tasks = new Map<number, ScheduledTask>();

  constructor(private currentTime: number) {}

  now(): number {
    return this.currentTime;
  }

  setTime(time: number): void {
    this.currentTime = time;
  }

  advance(milliseconds: number): void {
    const target = this.currentTime + milliseconds;
    while (true) {
      const next = [...this.tasks.values()]
        .filter(task => task.dueAt <= target)
        .sort((left, right) => left.dueAt - right.dueAt || left.id - right.id)[0];
      if (!next) break;
      this.currentTime = next.dueAt;
      if (next.intervalMs === undefined) this.tasks.delete(next.id);
      else next.dueAt += next.intervalMs;
      next.callback();
    }
    this.currentTime = target;
  }

  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    return this.schedule(callback, delayMs, undefined) as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout> | undefined): void {
    if (timer) this.tasks.delete((timer as unknown as ManualTimer).id);
  }

  setInterval(callback: () => void, intervalMs: number): ReturnType<typeof setInterval> {
    return this.schedule(callback, intervalMs, intervalMs) as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(timer: ReturnType<typeof setInterval> | undefined): void {
    if (timer) this.tasks.delete((timer as unknown as ManualTimer).id);
  }

  private schedule(callback: () => void, delayMs: number, intervalMs: number | undefined): ManualTimer {
    const id = ++this.nextId;
    const timer: ManualTimer = { id, unref: () => timer };
    this.tasks.set(id, { id, dueAt: this.currentTime + Math.max(0, delayMs), intervalMs, callback });
    return timer;
  }
}

async function apiRequest(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(init.headers);
  headers.set('connection', 'close');
  return new Promise((resolve, reject) => {
    const requestHeaders = Object.fromEntries(headers.entries());
    let body: string | Buffer | undefined;
    if (typeof init.body === 'string' || Buffer.isBuffer(init.body)) body = init.body;
    else if (init.body instanceof URLSearchParams) {
      body = init.body.toString();
      if (!headers.has('content-type')) requestHeaders['content-type'] = 'application/x-www-form-urlencoded';
    }
    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      method: init.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      headers: requestHeaders,
    };
    const receive = (response: import('node:http').IncomingMessage) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
      response.on('error', reject);
      response.on('end', () => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item);
          else if (value !== undefined) responseHeaders.set(name, value);
        }
        const body = Buffer.concat(chunks);
        resolve(new Response(body.length ? body : null, { status: response.statusCode ?? 500, headers: responseHeaders }));
      });
    };
    const request = url.protocol === 'https:' ? nodeHttpsRequest(options, receive) : nodeHttpRequest(options, receive);
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

test('[TEST-MCPV-004-003] Better Auth PKCE MCP client lists and invokes tools through central OAuth admission', async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.equal(
    process.env.CODEXIA_AUTH_TEST_DISPOSABLE,
    '1',
    'CODEXIA_AUTH_TEST_DISPOSABLE=1 is required for the disposable auth database',
  );
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  assert.throws(() => assertDisposableAuthFixtureDatabaseUrl('postgres://test:test@db.example.test/codexia_auth_test'), /disposable/u);
  assert.throws(() => assertDisposableAuthFixtureDatabaseUrl('postgres://test:test@127.0.0.1/codexia_auth'), /disposable/u);
  assert.doesNotThrow(() => assertDisposableAuthFixtureDatabaseUrl(databaseUrl));
  const callerNodeEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  let closeFixture: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await closeFixture?.();
      assert.equal(Object.hasOwn(process.env, 'NODE_ENV'), false, 'the fixture restores an unset NODE_ENV');
    } finally {
      if (callerNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = callerNodeEnv;
    }
  });
  const mcpSource = (await import(new URL('../../../modules/mcp/src/index.ts', import.meta.url).href)) as {
    mcpManifest: { id: 'mcp' };
    createModule(context: unknown, events?: unknown): Promise<unknown>;
  };
  const webhooks: { url: string; headers: Record<string, string>; body: string }[] = [];
  const webhookEvents = () => webhooks.map(webhook => JSON.parse(webhook.body)).filter(body => body.eventId);
  const eventSender = async (request: (typeof webhooks)[number]) => {
    webhooks.push(request);
    return { status: 200, body: JSON.stringify({ challenge: JSON.parse(request.body).challenge }) };
  };
  const mcpRuntimeCache = await mkdtemp(join(tmpdir(), 'codexia-mcp-oauth-runtime-'));
  t.after(() => rm(mcpRuntimeCache, { recursive: true, force: true }));
  const fixture = await startBetterAuthFixture({
    databaseUrl,
    usePostgresPersistence: true,
    includeMcp: true,
    apiHostname: 'codexia-mcp-fixture.test',
    appProfile: {
      runtimeOptions: {
        manifests: [mcpSource.mcpManifest as never],
        enabled: ['mcp'],
        loaders: {
          mcp: ((context: unknown) => mcpSource.createModule(context, { sender: eventSender, pollIntervalMs: 100 })) as never,
        },
        cacheDirectory: mcpRuntimeCache,
      },
    },
    staticDirectory: new URL('../../app/dist', import.meta.url).pathname,
  });
  closeFixture = () => fixture.close();
  const priorTrustedCertificates = getCACertificates('default');
  assert.ok(fixture.tlsCaCertificate);
  setDefaultCACertificates([...priorTrustedCertificates, fixture.tlsCaCertificate]);
  t.after(() => setDefaultCACertificates(priorTrustedCertificates));

  const origin = fixture.apiOrigin;
  const baseAuth = `${origin}/api/auth`;
  const cookieValues = new Map<string, string>();
  const rememberCookies = (response: Response) => {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';', 1)[0] ?? '';
      const index = pair.indexOf('=');
      if (index > 0) cookieValues.set(pair.slice(0, index), pair.slice(index + 1));
    }
  };
  const cookieHeader = () => [...cookieValues].map(([key, value]) => `${key}=${value}`).join('; ');

  const authorizationServerMetadataResponse = await apiRequest(`${origin}/.well-known/oauth-authorization-server/api/auth`, {
    headers: { accept: 'application/json' },
  });
  assert.equal(authorizationServerMetadataResponse.status, 200);
  const authorizationServerMetadata = (await authorizationServerMetadataResponse.json()) as {
    authorization_response_iss_parameter_supported?: boolean;
    client_id_metadata_document_supported?: boolean;
    registration_endpoint?: string;
  };
  assert.equal(authorizationServerMetadata.client_id_metadata_document_supported, true);
  // RFC 9728 3.3: the resource must be the URL the client connects to, or clients discard the metadata.
  const challenged = await apiRequest(`${origin}/mcp`, { method: 'POST' });
  assert.equal(challenged.status, 401);
  const discoveryChallenge = challenged.headers.get('www-authenticate') ?? '';
  const metadataUrl = /resource_metadata="([^"]+)"/u.exec(discoveryChallenge)?.[1];
  const requestedScopes = /(?:^|, )scope="([^"]+)"/u.exec(discoveryChallenge)?.[1];
  assert.ok(requestedScopes);
  assert.equal(metadataUrl, `${origin}/.well-known/oauth-protected-resource/mcp`);
  const resourceMetadata = (await (await apiRequest(metadataUrl)).json()) as { resource: string; scopes_supported: string[] };
  assert.deepEqual(requestedScopes.split(' '), resourceMetadata.scopes_supported);
  assert.equal(resourceMetadata.resource, `${origin}/mcp`);
  assert.equal(authorizationServerMetadata.registration_endpoint, undefined);
  const registration = await apiRequest(`${baseAuth}/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ redirect_uris: [`${origin}/callback`] }),
  });
  assert.equal(registration.status, 404, 'Dynamic Client Registration has no admitted route');
  assert.equal(
    authorizationServerMetadata.authorization_response_iss_parameter_supported,
    true,
    'Better Auth must advertise RFC 9207 authorization response issuer identification',
  );

  assert.ok(
    fixture.mcpClientId && fixture.mcpProjectId && fixture.unassignedMcpProjectId,
    'the Better Auth fixture must register one MCP client and create assigned and unassigned projects',
  );
  const mcpCredential = await fixture.issueMcpAccessToken(fixture.mcpClientId, requestedScopes);
  assert.ok(mcpCredential.accessToken && mcpCredential.refreshToken, 'PKCE MCP authorization must issue access and refresh tokens');
  const refreshedMcpCredential = await fixture.refreshMcpAccessToken(mcpCredential.refreshToken);
  assert.ok(refreshedMcpCredential.accessToken, 'Better Auth must refresh the registered MCP grant');
  const moduleRequire = createRequire(new URL('../../../modules/mcp/package.json', import.meta.url));
  const mcpClientSdk = (await import(moduleRequire.resolve('@modelcontextprotocol/client'))) as {
    Client: new (
      info: { name: string; version: string },
      options: { versionNegotiation: { mode: { pin: string } } },
    ) => {
      connect(transport: unknown): Promise<void>;
      listTools(): Promise<{ tools: Array<{ name: string }> }>;
      callTool(request: {
        name: string;
        arguments: Record<string, unknown>;
      }): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }>;
      close(): Promise<void>;
    };
    StreamableHTTPClientTransport: new (url: URL, options: { authProvider: { token(): Promise<string> } }) => { close(): Promise<void> };
  };
  const mcpTransport = new mcpClientSdk.StreamableHTTPClientTransport(
    new URL(`/mcp?projectId=${encodeURIComponent(fixture.mcpProjectId)}`, origin),
    {
      authProvider: { token: async () => refreshedMcpCredential.accessToken },
    },
  );
  const mcpClient = new mcpClientSdk.Client(
    { name: 'codexia-better-auth-integration', version: '1.0.0' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    },
  );
  try {
    await mcpClient.connect(mcpTransport);
    const tools = await mcpClient.listTools();
    assert.ok(tools.tools.some(tool => tool.name === 'discover_actions'));
    assert.ok(tools.tools.some(tool => tool.name === 'invoke_action'));
    const discovered = await mcpClient.callTool({ name: 'discover_actions', arguments: {} });
    assert.notEqual(discovered.isError, true, JSON.stringify(discovered.structuredContent));
    const actionResult = await mcpClient.callTool({
      name: 'invoke_action',
      arguments: {
        action_id: 'core.status',
        input: {},
      },
    });
    assert.notEqual(actionResult.isError, true, JSON.stringify(actionResult.structuredContent));
    const payload = actionResult.structuredContent?.data as { projectId?: string } | undefined;
    assert.equal(payload?.projectId, fixture.mcpProjectId, 'the 2026 MCP tool call must execute against the selected PostgreSQL project');
    const unassignedTransport = new mcpClientSdk.StreamableHTTPClientTransport(
      new URL(`/mcp?projectId=${encodeURIComponent(fixture.unassignedMcpProjectId)}`, origin),
      { authProvider: { token: async () => refreshedMcpCredential.accessToken } },
    );
    const unassignedClient = new mcpClientSdk.Client(
      { name: 'codexia-better-auth-integration', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    try {
      await assert.rejects(
        unassignedClient.connect(unassignedTransport),
        'the registered OAuth client must not use its assigned token on a different PostgreSQL project',
      );
    } finally {
      await unassignedClient.close();
      await unassignedTransport.close();
    }
  } finally {
    await mcpClient.close();
    await mcpTransport.close();
  }
  const mcpResource = `${origin}/mcp?projectId=${encodeURIComponent(fixture.mcpProjectId)}`;
  for (const path of ['/api/projects/events', '/api/jobs/events']) {
    const deniedMcpStream = await apiRequest(`${origin}${path}`, {
      headers: { authorization: `Bearer ${refreshedMcpCredential.accessToken}` },
    });
    assert.equal(deniedMcpStream.status, 403, `the owner API policy rejects MCP at ${path} admission`);
  }
  const mcpRevoke = await apiRequest(`${baseAuth}/oauth2/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: fixture.mcpClientId, token: mcpCredential.accessToken, token_type_hint: 'access_token' }),
  });
  assert.equal(mcpRevoke.status, 200, 'the registered MCP client can revoke its exact access token');
  assert.equal(
    (await apiRequest(mcpResource, { headers: { authorization: `Bearer ${mcpCredential.accessToken}` } })).status,
    401,
    'the exact revoked MCP access token is denied at central API admission',
  );
  assert.equal(
    (await apiRequest(mcpResource, { headers: { authorization: `Bearer ${refreshedMcpCredential.accessToken}` } })).status,
    405,
    'a refreshed sibling MCP token remains active and reaches the authenticated SDK method gate',
  );
  const ownerBearer = await fixture.issueOwnerAccessToken();
  assert.equal(
    (await apiRequest(mcpResource, { headers: { authorization: `Bearer ${ownerBearer}` } })).status,
    401,
    'owner OAuth tokens do not gain MCP client admission',
  );

  await t.test('ChangeSet decisions require an owner even on an MCP-assigned project', async () => {
    const projectPath = `${origin}/api/v1/persistence/projects/${fixture.mcpProjectId}`;
    const reviewHeaders = { authorization: `Bearer ${ownerBearer}`, origin, 'content-type': 'application/json' };
    const projectResponse = await apiRequest(projectPath, { headers: reviewHeaders });
    assert.equal(projectResponse.status, 200);
    const { project } = (await projectResponse.json()) as { project: { version: number } };
    const reviewNodeId = randomUUID();
    const proposalResponse = await apiRequest(`${projectPath}/changesets`, {
      method: 'POST',
      headers: { ...reviewHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        projectVersion: project.version,
        operations: [
          {
            type: 'knowledge.node.save',
            command: {
              projectId: fixture.mcpProjectId,
              id: reviewNodeId,
              type: 'person',
              name: 'Review candidate',
              attributes: {},
              status: 'proposed',
              expectedVersion: null,
            },
          },
        ],
      }),
    });
    assert.equal(proposalResponse.status, 201);
    type ReviewResult = { changeSet: { id: string; version: number; status: string }; receipt?: unknown };
    const { changeSet: proposed } = (await proposalResponse.json()) as ReviewResult;
    const changeSetPath = `${projectPath}/changesets/${proposed.id}`;
    const mcpReviewHeaders = { ...reviewHeaders, authorization: `Bearer ${refreshedMcpCredential.accessToken}` };
    const decide = (action: 'approve' | 'apply', version: number, headers: HeadersInit) =>
      apiRequest(`${changeSetPath}/${action}`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: version }) });

    const anonymousHeaders = { origin, 'content-type': 'application/json' };
    assert.equal((await decide('approve', proposed.version, anonymousHeaders)).status, 401);
    assert.equal((await decide('approve', proposed.version, mcpReviewHeaders)).status, 403);
    const approval = await decide('approve', proposed.version, reviewHeaders);
    assert.equal(approval.status, 200, 'the same proposal remains available for the owner to approve');
    const { changeSet: approved } = (await approval.json()) as ReviewResult;
    assert.equal((await decide('apply', approved.version, anonymousHeaders)).status, 401);
    assert.equal((await decide('apply', approved.version, mcpReviewHeaders)).status, 403);
    const detail = await apiRequest(changeSetPath, { headers: reviewHeaders });
    assert.equal(detail.status, 200);
    assert.deepEqual((await detail.json()) as ReviewResult, { changeSet: approved });
    const nodes = await apiRequest(`${projectPath}/nodes`, { headers: reviewHeaders });
    assert.equal(nodes.status, 200);
    assert.ok(!((await nodes.json()) as { nodes: { id: string }[] }).nodes.some(node => node.id === reviewNodeId));
  });

  const verifier = `fixture-${randomUUID()}-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~`;
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const pendingResponse = await apiRequest(
    `${baseAuth}/oauth2/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: fixture.iosClientId,
      redirect_uri: 'jp.yohn.codexia:/oauth2redirect',
      scope: 'codexia:api offline_access',
      state: randomUUID(),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: fixture.audience,
    })}`,
    { redirect: 'manual', headers: { accept: 'application/json' } },
  );
  const pending = (await pendingResponse.json()) as { redirect?: boolean; url?: string };
  assert.equal(pending.redirect, true);
  assert.ok(pending.url);
  const loginPage = new URL(pending.url, origin);
  assert.equal(loginPage.pathname, '/oauth/login');

  const previousWindow = (globalThis as unknown as { window?: unknown }).window;
  (globalThis as unknown as { window: { location: { search: string } } }).window = { location: { search: loginPage.search } };
  try {
    const { createAuthClient } = await import('better-auth/client');
    const { oauthProviderClient } = await import('@better-auth/oauth-provider/client');
    const client = createAuthClient({
      baseURL: baseAuth,
      plugins: [oauthProviderClient()],
      fetchOptions: {
        customFetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          const cookie = cookieHeader();
          if (cookie) headers.set('cookie', cookie);
          headers.set('origin', origin);
          headers.set('connection', 'close');
          const response = await apiRequest(input, { ...init, headers, redirect: 'manual' });
          rememberCookies(response);
          return response;
        },
      },
    });

    await fixture.activateOwnerOidc();
    const signIn = (await client.$fetch('/sign-in/sso', {
      method: 'POST',
      body: { providerId: 'codexia-owner-oidc', callbackURL: `${loginPage.pathname}${loginPage.search}`, disableRedirect: true },
    })) as { data?: { url?: string }; error?: unknown };
    assert.ok(signIn.data?.url, `OIDC sign-in failed: ${JSON.stringify(signIn.error)}`);
    const upstreamAuthorize = new URL(signIn.data.url);
    assert.equal(upstreamAuthorize.searchParams.get('redirect_uri'), `${origin}/api/auth/sso/callback/codexia-owner-oidc`);
    const upstream = await fetch(signIn.data.url, { redirect: 'manual' });
    const callback = upstream.headers.get('location');
    assert.ok(callback, 'IdP authorization must return to the configured OIDC callback');
    const callbackResponse = await apiRequest(callback, { redirect: 'manual', headers: { cookie: cookieHeader() } });
    rememberCookies(callbackResponse);
    const resumedLocation = callbackResponse.headers.get('location');
    assert.ok(resumedLocation, 'OIDC callback must return to the login page');
    const resumedUrl = new URL(resumedLocation, origin);
    assert.equal(resumedUrl.pathname, '/oauth/login');
    assert.equal(resumedUrl.search, loginPage.search, 'the opaque signed authorization query must survive the provider round-trip');

    (globalThis as unknown as { window: { location: { search: string } } }).window.location.search = resumedUrl.search;
    const context = (await client.$fetch('/oauth2/consent-context', { method: 'POST', body: {} })) as {
      data?: { requestedScopes: string[]; client: { name: string }; redirectUri: string };
      error?: unknown;
    };
    assert.ok(context.data, `Fastify consent context failed: ${JSON.stringify(context.error)}`);
    assert.deepEqual(context.data.requestedScopes, ['codexia:api', 'offline_access']);
    assert.equal(context.data.client.name, 'Codexia iOS');
    assert.equal(
      context.data.redirectUri,
      new URLSearchParams(resumedUrl.search).get('redirect_uri'),
      'the server-verified consent context must bind the registered callback',
    );

    // The declared 415 ApiError response is emitted by the real consent-context route.
    const contextHeaders = { cookie: cookieHeader(), origin, 'content-type': 'application/json' };
    const unsupportedContext = await apiRequest(`${baseAuth}/oauth2/consent-context`, {
      method: 'POST',
      headers: { ...contextHeaders, 'content-type': 'text/plain' },
      body: '{}',
    });
    assert.equal(unsupportedContext.status, 415);
    assert.equal((await unsupportedContext.json()).code, 'JSON_REQUIRED');

    // The declared 413 ApiError response is emitted by the real route when the JSON body exceeds the Fastify limit.
    // The fixture proxy cannot relay a rejection that closes before the body is read, so this request goes to the API itself.
    const oversizedContext = await fetch(`${fixture.backendOrigin()}/api/auth/oauth2/consent-context`, {
      method: 'POST',
      headers: { ...contextHeaders, origin: fixture.backendOrigin() },
      body: JSON.stringify({}).padEnd(12 * 1024 * 1024 + 1),
    });
    assert.equal(oversizedContext.status, 413);
    assert.equal((await oversizedContext.json()).code, 'BODY_TOO_LARGE');

    const consent = (await client.$fetch('/oauth2/consent', { method: 'POST', body: { accept: true } })) as {
      data?: { url: string };
      error?: unknown;
    };
    assert.ok(consent.data?.url, `OAuth consent failed: ${JSON.stringify(consent.error)}`);
    const redirect = new URL(consent.data.url, origin);
    const code = redirect.searchParams.get('code');
    assert.ok(code);
    assert.equal(redirect.searchParams.get('state'), new URLSearchParams(loginPage.search).get('state'));
    assert.equal(redirect.searchParams.get('iss'), fixture.issuer);

    const tokenResponse = await apiRequest(`${baseAuth}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', connection: 'close' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: fixture.iosClientId,
        code,
        redirect_uri: 'jp.yohn.codexia:/oauth2redirect',
        code_verifier: verifier,
        resource: fixture.audience,
      }),
    });
    const token = (await tokenResponse.json()) as Record<string, unknown>;
    assert.equal(tokenResponse.status, 200, JSON.stringify(token));
    assert.equal(token.token_type, 'Bearer');
    assert.equal(token.expires_in, 300);
    assert.equal(typeof token.refresh_token, 'string');
    assert.equal(typeof token.access_token, 'string');

    const accessToken = token.access_token as string;
    assert.equal(
      (await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${String(token.refresh_token)}` } })).status,
      401,
      'the owner API rejects a refresh token as an access token',
    );
    const cookieSession = await apiRequest(`${origin}/api/session`, { headers: { cookie: cookieHeader() } });
    assert.equal(cookieSession.status, 200);
    assert.equal((await cookieSession.json()).userId, fixture.ownerSubject);
    assert.equal(
      (await apiRequest(`${origin}/api/session`, { headers: { cookie: cookieHeader(), authorization: `Bearer ${accessToken}` } })).status,
      403,
      'owner API admission rejects simultaneous session and bearer credentials',
    );
    const consentListUrl = `${baseAuth}/oauth2/get-consents`;
    assert.equal((await apiRequest(consentListUrl)).status, 401);
    assert.equal((await apiRequest(consentListUrl, { headers: { authorization: `Bearer ${accessToken}` } })).status, 401);
    assert.equal(
      (await apiRequest(consentListUrl, { headers: { cookie: cookieHeader(), origin: 'https://untrusted.example' } })).status,
      403,
    );
    const consentList = await apiRequest(consentListUrl, { headers: { cookie: cookieHeader() } });
    assert.equal(consentList.status, 200);
    assert.equal(consentList.headers.get('cache-control'), 'no-store');
    const listedGrants = (await consentList.json()) as Array<{
      id: string;
      clientId: string;
      scopes: string[];
      createdAt: string;
      updatedAt: string;
    }>;
    const listedGrant = listedGrants.find(grant => grant.clientId === fixture.iosClientId);
    assert.ok(listedGrant?.id);
    assert.deepEqual(Object.keys(listedGrant).sort(), ['clientId', 'createdAt', 'id', 'scopes', 'updatedAt']);
    assert.deepEqual(listedGrant.scopes, ['codexia:api', 'offline_access']);
    for (const endpoint of ['update-consent', 'delete-consent']) {
      const mutation = await apiRequest(`${baseAuth}/oauth2/${endpoint}`, {
        method: 'POST',
        headers: { cookie: cookieHeader(), origin, 'content-type': 'application/json' },
        body: JSON.stringify({ id: listedGrant.id, update: { scopes: [] } }),
      });
      assert.equal(mutation.status, 404);
    }
    assert.ok(accessToken.length > 20, 'Better Auth issues an opaque access token');
    assert.equal(accessToken.includes('.'), false, 'downstream access tokens are not JWTs');
    const tokenIntrospection = await apiRequest(`${baseAuth}/oauth2/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: fixture.introspectionClientId,
        client_secret: fixture.introspectionClientSecret,
        token: accessToken,
        token_type_hint: 'access_token',
      }),
    });
    assert.equal(tokenIntrospection.status, 200);
    assert.equal(((await tokenIntrospection.json()) as { active?: boolean }).active, true);

    const apiSession = await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${accessToken}` } });
    const apiSessionBody = await apiSession.json();
    assert.equal(apiSession.status, 200, JSON.stringify(apiSessionBody));
    assert.deepEqual(apiSessionBody, {
      authenticated: true,
      userId: fixture.ownerSubject,
      authorScope: 'owner',
      principal: { role: 'owner' },
    });

    const restartedMetadata = await apiRequest(`${origin}/.well-known/oauth-authorization-server/api/auth`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(restartedMetadata.status, 200, 'OAuth metadata remains available after API restart');
    const restartedSession = await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${accessToken}` } });
    assert.equal(restartedSession.status, 200, 'an already issued API token remains connected after the API runtime restart');
    const restartedLoginSession = await apiRequest(`${baseAuth}/get-session`, { headers: { cookie: cookieHeader() } });
    assert.equal(restartedLoginSession.status, 200, 'the Better Auth login session remains available after the API runtime restart');

    const { session: currentSession } = (await restartedLoginSession.json()) as { session: { token: string } };
    assert.ok(currentSession?.token);
    const ownerHeaders = { cookie: cookieHeader(), origin };
    const sessions = await apiRequest(`${baseAuth}/list-sessions`, { headers: ownerHeaders });
    assert.equal(sessions.status, 200);
    assert.equal(sessions.headers.get('cache-control'), 'no-store');
    const listedSessions = (await sessions.json()) as Array<{ token: string; userId: string }>;
    assert.ok(listedSessions.some(({ token, userId }) => token === currentSession.token && userId === fixture.ownerSubject));
    assert.equal(
      (
        await apiRequest(`${baseAuth}/list-sessions`, {
          headers: { ...ownerHeaders, authorization: `Bearer ${accessToken}` },
        })
      ).status,
      403,
    );
    assert.ok(
      listedSessions.some(({ token }) => token !== currentSession.token),
      'the fixture has another session that could be revoked',
    );
    const missingWriteOrigin = await apiRequest(`${baseAuth}/revoke-other-sessions`, {
      method: 'POST',
      headers: { cookie: cookieHeader(), 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(missingWriteOrigin.status, 403);
    // Better Auth and the owner policy both reject a missing Origin before revocation.
    assert.match((await missingWriteOrigin.json()).code, /^(?:MISSING_OR_NULL_ORIGIN|OWNER_SECURITY_ORIGIN_DENIED)$/u);
    const sessionsAfterRefusal = await apiRequest(`${baseAuth}/list-sessions`, { headers: ownerHeaders });
    assert.equal(sessionsAfterRefusal.status, 200);
    const unrevokedSessions = (await sessionsAfterRefusal.json()) as Array<{ token: string }>;
    assert.deepEqual(
      unrevokedSessions.map(({ token }) => token).sort(),
      listedSessions.map(({ token }) => token).sort(),
      'a denied request preserves all owner sessions',
    );
    const revokeCurrent = await apiRequest(`${baseAuth}/revoke-session`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ token: currentSession.token }),
    });
    assert.equal(revokeCurrent.status, 403);
    assert.equal((await revokeCurrent.json()).code, 'OWNER_SECURITY_CURRENT_SESSION');
    const ownerPasskeys = await apiRequest(`${baseAuth}/passkey/list-user-passkeys`, { headers: ownerHeaders });
    assert.equal(ownerPasskeys.status, 200);
    assert.deepEqual(await ownerPasskeys.json(), []);
    assert.equal(
      (
        await apiRequest(`${baseAuth}/passkey/list-user-passkeys`, {
          headers: { ...ownerHeaders, 'sec-fetch-site': 'same-site' },
        })
      ).status,
      403,
    );
    const ownerIdentityResponse = await apiRequest(`${baseAuth}/codexia/owner-security/identity`, { headers: ownerHeaders });
    assert.equal(ownerIdentityResponse.status, 200);
    const ownerIdentity = (await ownerIdentityResponse.json()) as {
      provider: string;
      clients: Array<{ clientId: string; name: string; redirectUris: string[]; disabled: boolean }>;
      consents: Array<{ id: string; clientId: string; scopes: string[]; revision: string }>;
    };
    assert.equal(ownerIdentity.provider, 'active');
    assert.ok(ownerIdentity.clients.some(client => client.clientId === fixture.iosClientId));
    assert.ok(ownerIdentity.consents.some(consent => consent.clientId === fixture.iosClientId));
    assert.doesNotMatch(JSON.stringify(ownerIdentity), /clientSecret|sensitive|fixture-introspector-secret/u);
    assert.equal(
      (
        await apiRequest(`${baseAuth}/codexia/owner-security/identity`, {
          headers: { ...ownerHeaders, origin: 'https://untrusted.example' },
        })
      ).status,
      403,
    );

    const refreshResponse = await apiRequest(`${baseAuth}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', connection: 'close' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: fixture.iosClientId,
        refresh_token: String(token.refresh_token),
        resource: fixture.audience,
      }),
    });
    const refreshed = (await refreshResponse.json()) as Record<string, unknown>;
    assert.equal(refreshResponse.status, 200, JSON.stringify(refreshed));
    assert.notEqual(refreshed.refresh_token, token.refresh_token);
    assert.equal(refreshed.token_type, 'Bearer');

    const foreignRevoke = await apiRequest(`${baseAuth}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: fixture.foreignClientId, token: accessToken, token_type_hint: 'access_token' }),
    });
    assert.equal(foreignRevoke.status, 200, 'a foreign registered client receives the RFC 7009 success response');
    assert.equal(
      (await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${accessToken}` } })).status,
      200,
      'a different registered client cannot revoke an active opaque token',
    );

    const unregisteredClientRevoke = await apiRequest(`${baseAuth}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: `unregistered-${randomUUID()}`, token: accessToken, token_type_hint: 'access_token' }),
    });
    const unregisteredClientError = (await unregisteredClientRevoke.json()) as { error?: string };
    assert.ok(unregisteredClientRevoke.status >= 400 && unregisteredClientRevoke.status < 500);
    assert.equal(unregisteredClientError.error, 'invalid_client');

    const unknownRevoke = await apiRequest(`${baseAuth}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: fixture.iosClientId, token: `unknown-${randomUUID()}`, token_type_hint: 'access_token' }),
    });
    // Approved RFC 7009 deviation (API-AUTHN-AUTHZ): the pinned provider rejects an unknown token with 400 invalid_request, with or without a hint.
    // The official endpoint is not wrapped; the request fails closed and changes no state.
    assert.equal(unknownRevoke.status, 400, 'an unknown token is rejected by the pinned official endpoint');
    assert.equal(((await unknownRevoke.json()) as { error?: string }).error, 'invalid_request');
    const unhintedRevoke = await apiRequest(`${baseAuth}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: fixture.iosClientId, token: `unknown-${randomUUID()}` }),
    });
    assert.equal(unhintedRevoke.status, 400);

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 301_000 });
    try {
      assert.equal(
        (await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${accessToken}` } })).status,
        401,
        'an expired opaque access token is denied by API admission',
      );
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(
      (await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${accessToken}` } })).status,
      200,
      'advancing the test clock does not revoke the token',
    );

    const accessRevoke = await apiRequest(`${baseAuth}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: fixture.iosClientId, token: accessToken, token_type_hint: 'access_token' }),
    });
    assert.equal(accessRevoke.status, 200, 'the registered owning client can revoke its opaque access token');
    const revokedAuthorSession = await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${accessToken}` } });
    assert.equal(revokedAuthorSession.status, 401, 'the revoked opaque token is denied by API admission');
    assert.equal(revokedAuthorSession.headers.get('www-authenticate'), 'Bearer realm="codexia", error="invalid_token"');
    const revokedIntrospection = await apiRequest(`${baseAuth}/oauth2/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: fixture.introspectionClientId,
        client_secret: fixture.introspectionClientSecret,
        token: accessToken,
        token_type_hint: 'access_token',
      }),
    });
    assert.equal(revokedIntrospection.status, 200);
    assert.deepEqual(await revokedIntrospection.json(), { active: false });
    assert.equal(
      (await apiRequest(`${origin}/api/session`, { headers: { authorization: `Bearer ${String(refreshed.access_token)}` } })).status,
      200,
      'revoking one opaque access token leaves a sibling token active',
    );

    const refreshRevoke = await apiRequest(`${baseAuth}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: fixture.iosClientId,
        token: String(refreshed.refresh_token),
        token_type_hint: 'refresh_token',
      }),
    });
    assert.equal(refreshRevoke.status, 200);
    const reusedRefresh = await apiRequest(`${baseAuth}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: fixture.iosClientId,
        refresh_token: String(refreshed.refresh_token),
        resource: fixture.audience,
      }),
    });
    assert.equal(reusedRefresh.status, 400, 'revoked refresh token must not be reusable');

    const logout = await client.signOut();
    assert.equal(logout.error, null);
    const revokedSession = await apiRequest(`${origin}/api/session`, {
      headers: { authorization: `Bearer ${String(refreshed.access_token)}` },
    });
    assert.equal(revokedSession.status, 401);

    const ownerGrant = await fixture.issueIosOAuthTokens();
    const separateMcpGrant = await fixture.issueMcpAccessToken();
    const exchangePendingCode = await fixture.prepareOwnerAuthorizationCode();
    const ownerGrantHeaders = { authorization: `Bearer ${ownerGrant.accessToken}` };
    const separateMcpGrantHeaders = { authorization: `Bearer ${separateMcpGrant.accessToken}` };
    assert.equal((await apiRequest(`${origin}/api/session`, { headers: ownerGrantHeaders })).status, 200);
    assert.equal((await apiRequest(`${origin}/api/projects`, { headers: separateMcpGrantHeaders })).status, 200);

    const freshOwnerCookie = await fixture.createFreshOwnerSession();
    const ownerManagementHeaders = { cookie: freshOwnerCookie, origin };
    const readOwnerIdentity = async () => {
      const response = await apiRequest(`${baseAuth}/codexia/owner-security/identity`, { headers: ownerManagementHeaders });
      assert.equal(response.status, 200);
      return (await response.json()) as {
        consents: Array<{ id: string; clientId: string; scopes: string[]; revision: string }>;
      };
    };
    const grantSelection = async () => {
      const identity = await readOwnerIdentity();
      const grant = identity.consents.find(row => row.clientId === fixture.iosClientId);
      assert.ok(grant, 'the owner can read their iOS OAuth grant');
      return { id: grant.id, clientId: grant.clientId, scopes: grant.scopes, revision: grant.revision };
    };
    const consentToWithdraw = await grantSelection();
    const revokeGrantUrl = `${baseAuth}/codexia/owner-security/revoke-consent`;
    const revokeGrantBody = JSON.stringify(consentToWithdraw);
    const missingGrantOrigin = await apiRequest(revokeGrantUrl, {
      method: 'POST',
      headers: { cookie: freshOwnerCookie, 'content-type': 'application/json' },
      body: revokeGrantBody,
    });
    assert.equal(missingGrantOrigin.status, 403, 'grant withdrawal requires a same-origin CSRF signal');
    const foreignGrantOrigin = await apiRequest(revokeGrantUrl, {
      method: 'POST',
      headers: { ...ownerManagementHeaders, origin: 'https://untrusted.example', 'content-type': 'application/json' },
      body: revokeGrantBody,
    });
    assert.equal(foreignGrantOrigin.status, 403, 'grant withdrawal rejects a foreign Origin');
    const bearerGrantRevoke = await apiRequest(revokeGrantUrl, {
      method: 'POST',
      headers: { ...ownerManagementHeaders, authorization: `Bearer ${ownerGrant.accessToken}`, 'content-type': 'application/json' },
      body: revokeGrantBody,
    });
    assert.equal(bearerGrantRevoke.status, 403, 'a bearer token cannot authorize browser grant management');
    assert.equal((await bearerGrantRevoke.json()).code, 'OWNER_SECURITY_COOKIE_REQUIRED');
    await fixture.ageOwnerSession();
    const staleGrantRevoke = await apiRequest(revokeGrantUrl, {
      method: 'POST',
      headers: { ...ownerManagementHeaders, 'content-type': 'application/json' },
      body: revokeGrantBody,
    });
    assert.equal(staleGrantRevoke.status, 403, 'grant withdrawal requires fresh owner reauthentication');
    assert.equal((await staleGrantRevoke.json()).code, 'OWNER_SECURITY_REAUTH_REQUIRED');
    assert.equal((await apiRequest(`${origin}/api/session`, { headers: ownerGrantHeaders })).status, 200);

    const reauthenticatedOwnerCookie = await fixture.createFreshOwnerSession();
    const reauthenticatedHeaders = { cookie: reauthenticatedOwnerCookie, origin };
    const refreshedSelection = await (async () => {
      const response = await apiRequest(`${baseAuth}/codexia/owner-security/identity`, { headers: reauthenticatedHeaders });
      assert.equal(response.status, 200);
      const identity = (await response.json()) as { consents: Array<{ id: string; clientId: string; scopes: string[]; revision: string }> };
      const row = identity.consents.find(grant => grant.clientId === fixture.iosClientId);
      assert.ok(row);
      return { id: row.id, clientId: row.clientId, scopes: row.scopes, revision: row.revision };
    })();
    const withdrawn = await apiRequest(revokeGrantUrl, {
      method: 'POST',
      headers: { ...reauthenticatedHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(refreshedSelection),
    });
    assert.equal(withdrawn.status, 200, JSON.stringify(await withdrawn.clone().json()));
    assert.deepEqual(await withdrawn.json(), { consentRemoved: true, grantRevoked: true });
    const postWithdrawalIdentity = await apiRequest(`${baseAuth}/codexia/owner-security/identity`, { headers: reauthenticatedHeaders });
    assert.equal(postWithdrawalIdentity.status, 200);
    const postWithdrawal = (await postWithdrawalIdentity.json()) as { consents: Array<{ clientId: string }> };
    assert.equal(
      postWithdrawal.consents.some(grant => grant.clientId === fixture.iosClientId),
      false,
    );
    assert.equal(
      (await apiRequest(`${origin}/api/session`, { headers: ownerGrantHeaders })).status,
      401,
      'an already issued opaque iOS token is denied after its owner withdraws consent',
    );
    const inactiveGrantIntrospection = await apiRequest(`${baseAuth}/oauth2/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: fixture.introspectionClientId,
        client_secret: fixture.introspectionClientSecret,
        token: ownerGrant.accessToken,
        token_type_hint: 'access_token',
      }),
    });
    assert.equal(inactiveGrantIntrospection.status, 200);
    assert.deepEqual(
      await inactiveGrantIntrospection.json(),
      { active: false },
      'the withdrawn grant is inactive through OAuth introspection as well as API admission',
    );
    const withdrawnRefresh = await apiRequest(`${baseAuth}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: fixture.iosClientId,
        refresh_token: ownerGrant.refreshToken,
        resource: fixture.audience,
      }),
    });
    assert.equal(withdrawnRefresh.status, 400, 'a refresh token from the withdrawn owner grant cannot mint another access token');
    const withdrawnCode = await exchangePendingCode();
    assert.equal(withdrawnCode.status, 400, 'a code issued before withdrawal cannot mint a new grant');
    assert.equal((await withdrawnCode.json()).error, 'invalid_grant');
    assert.equal(
      (await apiRequest(`${origin}/api/projects`, { headers: separateMcpGrantHeaders })).status,
      200,
      'withdrawing the iOS grant leaves the separate MCP client grant active',
    );
    const mcpRefresh = await fixture.refreshMcpAccessToken(separateMcpGrant.refreshToken);
    assert.ok(mcpRefresh.accessToken, 'withdrawing the iOS grant leaves the MCP refresh-token family usable');
  } finally {
    if (previousWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
    else (globalThis as unknown as { window: unknown }).window = previousWindow;
  }

  await t.test('[TEST-MCPV-004-005] ChangeSet status events follow the current MCP permission', async () => {
    let credential = await fixture.issueMcpAccessToken();
    const rpc = async (method: string, params: Record<string, unknown> = {}, legacy = false) => {
      const response = await apiRequest(mcpResource, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential.accessToken}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(legacy
            ? {}
            : {
                'mcp-protocol-version': '2026-07-28',
                'mcp-method': method,
                ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
              }),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: legacy
            ? params
            : {
                ...params,
                _meta: {
                  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                  'io.modelcontextprotocol/clientInfo': { name: 'events-test', version: '1.0.0' },
                  'io.modelcontextprotocol/clientCapabilities': {},
                },
              },
        }),
      });
      const text = await response.text();
      return JSON.parse(text.startsWith('{') ? text : (/^data: (.*)$/mu.exec(text)?.[1] ?? 'null'));
    };
    const until = async (condition: () => boolean | Promise<boolean>, message: string) => {
      const deadline = Date.now() + 10_000;
      while (!(await condition())) {
        assert.ok(Date.now() < deadline, message);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };

    const initialized = await rpc(
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy', version: '1.0.0' } },
      true,
    );
    assert.ok(initialized.result.capabilities.tools);
    assert.equal(initialized.result.capabilities.extensions?.['io.modelcontextprotocol/events'], undefined);
    const discovered = await rpc('server/discover');
    assert.ok(discovered.result.capabilities.tools);
    assert.ok(discovered.result.capabilities.extensions['io.modelcontextprotocol/events']);
    const listed = await rpc('events/list');
    assert.deepEqual(
      listed.result.events.map((event: { name: string }) => event.name),
      ['changeset.status_changed'],
    );

    const secret = randomBytes(32);
    const subscription = {
      name: 'changeset.status_changed',
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.com/events', secret: `whsec_${secret.toString('base64')}` },
      cursor: null,
    };
    const subscribed = await rpc('events/subscribe', subscription);
    assert.ok(subscribed.result?.id, JSON.stringify(subscribed));
    assert.ok(webhooks.some(webhook => JSON.parse(webhook.body).type === 'verification'));

    const projectPath = `${origin}/api/v1/persistence/projects/${fixture.mcpProjectId}`;
    const ownerToken = await fixture.issueOwnerAccessToken();
    const reviewHeaders = { authorization: `Bearer ${ownerToken}`, origin, 'content-type': 'application/json' };
    const createKnowledgeChangeSet = async () => {
      const { project } = (await (await apiRequest(projectPath, { headers: reviewHeaders })).json()) as { project: { version: number } };
      const response = await apiRequest(`${projectPath}/changesets`, {
        method: 'POST',
        headers: { ...reviewHeaders, 'idempotency-key': randomUUID() },
        body: JSON.stringify({
          projectVersion: project.version,
          operations: [
            {
              type: 'knowledge.node.save',
              command: {
                projectId: fixture.mcpProjectId,
                id: randomUUID(),
                type: 'person',
                name: 'Event candidate',
                attributes: {},
                status: 'proposed',
                expectedVersion: null,
              },
            },
          ],
        }),
      });
      assert.equal(response.status, 201);
      return ((await response.json()) as { changeSet: { id: string; version: number } }).changeSet;
    };
    const proposed = await createKnowledgeChangeSet();
    await until(() => webhookEvents().some(event => event.eventId === `native-change-set:${proposed.id}:proposed`), 'proposed event');
    assert.equal(
      (
        await apiRequest(`${projectPath}/changesets/${proposed.id}/approve`, {
          method: 'POST',
          headers: reviewHeaders,
          body: JSON.stringify({ expectedVersion: proposed.version }),
        })
      ).status,
      200,
    );
    await until(() => webhookEvents().some(event => event.eventId === `native-change-set:${proposed.id}:approved`), 'approved event');

    // Story and entity proposals live in the proposal journal, the other list_change_sets source.
    const { project: journalProject } = (await (await apiRequest(projectPath, { headers: reviewHeaders })).json()) as {
      project: { version: number };
    };
    const snapshot = { projectId: fixture.mcpProjectId, projectVersion: journalProject.version };
    const proposalId = randomUUID();
    const registered = await apiRequest(`${origin}/api/projects/${fixture.mcpProjectId}/proposals`, {
      method: 'POST',
      headers: reviewHeaders,
      body: JSON.stringify({
        id: proposalId,
        snapshot,
        operations: [
          {
            id: randomUUID(),
            generation: 1,
            projectId: fixture.mcpProjectId,
            baseProjectVersion: snapshot.projectVersion,
            effect: 'manuscript',
            reads: [],
            writes: [{ path: 'notes/event.md', revision: null, content: 'Pending review' }],
            message: 'Event proposal',
          },
        ],
      }),
    });
    assert.equal(registered.status, 201, await registered.text());
    await until(() => webhookEvents().some(event => event.eventId === `core-proposal:${proposalId}:proposed`), 'journal proposal event');

    const delivery = webhooks.find(webhook => JSON.parse(webhook.body).eventId === `native-change-set:${proposed.id}:approved`);
    assert.ok(delivery);
    assert.equal(delivery.url, subscription.delivery.url);
    assert.equal(delivery.headers['X-MCP-Subscription-Id'], subscribed.result.id);
    const signature = createHmac('sha256', secret)
      .update(`${delivery.headers['webhook-id']}.${delivery.headers['webhook-timestamp']}.${delivery.body}`)
      .digest('base64');
    assert.equal(delivery.headers['webhook-signature'], `v1,${signature}`);
    assert.deepEqual(JSON.parse(delivery.body).data, {
      project_id: fixture.mcpProjectId,
      change_set_id: proposed.id,
      reference_kind: 'native-change-set',
      kind: 'knowledge',
      status: 'approved',
      version: 2,
    });
    // The event names the same row, ID and status as list_change_sets.
    const inventory = await rpc('tools/call', { name: 'list_change_sets', arguments: { limit: 100 } });
    const rows = inventory.result.structuredContent.data?.change_sets ?? inventory.result.structuredContent.change_sets;
    for (const event of webhookEvents()) {
      const row = rows.find(
        (item: { change_set_id: string; reference_kind: string }) =>
          item.change_set_id === event.data.change_set_id && item.reference_kind === event.data.reference_kind,
      );
      assert.ok(row, `list_change_sets does not list ${event.data.change_set_id}`);
      if (event.data.change_set_id === proposalId) assert.equal(event.data.status, row.status);
    }
    assert.equal(webhookEvents().filter(event => event.eventId === `native-change-set:${proposed.id}:approved`).length, 1);

    const authDatabase = new Pool({ connectionString: databaseUrl });
    try {
      const stored = await authDatabase.query<{ value: string }>(
        "SELECT value FROM codexia_auth.verification WHERE identifier LIKE 'codexia:mcp-event:%'",
      );
      assert.equal(stored.rows.length, 1);
      assert.ok(!stored.rows[0]?.value.includes(secret.toString('base64')), 'the webhook secret is stored encrypted');

      // Only a credential for this resource with mcp:read keeps a subscription deliverable.
      const tables = ['"oauthRefreshToken"', '"oauthAccessToken"'];
      const scopes: { table: string; id: string; scopes: unknown }[] = [];
      for (const table of tables) {
        const { rows: saved } = await authDatabase.query<{ id: string; scopes: unknown }>(
          `SELECT id, scopes FROM codexia_auth.${table} WHERE "clientId" = $1`,
          [fixture.mcpClientId],
        );
        scopes.push(...saved.map(row => ({ table, ...row })));
        await authDatabase.query(`UPDATE codexia_auth.${table} SET scopes = $1 WHERE "clientId" = $2`, [
          JSON.stringify(['mcp:propose', 'offline_access']),
          fixture.mcpClientId,
        ]);
      }
      const beforeWithdrawal = webhookEvents().length;
      const afterWithdrawal = await createKnowledgeChangeSet();
      await until(
        () =>
          webhooks.some(
            webhook => webhook.headers['X-MCP-Subscription-Id'] === subscribed.result.id && JSON.parse(webhook.body).type === 'terminated',
          ),
        'terminated after withdrawal',
      );
      assert.equal(webhookEvents().length, beforeWithdrawal);
      assert.ok(!webhookEvents().some(event => event.data.change_set_id === afterWithdrawal.id));

      // Withdrawing the permission ends the stored subscription, so restoring it cannot revive it.
      for (const row of scopes) {
        await authDatabase.query(`UPDATE codexia_auth.${row.table} SET scopes = $1 WHERE id = $2`, [
          typeof row.scopes === 'string' ? row.scopes : JSON.stringify(row.scopes),
          row.id,
        ]);
      }
      const subscriptionCount = async () =>
        (await authDatabase.query("SELECT 1 FROM codexia_auth.verification WHERE identifier LIKE 'codexia:mcp-event:%'")).rowCount;
      const subscribe = async () => {
        const result = (await rpc('events/subscribe', subscription)).result;
        assert.ok(result?.id);
        const terminations = () =>
          webhooks.filter(
            webhook => webhook.headers['X-MCP-Subscription-Id'] === result.id && JSON.parse(webhook.body).type === 'terminated',
          ).length;
        const before = terminations();
        assert.equal(await subscriptionCount(), 1);
        return async () => {
          await until(
            async () => (await subscriptionCount()) === 0 && terminations() === before + 1,
            'subscription removed and termination delivered with the permission',
          );
        };
      };
      const reassigned = await subscribe();
      const ownerCookie = await fixture.createFreshOwnerSession();
      const ownerHeaders = { cookie: ownerCookie, origin };
      const assign = async (projectId: string) => {
        const url = `${baseAuth}/codexia/owner-security/mcp-clients`;
        const { revision } = (await (await apiRequest(url, { headers: ownerHeaders })).json()) as { revision: number };
        const response = await apiRequest(`${url}/set`, {
          method: 'POST',
          headers: { ...ownerHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: fixture.mcpClientId, delegations: { [projectId]: delegationPreset('propose') }, revision }),
        });
        assert.equal(response.status, 200, await response.text());
      };
      assert.ok(fixture.unassignedMcpProjectId);
      await assign(fixture.unassignedMcpProjectId);
      assert.ok(fixture.mcpProjectId);
      await assign(fixture.mcpProjectId);
      await reassigned();
      assert.notEqual(
        (await apiRequest(mcpResource, { headers: { authorization: `Bearer ${credential.accessToken}` } })).status,
        405,
        'the removed and restored assignment does not revive the earlier token',
      );
      credential = await fixture.issueMcpAccessToken();
      const consentWithdrawn = await subscribe();
      const identity = (await (await apiRequest(`${baseAuth}/codexia/owner-security/identity`, { headers: ownerHeaders })).json()) as {
        consents: Array<{ id: string; clientId: string; scopes: string[]; revision: string }>;
      };
      const consent = identity.consents.find(row => row.clientId === fixture.mcpClientId);
      assert.ok(consent);
      const revoked = await apiRequest(`${baseAuth}/codexia/owner-security/revoke-consent`, {
        method: 'POST',
        headers: { ...ownerHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ id: consent.id, clientId: consent.clientId, scopes: consent.scopes, revision: consent.revision }),
      });
      assert.equal(revoked.status, 200, await revoked.text());
      await consentWithdrawn();
    } finally {
      await authDatabase.end();
    }
  });
});

test('project and job event streams end with their admitted owner credential', { timeout: 120_000 }, async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.equal(process.env.CODEXIA_AUTH_TEST_DISPOSABLE, '1');
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const eventClock = new ControlledEventStreamClock(Date.now());
  const fixture = await startBetterAuthFixture({ databaseUrl, eventStreamClock: eventClock });
  t.after(() => fixture.close());

  const origin = fixture.apiOrigin;
  const auth = `${origin}/api/auth`;
  const projectPath = '/api/projects/events';
  const jobPath = '/api/jobs/events';
  const request = (input: RequestInfo | URL, init: RequestInit = {}) => apiRequest(input, init);
  const cookieA = await fixture.createFreshOwnerSession();
  const tokenA = await fixture.issueIosOAuthTokens();
  const cookieB = await fixture.createFreshOwnerSession();
  const tokenB1 = await fixture.issueIosOAuthTokens();
  const tokenB2 = await fixture.issueIosOAuthTokens();
  const clockStart = Date.now();
  eventClock.setTime(clockStart);
  t.mock.timers.enable({ apis: ['Date'], now: clockStart });
  t.after(() => t.mock.timers.reset());
  const advance = (milliseconds: number) => {
    eventClock.advance(milliseconds);
    t.mock.timers.tick(milliseconds);
  };

  type LiveStream = {
    readonly label: string;
    readonly reader: ReadableStreamDefaultReader<Uint8Array>;
    readonly close: () => void;
  };
  type StreamPair = { readonly project: LiveStream; readonly job: LiveStream };
  const streams: LiveStream[] = [];
  t.after(() => {
    for (const stream of streams) stream.close();
  });
  const decoder = new TextDecoder();
  const openStream = async (label: string, path: string, headers: HeadersInit): Promise<LiveStream> => {
    const target = new URL(fixture.backendOrigin());
    const requestHeaders = Object.fromEntries(new Headers(headers).entries());
    requestHeaders.accept = 'text/event-stream';
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const outgoing = nodeHttpRequest(
        { hostname: target.hostname, port: target.port, method: 'GET', path, headers: requestHeaders },
        resolve,
      );
      outgoing.on('error', reject);
      outgoing.end();
    });
    assert.equal(response.statusCode, 200, `${label} ${path} is admitted`);
    assert.match(response.headers['content-type'] ?? '', /^text\/event-stream/u);
    const stream = {
      label,
      reader: Readable.toWeb(response).getReader() as ReadableStreamDefaultReader<Uint8Array>,
      close: () => response.destroy(),
    };
    streams.push(stream);
    return stream;
  };
  const openPair = async (label: string, headers: HeadersInit): Promise<StreamPair> => {
    const project = await openStream(`${label}-project`, projectPath, headers);
    const job = await openStream(`${label}-job`, jobPath, headers);
    await expectFrame(job, ': ok');
    return { project, job };
  };
  async function expectFrame(stream: LiveStream, expected: string): Promise<void> {
    let frame = '';
    while (!frame.includes(expected)) {
      const item = await stream.reader.read();
      assert.equal(item.done, false, `${stream.label} remains open while waiting for ${expected}`);
      frame += decoder.decode(item.value);
    }
  }
  async function expectClosed(stream: LiveStream): Promise<void> {
    while (true) {
      const item = await stream.reader.read();
      if (item.done) return;
    }
  }
  const pairs = (...values: StreamPair[]) => values.flatMap(value => [value.project, value.job]);
  const expectHeartbeats = async (values: LiveStream[]) => {
    for (const stream of values) await expectFrame(stream, ': heartbeat');
  };
  const status = async (headers: HeadersInit) => (await request(`${origin}/api/session`, { headers })).status;

  const cookieAPair = await openPair('cookie-a', { cookie: cookieA });
  const tokenAPair = await openPair('token-a', { authorization: `Bearer ${tokenA.accessToken}` });
  const cookieBPair = await openPair('cookie-b', { cookie: cookieB });
  const tokenB1Pair = await openPair('token-b1', { authorization: `Bearer ${tokenB1.accessToken}` });
  const tokenB2Pair = await openPair('token-b2', { authorization: `Bearer ${tokenB2.accessToken}` });
  const initialStreams = pairs(cookieAPair, tokenAPair, cookieBPair, tokenB1Pair, tokenB2Pair);
  advance(30_000);
  await expectHeartbeats(initialStreams);

  const signedOut = await request(`${auth}/sign-out`, {
    method: 'POST',
    headers: { cookie: cookieA, origin, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(signedOut.status, 200);
  await Promise.all([...pairs(cookieAPair, tokenAPair)].map(expectClosed));
  advance(30_000);
  await expectHeartbeats(pairs(cookieBPair, tokenB1Pair, tokenB2Pair));
  assert.equal(await status({ cookie: cookieA }), 401, 'a signed-out Cookie is refused on reconnect');
  assert.equal(
    await status({ authorization: `Bearer ${tokenA.accessToken}` }),
    401,
    'a token bound to the deleted Session is refused on reconnect',
  );
  assert.equal(await status({ cookie: cookieB }), 200, 'another owner Session remains valid');
  assert.equal(await status({ authorization: `Bearer ${tokenB2.accessToken}` }), 200, 'another owner token remains valid');

  const tokenRevoked = await request(`${auth}/oauth2/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: fixture.iosClientId, token: tokenB1.accessToken, token_type_hint: 'access_token' }),
  });
  assert.equal(tokenRevoked.status, 200);
  await Promise.all(pairs(tokenB1Pair).map(expectClosed));
  advance(30_000);
  await expectHeartbeats(pairs(cookieBPair, tokenB2Pair));
  assert.equal(await status({ authorization: `Bearer ${tokenB1.accessToken}` }), 401, 'a revoked opaque token is refused on reconnect');
  assert.equal(await status({ authorization: `Bearer ${tokenB2.accessToken}` }), 200, 'revoking one token leaves its sibling active');

  const identityResponse = await request(`${auth}/codexia/owner-security/identity`, { headers: { cookie: cookieB, origin } });
  assert.equal(identityResponse.status, 200);
  const identity = (await identityResponse.json()) as {
    consents: Array<{ id: string; clientId: string; scopes: string[]; revision: string }>;
  };
  const iosGrant = identity.consents.find(consent => consent.clientId === fixture.iosClientId);
  assert.ok(iosGrant, 'the owner grant used by the streams exists');
  const selectedGrant = { id: iosGrant.id, clientId: iosGrant.clientId, scopes: iosGrant.scopes, revision: iosGrant.revision };
  const grantRevoked = await request(`${auth}/codexia/owner-security/revoke-consent`, {
    method: 'POST',
    headers: { cookie: cookieB, origin, 'content-type': 'application/json' },
    body: JSON.stringify(selectedGrant),
  });
  assert.equal(grantRevoked.status, 200);
  await Promise.all(pairs(tokenB2Pair).map(expectClosed));
  advance(30_000);
  await expectHeartbeats(pairs(cookieBPair));
  assert.equal(await status({ authorization: `Bearer ${tokenB2.accessToken}` }), 401, 'withdrawn-grant tokens are refused on reconnect');
  assert.equal(await status({ cookie: cookieB }), 200, 'withdrawing an OAuth grant does not revoke its Cookie Session');

  const cookieExpires = await fixture.createFreshOwnerSession();
  const tokenExpiresCookie = await fixture.createFreshOwnerSession();
  const tokenExpires = await fixture.issueIosOAuthTokens();
  const validBearerCookie = await fixture.createFreshOwnerSession();
  const validBearer = await fixture.issueIosOAuthTokens();
  const baseSecond = Math.ceil(Date.now() / 1000) * 1000;
  const cookieExpiry = baseSecond + 3_000;
  const bearerExpiry = baseSecond + 60_000;
  await fixture.setOwnerAccessTokenExpiresAt(validBearerCookie, baseSecond + 180_000);
  await fixture.setOwnerSessionExpiresAt(cookieExpires, cookieExpiry);
  await fixture.setOwnerAccessTokenExpiresAt(tokenExpiresCookie, bearerExpiry);

  const cookieExpiryPair = await openPair('cookie-expiry', { cookie: cookieExpires });
  const bearerExpiryPair = await openPair('bearer-expiry', { authorization: `Bearer ${tokenExpires.accessToken}` });
  const validBearerPair = await openPair('bearer-valid', { authorization: `Bearer ${validBearer.accessToken}` });
  advance(cookieExpiry - Date.now());
  await Promise.all(pairs(cookieExpiryPair).map(expectClosed));
  await fixture.setOwnerSessionExpiresAt(cookieExpires, 1);
  assert.equal(await status({ cookie: cookieExpires }), 401, 'the expired Cookie Session is refused on reconnect');
  assert.equal(
    await status({ authorization: `Bearer ${tokenExpires.accessToken}` }),
    200,
    'the later-expiring Bearer still passes admission',
  );
  advance(30_000);
  await expectHeartbeats([...pairs(cookieBPair), ...pairs(bearerExpiryPair), ...pairs(validBearerPair)]);

  advance(bearerExpiry - Date.now());
  await Promise.all(pairs(bearerExpiryPair).map(expectClosed));
  await fixture.setOwnerAccessTokenExpiresAt(tokenExpiresCookie, 1);
  await expectHeartbeats([...pairs(cookieBPair), ...pairs(validBearerPair)]);
  assert.equal(
    await status({ authorization: `Bearer ${tokenExpires.accessToken}` }),
    401,
    'the expired opaque token is refused on reconnect',
  );
  assert.equal(await status({ authorization: `Bearer ${validBearer.accessToken}` }), 200, 'another unexpired Bearer remains admitted');
});

test('Better Auth writer locks key on spellings that the real Fastify and Better Auth routers accept only canonically', async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const fixture = await startBetterAuthFixture({ databaseUrl });
  t.after(() => fixture.close());
  const target = new URL(fixture.apiOrigin);
  // A WHATWG URL would normalize dot segments and encodings, so send the raw request target.
  const outcome = (path: string) =>
    new Promise<{ status: number; notFound: boolean }>((resolve, reject) => {
      const outgoing = nodeHttpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          method: 'POST',
          path: `/api/auth${path}`,
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: fixture.apiOrigin, connection: 'close' },
        },
        response => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () =>
            resolve({ status: response.statusCode ?? 0, notFound: Buffer.concat(chunks).toString('utf8').includes('"code":"NOT_FOUND"') }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end('a=b');
    });

  // The lock set matches the pathname string, so each locked entrance must be reachable only by that spelling.
  for (const canonical of ['/oauth2/token', '/oauth2/revoke', '/oauth2/consent', '/passkey/delete-passkey']) {
    assert.notEqual((await outcome(canonical)).status, 404, `${canonical} is a registered Better Auth entrance`);
  }
  for (const alias of [
    '/oauth2/token/',
    '/oauth2//token',
    '/OAuth2/token',
    '/oauth2/./token',
    '/oauth2/x/../token',
    '/oauth2/token;a=b',
    '/oauth2%2Ftoken',
    '/passkey/delete-passkey/',
    '/passkey/Delete-Passkey',
  ]) {
    assert.deepEqual(await outcome(alias), { status: 404, notFound: true }, `${alias} is refused by the Fastify router`);
  }
  // Fastify decodes percent-encoded unreserved characters, so the Better Auth router itself must refuse them.
  for (const alias of ['/oauth2/%74oken', '/oauth2/%63onsent', '/passkey/%64elete-passkey']) {
    assert.deepEqual(await outcome(alias), { status: 404, notFound: false }, `${alias} reaches and is refused by the Better Auth router`);
  }
  // Provider end-session is not a served entrance; sign-out and revocation use the registered session routes.
  assert.deepEqual(await outcome('/oauth2/end-session'), { status: 404, notFound: true });
});

test('Better Auth sign-out racing a session-bound code exchange leaves no active access token', { timeout: 120_000 }, async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const fixture = await startBetterAuthFixture({ databaseUrl });
  t.after(() => fixture.close());
  const auth = `${fixture.apiOrigin}/api/auth`;
  const introspect = async (token: string) => {
    const response = await fetch(`${auth}/oauth2/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: fixture.introspectionClientId, client_secret: fixture.introspectionClientSecret, token }),
    });
    return ((await response.json()) as { active: boolean }).active;
  };
  // Without offline_access a grant ends with its Session, but the provider revokes from a snapshot taken
  // before the Session row is deleted. Stagger the requests to cover the interleavings in the issuer lock.
  let survivors = 0;
  let issued = 0;
  for (let attempt = 0; attempt < 60; attempt++) {
    const cookie = await fixture.createFreshOwnerSession();
    const exchange = await fixture.prepareOwnerAuthorizationCode(CODEXIA_OWNER_SCOPE);
    const [signOut, exchanged] = await Promise.all([
      new Promise<Response>(resolve =>
        setTimeout(
          () =>
            resolve(
              fetch(`${auth}/sign-out`, {
                method: 'POST',
                headers: { cookie, origin: fixture.apiOrigin, 'content-type': 'application/json' },
                body: '{}',
              }),
            ),
          attempt % 20,
        ),
      ),
      exchange(),
    ]);
    assert.equal(signOut.status, 200);
    // A sign-out that wins the race refuses the exchange; only an issued token can survive.
    if (exchanged.status !== 200) continue;
    issued += 1;
    const { access_token: accessToken } = (await exchanged.json()) as { access_token: string };
    if (await introspect(accessToken)) survivors += 1;
  }
  assert.ok(issued > 10, 'the race covers issued tokens');
  assert.equal(survivors, 0, 'an access token issued while its Session was being deleted stays active after sign-out');
});

test('sign-out revokes every session-bound access token, not only the first adapter page', { timeout: 120_000 }, async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const fixture = await startBetterAuthFixture({ databaseUrl });
  t.after(() => fixture.close());
  const database = new Pool({ connectionString: databaseUrl });
  t.after(() => database.end());
  const auth = `${fixture.apiOrigin}/api/auth`;
  const cookie = await fixture.createFreshOwnerSession();
  const tokens = await fixture.issueOwnerOAuthTokens();
  const siblingCookie = await fixture.createFreshOwnerSession();
  const sibling = await fixture.issueOwnerOAuthTokens();
  const hash = (token: string) => createHash('sha256').update(token).digest('base64url');
  // Use the actual issued row and the existing schema: only the identity and token hash differ.
  // The provider's unsorted first page may contain any 100 rows, so inspect every seeded identity.
  const rawTokens = Array.from({ length: 101 }, () => randomBytes(32).toString('base64url'));
  const ids = rawTokens.map(() => randomUUID());
  const inserted = await database.query(
    `INSERT INTO codexia_auth."oauthAccessToken"
     SELECT (jsonb_populate_record(NULL::codexia_auth."oauthAccessToken", to_jsonb(t) || jsonb_build_object('id', copy.id, 'token', copy.token))).*
     FROM codexia_auth."oauthAccessToken" t CROSS JOIN unnest($2::text[], $3::text[]) AS copy(id, token)
     WHERE t.token = $1`,
    [hash(tokens.accessToken), ids, rawTokens.map(hash)],
  );
  assert.equal(inserted.rowCount, ids.length);
  // A downscoped refresh grant can be session-bound; the original offline grant must survive.
  const refreshIds = ids.map(() => randomUUID());
  const insertedRefresh = await database.query(
    `INSERT INTO codexia_auth."oauthRefreshToken"
     SELECT (jsonb_populate_record(NULL::codexia_auth."oauthRefreshToken", to_jsonb(t) || jsonb_build_object('id', copy.id, 'token', copy.token, 'scopes', jsonb_build_array($4::text)))).*
     FROM codexia_auth."oauthRefreshToken" t CROSS JOIN unnest($2::text[], $3::text[]) AS copy(id, token)
     WHERE t.token = $1`,
    [hash(tokens.refreshToken), refreshIds, refreshIds.map(hash), CODEXIA_OWNER_SCOPE],
  );
  assert.equal(insertedRefresh.rowCount, refreshIds.length);
  const status = async (accessToken: string) => {
    const response = await fetch(`${auth}/oauth2/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: fixture.introspectionClientId,
        client_secret: fixture.introspectionClientSecret,
        token: accessToken,
      }),
    });
    return ((await response.json()) as { active: boolean }).active;
  };
  const lastToken = rawTokens.at(-1);
  assert.ok(lastToken);
  assert.equal(await status(lastToken), true);
  const signOut = () =>
    fetch(`${auth}/sign-out`, {
      method: 'POST',
      headers: { cookie, origin: fixture.apiOrigin, 'content-type': 'application/json' },
      body: '{}',
    });
  // Inject a write failure at the actual revocation boundary. Better Auth must not report a successful logout.
  await database.query(
    'ALTER TABLE codexia_auth."oauthAccessToken" ADD CONSTRAINT fixture_revoke_failure CHECK (revoked IS NULL) NOT VALID',
  );
  try {
    const failed = await signOut();
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.has('set-cookie'), false);
    assert.equal(await status(tokens.accessToken), true);
  } finally {
    await database.query('ALTER TABLE codexia_auth."oauthAccessToken" DROP CONSTRAINT fixture_revoke_failure');
  }
  assert.equal((await signOut()).status, 200);
  const remaining = await database.query<{ token: string }>(
    'SELECT token FROM codexia_auth."oauthAccessToken" WHERE id = ANY($1::text[]) AND revoked IS NULL',
    [ids],
  );
  assert.equal(remaining.rowCount, 0, 'every token bound to the deleted Session is revoked before its foreign key is cleared');
  const remainingRefresh = await database.query(
    'SELECT id FROM codexia_auth."oauthRefreshToken" WHERE id = ANY($1::text[]) AND revoked IS NULL',
    [refreshIds],
  );
  assert.equal(remainingRefresh.rowCount, 0, 'session-bound refresh tokens are also revoked without disturbing the offline grant');
  assert.equal(await status(tokens.accessToken), false);
  assert.equal(await status(lastToken), false);
  assert.equal(await status(sibling.accessToken), true);
  assert.equal((await fetch(`${fixture.apiOrigin}/api/session`, { headers: { cookie: siblingCookie } })).status, 200);
  // The offline grant remains usable and the Provider may issue a new, legitimately unbound access token.
  const refresh = await fetch(`${auth}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: fixture.iosClientId, refresh_token: tokens.refreshToken }),
  });
  assert.equal(refresh.status, 200, await refresh.clone().text());
  const refreshed = (await refresh.json()) as { access_token: string };
  assert.equal(await status(refreshed.access_token), true);
  // A valid Session can still renew through the SDK's official POST refresh, not through the read-side lookup.
  const nearingExpiry = await fixture.createFreshOwnerSession();
  const oldExpiry = Date.now() + 60_000;
  await fixture.setOwnerSessionExpiresAt(nearingExpiry, oldExpiry);
  const readSession = await fetch(`${auth}/get-session`, { headers: { cookie: nearingExpiry } });
  assert.equal(readSession.status, 200);
  const beforeRefresh = (await readSession.json()) as { needsRefresh: boolean; session: { expiresAt: string } };
  assert.equal(beforeRefresh.needsRefresh, true);
  assert.equal(Date.parse(beforeRefresh.session.expiresAt), oldExpiry);
  const renewal = await fetch(`${auth}/get-session`, {
    method: 'POST',
    headers: { cookie: nearingExpiry, origin: fixture.apiOrigin, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(renewal.status, 200);
  assert.ok(renewal.headers.has('set-cookie'), 'the official renewal also extends the Cookie');
  const renewed = (await renewal.json()) as { session: { expiresAt: string } };
  assert.ok(Date.parse(renewed.session.expiresAt) > oldExpiry);
  const expiringCookie = await fixture.createFreshOwnerSession();
  const expiring = await fixture.issueOwnerOAuthTokens();
  await fixture.setOwnerSessionExpiresAt(expiringCookie, 1);
  assert.equal((await fetch(`${fixture.apiOrigin}/api/session`, { headers: { cookie: expiringCookie } })).status, 401);
  const expiredBinding = await database.query<{ sessionId: string | null }>(
    'SELECT "sessionId" FROM codexia_auth."oauthAccessToken" WHERE token = $1',
    [hash(expiring.accessToken)],
  );
  assert.ok(expiredBinding.rows[0]?.sessionId, 'read-only expiry admission must not clear the Session foreign key');
  assert.equal(await status(expiring.accessToken), false);
  // Only the Provider's official POST refresh may clean up the expired Session, under the same writer lock.
  const refreshExpired = await fetch(`${auth}/get-session`, {
    method: 'POST',
    headers: { cookie: expiringCookie, origin: fixture.apiOrigin, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(refreshExpired.status, 200);
  const closedBinding = await database.query<{ sessionId: string | null; revoked: Date | null }>(
    'SELECT "sessionId", revoked FROM codexia_auth."oauthAccessToken" WHERE token = $1',
    [hash(expiring.accessToken)],
  );
  assert.equal(closedBinding.rows[0]?.sessionId, null);
  assert.ok(closedBinding.rows[0]?.revoked);
  assert.equal(await status(expiring.accessToken), false);
});

for (const forceBackendClose of [true, false]) {
  const shutdownMode = forceBackendClose ? 'forced' : 'graceful';
  test(`Better Auth fixture teardown closes an active proxied response with ${shutdownMode} backend shutdown`, async () => {
    const { createServer: createHttpServer } = await import('node:http');
    const { setTimeout: deadline } = await import('node:timers/promises');
    const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
    assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
    const fixture = await startBetterAuthFixture({
      databaseUrl,
      createApiServer: () => {
        const server = createHttpServer((_, response) => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('data: fixture-ready\n\n');
        });
        if (forceBackendClose) {
          const close = server.close.bind(server);
          server.close = callback => {
            close(callback);
            server.closeAllConnections();
            return server;
          };
        }
        // The graceful variant deliberately leaves the stream open until
        // the proxy cancels its upstream request. A backend-first shutdown
        // cannot complete while the client remains connected.
        return server;
      },
    });
    const request = new AbortController();
    let closing: Promise<void> | undefined;
    try {
      const response = await fetch(fixture.apiOrigin, { signal: request.signal });
      assert.equal(response.status, 200);
      const chunk = await response.body?.getReader().read();
      assert.equal(new TextDecoder().decode(chunk?.value), 'data: fixture-ready\n\n');
      closing = fixture.close();
      assert.equal(
        await Promise.race([closing.then(() => true), deadline(2_000, false, { ref: false })]),
        true,
        'fixture teardown waited for a client that had not yet been disposed',
      );
    } finally {
      request.abort();
      await (closing ?? fixture.close());
    }
  });
}

test('Better Auth fails closed within a bounded wait while its database refuses connections, then recovers', {
  timeout: 60_000,
}, async () => {
  const { Pool } = await import('pg');
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const database = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  // ALLOW_CONNECTIONS cannot be changed from the database itself, so administer it through the maintenance database.
  const maintenanceUrl = new URL(databaseUrl);
  maintenanceUrl.pathname = '/postgres';
  const admin = new Pool({ connectionString: maintenanceUrl.href, max: 1 });
  admin.on('error', () => undefined);
  const fixture = await startBetterAuthFixture({ databaseUrl });
  let authorization = '';
  const session = () => fetch(`${fixture.apiOrigin}/api/session`, { headers: { authorization } });
  let refusing = false;
  try {
    authorization = `Bearer ${(await fixture.issueIosOAuthTokens()).accessToken}`;
    assert.equal((await session()).status, 200, 'the owner session is valid while PostgreSQL is reachable');
    // Refuse new connections and drop the pool's idle ones: the next lookup must wait on a dead database.
    await admin.query(`ALTER DATABASE "${database}" ALLOW_CONNECTIONS false`);
    refusing = true;
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [database]);
    const startedAt = Date.now();
    const denied = await session();
    assert.notEqual(denied.status, 200, 'authentication must not succeed without the database');
    assert.ok(denied.status === 401 || denied.status === 503, `fail closed with 401/503, got ${denied.status}`);
    assert.ok(Date.now() - startedAt < 30_000, 'the failed lookup returns within the finite wait budget');
    await admin.query(`ALTER DATABASE "${database}" ALLOW_CONNECTIONS true`);
    refusing = false;
    assert.equal((await session()).status, 200, 'the pool reconnects after the database accepts connections again');
  } finally {
    if (refusing) await admin.query(`ALTER DATABASE "${database}" ALLOW_CONNECTIONS true`);
    await fixture.close();
    await admin.end();
  }
});

test('the local inference WebSocket upgrade rejects before opening a connection', { timeout: 60_000 }, async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.equal(process.env.CODEXIA_AUTH_TEST_DISPOSABLE, '1');
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const fixture = await startBetterAuthFixture({
    databaseUrl,
    usePostgresPersistence: true,
    includeMcp: true,
    apiHostname: 'codexia-mcp-fixture.test',
  });
  t.after(() => fixture.close());
  const backend = fixture.backendOrigin();
  const cookie = await fixture.createFreshOwnerSession();
  const upgradeStatus = (path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`${backend.replace('http:', 'ws:')}${path}`, { headers });
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.once('open', () => {
        socket.close();
        resolve(101);
      });
      socket.once('error', reject);
    });
  const path = `/api/projects/${randomUUID()}/local-inference`;
  // The API trusts the public proxy, so the backend receives the configured public Origin, Host and forwarded protocol.
  const sameOrigin = { origin: fixture.apiOrigin, host: new URL(fixture.apiOrigin).host, 'x-forwarded-proto': 'https' };

  assert.equal(
    await upgradeStatus('/api/projects/x/other', { ...sameOrigin, cookie }),
    404,
    'only the local inference path is upgradeable',
  );
  assert.equal(await upgradeStatus(path, { cookie, host: sameOrigin.host }), 403, 'a missing Origin is rejected');
  assert.equal(
    await upgradeStatus(path, { ...sameOrigin, cookie, origin: 'https://untrusted.example' }),
    403,
    'a foreign Origin is rejected',
  );
  assert.equal(await upgradeStatus(path, { ...sameOrigin, cookie, authorization: 'Bearer token' }), 403, 'bearer credentials are rejected');
  assert.equal(
    await upgradeStatus('/api/projects/%00/local-inference', { ...sameOrigin, cookie }),
    400,
    'an invalid project id is rejected',
  );
  assert.equal(await upgradeStatus(path, sameOrigin), 401, 'an owner session is required');
  assert.equal(
    await upgradeStatus(path, { ...sameOrigin, cookie }),
    404,
    'a profile without the MCP and Assistant modules has no local inference',
  );
});
