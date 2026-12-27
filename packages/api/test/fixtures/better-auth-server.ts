import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  request as nodeHttpRequest,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Duplex, pipeline } from 'node:stream';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { CODEXIA_OWNER_SCOPE } from '@codexia/contracts';
import { CoreStore } from '@codexia/core';
import type { ProjectId } from '@codexia/persistence-contracts';
import {
  createPostgresPersistence,
  initializeFreshPostgresSchema,
  inspectPostgresSchema,
  type SchemaRoleOptions,
} from '@codexia/persistence-postgres';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Pool } from 'pg';
import { createBetterAuthRuntime } from '../../src/better-auth.js';
import { createBetterAuthBootstrap } from '../../src/bootstrap-auth.js';
import type { EventStreamClock } from '../../src/event-streams.js';
import type { ApiServerOptions } from '../../src/server.js';
import { createServer } from '../../src/server.js';

export interface BetterAuthFixtureOptions {
  readonly databaseUrl: string;
  readonly staticDirectory?: string;
  readonly consoleEntryPaths?: ReadonlySet<string>;
  readonly apiPort?: number;
  /** Use localhost for browser acceptance that performs real WebAuthn. */
  readonly apiHostname?: 'localhost' | '127.0.0.1' | 'codexia-mcp-fixture.test';
  readonly usePostgresPersistence?: boolean;
  /** Register a real MCP client with a single assigned PostgreSQL project. */
  readonly includeMcp?: boolean;
  /** Forward HTTP Upgrade to the same disposable API backend as regular requests. */
  readonly enableLocalInferenceUpgrade?: boolean;
  readonly desktopConnectSrc?: string;
  /** A caller-owned store and pool that the fixture does not replace or close. */
  readonly domain?: Pick<ApiServerOptions, 'store' | 'persistence'>;
  readonly createApiServer?: typeof createServer;
  readonly observeApiServer?: (server: Server) => void;
  readonly eventStreamClock?: EventStreamClock;
  readonly appProfile?: Pick<ApiServerOptions, 'profile' | 'runtimeOptions'>;
  /** Run schema initialization in this disposable PostgreSQL container (`pnpm ui:preview`). */
  readonly pgschemaContainer?: SchemaRoleOptions['pgschemaContainer'];
  readonly registerInBrowser?: (bootstrapOrigin: string) => Promise<BootstrapRegistration>;
}

/** A fixture handle that the surrounding scenario has already created; absence is a fixture defect. */
function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`Auth fixture ${name} is not available`);
  return value;
}

export interface BootstrapRegistration {
  readonly ownerSubject: string;
  readonly mcpClientId?: string;
  readonly mcpProjectId?: string;
  readonly unassignedMcpProjectId?: string;
  readonly iosClientId: string;
  readonly introspectionClientId: string;
}

export interface BetterAuthFixture {
  readonly apiOrigin: string;
  /** Loopback origin of the real API server behind the public proxy, for observing early rejections the proxy cannot relay. */
  backendOrigin(): string;
  readonly tlsCaCertificate?: string;
  readonly issuer: string;
  readonly audience: string;
  readonly mcpResource: string;
  readonly idpIssuer: string;
  readonly iosClientId: string;
  readonly upstreamOidcIssuer: string;
  readonly mcpClientId?: string;
  readonly mcpProjectId?: string;
  readonly unassignedMcpProjectId?: string;
  readonly foreignClientId: string;
  readonly ownerSubject: string;
  readonly introspectionClientId: string;
  readonly introspectionClientSecret: string;
  ownerSessionCookie(): string;
  setOwnerSessionExpiresAt(cookie: string, expiresAt: number): Promise<void>;
  setOwnerAccessTokenExpiresAt(cookie: string, expiresAt: number): Promise<void>;
  expireOwnerFreshProof(): Promise<void>;
  issueOwnerAccessToken(): Promise<string>;
  issueOwnerOAuthTokens(): Promise<{ accessToken: string; refreshToken: string }>;
  prepareOwnerAuthorizationCode(scopes?: string): Promise<() => Promise<Response>>;
  issueIosOAuthTokens(): Promise<{ accessToken: string; refreshToken: string }>;
  createFreshOwnerSession(): Promise<string>;
  ageOwnerSession(): Promise<void>;
  issueForeignClientAccessToken(): Promise<string>;
  issueMcpAccessToken(clientId?: string, scopes?: string): Promise<{ accessToken: string; refreshToken: string }>;
  prepareMcpAuthorizationCode(): Promise<() => Promise<Response>>;
  refreshMcpAccessToken(refreshToken: string): Promise<{ accessToken: string; refreshToken: string }>;
  restartApi(): Promise<void>;
  close(): Promise<void>;
}

export const FIXTURE_MCP_CLIENT_ID = 'https://mcp-client.example.com/oauth/client.json';
export const FIXTURE_OTHER_MCP_CLIENT_ID = 'https://mcp-client.example.com/oauth/other-client.json';
export const FIXTURE_MCP_REDIRECT_URI = 'https://mcp-client.example.com/callback';

export function assertDisposableAuthFixtureDatabaseUrl(connectionString: string): void {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('Better Auth fixture requires a PostgreSQL URL for a disposable loopback test database');
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  const databaseName = decodeURIComponent(url.pathname.slice(1));
  const isolatedCiDatabase = process.env.CI === 'true' && hostname === 'postgres' && /^codexia_ci_[a-f0-9]{32}$/u.test(databaseName);
  const explicitlyOptedLoopbackDatabase =
    process.env.CODEXIA_AUTH_TEST_DISPOSABLE === '1' &&
    new Set(['localhost', '127.0.0.1', '::1']).has(hostname) &&
    (new Set(['codexia_auth_test', 'codexia_web_oauth_test', 'codexia_passkey_virtual']).has(databaseName) ||
      /^codexia_perf_[a-z0-9_-]+$/u.test(databaseName) ||
      /^codexia_e2e_compat_[a-z0-9_]+$/u.test(databaseName));
  if (
    !new Set(['postgres:', 'postgresql:']).has(url.protocol) ||
    (!explicitlyOptedLoopbackDatabase && !isolatedCiDatabase) ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Better Auth fixture requires an explicitly opted-in disposable loopback auth database or uniquely named disposable CI database',
    );
  }
}

interface IdpCodeState {
  readonly nonce: string;
  readonly challenge: string;
}

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Fixture listener did not bind a TCP port'));
      resolve(address.port);
    });
  });
}

function listenOnLoopbackAlias(server: Server, port: number, hostname: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Fixture loopback listener did not bind a TCP port'));
      resolve(address.port);
    });
  });
}

function listenHttps(server: HttpsServer, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Fixture HTTPS listener did not bind a TCP port'));
      resolve(address.port);
    });
  });
}

function proxyApiRequests(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  backendPort: () => number | undefined,
  useTls: boolean,
  desktopConnectSrc?: string,
  consoleEntryPaths?: ReadonlySet<string>,
): void {
  const port = backendPort();
  if (!port) {
    outgoing.writeHead(503);
    outgoing.end();
    return;
  }
  const host = incoming.headers.host;
  const headers = useTls
    ? { ...incoming.headers, 'x-forwarded-proto': 'https', ...(host ? { 'x-forwarded-host': host } : {}) }
    : incoming.headers;
  const pathname = incoming.url?.split('?', 1)[0] ?? '';
  const isConsoleEntry = (incoming.method === 'GET' || incoming.method === 'HEAD') && consoleEntryPaths?.has(pathname);
  // The backend is replaced on restartApi(); never reuse a pooled socket to the retired listener.
  const upstream = nodeHttpRequest(
    { hostname: '127.0.0.1', port, method: incoming.method, path: isConsoleEntry ? '/desktop/' : incoming.url, headers, agent: false },
    response => {
      const responseHeaders = response.headers;
      const policy = responseHeaders['content-security-policy'];
      if (
        desktopConnectSrc &&
        (pathname === '/desktop' || pathname.startsWith('/desktop/')) &&
        responseHeaders['content-type']?.startsWith('text/html') &&
        typeof policy === 'string' &&
        !/(?:^|;)\s*connect-src\s/u.test(policy)
      ) {
        responseHeaders['content-security-policy'] = `${policy}; ${desktopConnectSrc}`;
      }
      outgoing.writeHead(response.statusCode ?? 502, responseHeaders);
      // Propagate interrupted backend streams so the proxy can close before its client is disposed.
      pipeline(response, outgoing, () => {});
    },
  );
  upstream.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end();
  });
  incoming.on('aborted', () => upstream.destroy());
  outgoing.on('close', () => {
    if (!outgoing.writableEnded) upstream.destroy();
  });
  incoming.pipe(upstream);
}

// Transport only. The canonical API decides the path, Host, Origin, session, and project.
function forwardFixtureUpgrade(incoming: IncomingMessage, client: Duplex, head: Buffer, port: number): void {
  const upstream = connect(port, '127.0.0.1');
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.once('close', () => upstream.destroy());
  upstream.once('close', () => {
    if (!upstream.readableEnded) client.destroy();
  });
  const headers: string[] = [];
  for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
    headers.push(`${incoming.rawHeaders[i]}: ${incoming.rawHeaders[i + 1]}`);
  }
  upstream.write([`${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}`, ...headers, '', ''].join('\r\n'), 'latin1');
  upstream.write(head);
  client.pipe(upstream);
  upstream.pipe(client);
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
}

// The disposable public proxy is not a production server. Once the fixture
// is being destroyed, stop admitting requests and disconnect its clients;
// the outgoing close handler also cancels their upstream requests. Waiting
// for an active browser response before closing its browser can deadlock.
function closeFixtureProxy(server: Server): Promise<void> {
  const drained = close(server);
  server.closeAllConnections();
  return drained;
}

async function observeFixtureClose(stage: string, action: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  if (process.env.CI === 'true') {
    console.log(JSON.stringify({ phase: 'auth-fixture-close', stage, status: 'started' }));
  }
  await action();
  if (process.env.CI === 'true') {
    console.log(
      JSON.stringify({ phase: 'auth-fixture-close', stage, status: 'completed', durationMs: Math.round(performance.now() - started) }),
    );
  }
}

function bodyChunks(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function sendJson(response: ServerResponse, value: unknown, status = 200): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

function cookieJar() {
  const values = new Map<string, string>();
  return {
    remember(response: Response) {
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';', 1)[0] ?? '';
        const index = pair.indexOf('=');
        if (index > 0) values.set(pair.slice(0, index), pair.slice(index + 1));
      }
    },
    header() {
      return [...values].map(([key, value]) => `${key}=${value}`).join('; ');
    },
  };
}

function coreStoreForAuthFixture(): CoreStore {
  return {
    async createProject({ title }: { title: string }) {
      return { id: 'fixture-project', title, version: 1 };
    },
    async status() {
      return { projectId: 'fixture-project', projectVersion: 1, state: 'durable' };
    },
    async observe() {
      return { snapshot: { projectId: 'fixture-project', projectVersion: 1 }, observedAt: new Date().toISOString(), state: 'fresh' };
    },
  } as unknown as CoreStore;
}

function persistenceForAuthFixture(): ApiServerOptions['persistence'] {
  return {
    async checkHealth() {},
    async read<T>(read: (reader: { getProject(id: string): Promise<unknown> }) => Promise<T>) {
      return read({
        async getProject() {
          return null;
        },
      });
    },
  } as unknown as ApiServerOptions['persistence'];
}

export async function startBetterAuthFixture(options: BetterAuthFixtureOptions): Promise<BetterAuthFixture> {
  assertDisposableAuthFixtureDatabaseUrl(options.databaseUrl);
  if (options.domain && options.usePostgresPersistence) {
    throw new Error('Select either caller-owned domain persistence or fixture-owned PostgreSQL persistence');
  }
  const previousNodeEnv = process.env.NODE_ENV;
  const restoreNodeEnv = () => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  };
  let restoreFixtureDns: (() => void) | undefined;
  let restoreFixtureTls: (() => void) | undefined;
  const codes = new Map<string, IdpCodeState>();
  const subject = `fixture-owner-${randomUUID()}`;
  const email = `${subject}@example.test`;
  let upstreamSubject = subject;
  let idpIssuer = '';
  let ownerSubject = '';
  let apiServer: Server | undefined;
  let apiProxyServer: Server | undefined;
  let apiBackendPort: number | undefined;
  const upgradeClients = new Set<Duplex>();
  function closeApiProxy(server: Server): Promise<void> {
    const drained = closeFixtureProxy(server);
    for (const client of upgradeClients) client.destroy();
    return drained;
  }
  let tlsDirectory: string | undefined;
  let bootstrapServer: Server | undefined;
  let idpServer: Server | undefined;
  let runtime: ReturnType<typeof createBetterAuthRuntime> | undefined;
  let bootstrapPool: Pool | undefined;
  let bootstrap: ReturnType<typeof createBetterAuthBootstrap> | undefined;
  let hostDatabase: Pool | undefined;
  let domainPersistence: ApiServerOptions['persistence'] | undefined;
  let domainStore: CoreStore | undefined;
  try {
    process.env.NODE_ENV = 'test';
    // Only the MCP OAuth fixture serves TLS; the ordinary fixture and `pnpm ui:preview` need no openssl.
    let tls: { certificate: Buffer; privateKey: Buffer } | undefined;
    if (options.includeMcp) {
      tlsDirectory = await mkdtemp(join(tmpdir(), 'codexia-auth-fixture-tls-'));
      const certificatePath = join(tlsDirectory, 'certificate.pem');
      const privateKeyPath = join(tlsDirectory, 'private-key.pem');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          privateKeyPath,
          '-out',
          certificatePath,
          '-days',
          '1',
          '-subj',
          '/CN=127.0.0.1',
          '-addext',
          'subjectAltName=DNS:localhost,DNS:codexia-mcp-fixture.test,IP:127.0.0.1',
          '-addext',
          'basicConstraints=critical,CA:TRUE',
        ],
        { stdio: 'ignore' },
      );
      tls = { certificate: await readFile(certificatePath), privateKey: await readFile(privateKeyPath) };
    }
    if (tls) {
      const previousFixtureCertificates = getCACertificates('default');
      setDefaultCACertificates([...previousFixtureCertificates, tls.certificate]);
      restoreFixtureTls = () => setDefaultCACertificates(previousFixtureCertificates);
      const originalLookup = dns.lookup;
      dns.lookup = ((hostname: string, ...args: unknown[]) => {
        if (hostname === 'codexia-mcp-fixture.test') {
          const callback = args.at(-1) as (...callbackArgs: unknown[]) => void;
          const optionsArg = args[0];
          const address = '127.0.0.1';
          if (typeof optionsArg === 'function') (optionsArg as (error: null, address: string, family: number) => void)(null, address, 4);
          else if (typeof optionsArg === 'object' && optionsArg !== null && 'all' in optionsArg && (optionsArg as { all?: boolean }).all)
            callback(null, [{ address, family: 4 }]);
          else callback(null, address, 4);
          return;
        }
        return (originalLookup as (...lookupArgs: unknown[]) => unknown)(hostname, ...args);
      }) as typeof dns.lookup;
      syncBuiltinESMExports();
      restoreFixtureDns = () => {
        dns.lookup = originalLookup;
        syncBuiltinESMExports();
      };
    }
    const idpKeyPair = await generateKeyPair('RS256');
    const idpPublicJwk = { ...(await exportJWK(idpKeyPair.publicKey)), kid: 'codexia-fixture-idp-key', use: 'sig', alg: 'RS256' };
    const idpHandler = async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url ?? '/', idpIssuer);
      if (url.pathname === '/.well-known/openid-configuration') {
        sendJson(response, {
          issuer: idpIssuer,
          authorization_endpoint: `${idpIssuer}/authorize`,
          token_endpoint: `${idpIssuer}/token`,
          userinfo_endpoint: `${idpIssuer}/userinfo`,
          jwks_uri: `${idpIssuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
          code_challenge_methods_supported: ['S256'],
        });
      } else if (url.pathname === '/jwks') {
        sendJson(response, { keys: [idpPublicJwk] });
      } else if (url.pathname === '/authorize') {
        const state = url.searchParams.get('state');
        const nonce = url.searchParams.get('nonce');
        const challenge = url.searchParams.get('code_challenge');
        if (!state || !nonce || !challenge || url.searchParams.get('code_challenge_method') !== 'S256') {
          sendJson(response, { error: 'invalid_request' }, 400);
          return;
        }
        const code = randomUUID();
        const codeState = { nonce, challenge };
        codes.set(code, codeState);
        const callback = new URL(url.searchParams.get('redirect_uri') ?? '');
        callback.searchParams.set('code', code);
        callback.searchParams.set('state', state);
        response.statusCode = 302;
        response.setHeader('location', callback.toString());
        response.end();
      } else if (url.pathname === '/token') {
        const form = new URLSearchParams((await bodyChunks(request)).toString('utf8'));
        const code = form.get('code') ?? '';
        const codeState = codes.get(code);
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (!codeState || !verifier || challenge !== codeState.challenge) {
          sendJson(response, { error: 'invalid_grant' }, 400);
          return;
        }
        codes.delete(code);
        const idToken = await new SignJWT({ email, email_verified: true, name: 'Codexia Fixture Owner', nonce: codeState.nonce })
          .setProtectedHeader({ alg: 'RS256', kid: idpPublicJwk.kid })
          .setIssuer(idpIssuer)
          .setAudience('codexia-fixture-client')
          .setSubject(upstreamSubject)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(idpKeyPair.privateKey);
        sendJson(response, { access_token: 'fixture-upstream-access-token', token_type: 'Bearer', expires_in: 300, id_token: idToken });
      } else if (url.pathname === '/userinfo') {
        sendJson(response, { sub: upstreamSubject, email, email_verified: true, name: 'Codexia Fixture Owner' });
      } else {
        response.statusCode = 404;
        response.end();
      }
    };
    idpServer = tls ? createHttpsServer({ cert: tls.certificate, key: tls.privateKey }, idpHandler) : createHttpServer(idpHandler);
    const idpPort = options.includeMcp ? await listenHttps(idpServer as HttpsServer) : await listen(idpServer);
    idpIssuer = `${options.includeMcp ? 'https' : 'http'}://127.0.0.1:${idpPort}`;
    let publicPort = 0;
    const proxyHandler = (request: IncomingMessage, response: ServerResponse) =>
      proxyApiRequests(
        request,
        response,
        () => apiBackendPort,
        options.includeMcp === true,
        options.desktopConnectSrc,
        options.consoleEntryPaths,
      );
    apiProxyServer = tls ? createHttpsServer({ cert: tls.certificate, key: tls.privateKey }, proxyHandler) : createHttpServer(proxyHandler);
    // This is the Full local HTTP preview path, not the separate MCP HTTPS fixture.
    if (options.enableLocalInferenceUpgrade && !tls) {
      apiProxyServer.on('upgrade', (incoming, socket, head) => {
        if (!apiBackendPort || incoming.headers.upgrade?.toLowerCase() !== 'websocket') {
          socket.destroy();
          return;
        }
        upgradeClients.add(socket);
        socket.once('close', () => upgradeClients.delete(socket));
        forwardFixtureUpgrade(incoming, socket, head, apiBackendPort);
      });
    }
    publicPort = options.includeMcp
      ? await listenHttps(apiProxyServer as HttpsServer, options.apiPort ?? 0)
      : await listen(apiProxyServer, options.apiPort ?? 0);
    const apiOrigin = `${options.includeMcp ? 'https' : 'http'}://${options.apiHostname ?? '127.0.0.1'}:${publicPort}`;
    const issuer = `${apiOrigin}/api/auth`;
    const audience = `${apiOrigin}/api`;
    const mcpResource = `${apiOrigin}/mcp`;

    // Production initializes the application schemas before the independent Better Auth schema exists.
    if (options.usePostgresPersistence) {
      // Only a database explicitly cloned by the CI fixture may reuse its schema.
      const database = new URL(options.databaseUrl);
      const clonedDatabase = process.env.CODEXIA_E2E_TEMPLATE_DATABASE;
      if (
        clonedDatabase &&
        database.pathname === `/${clonedDatabase}` &&
        process.env.CI === 'true' &&
        process.env.CODEXIA_E2E_SHARD &&
        database.hostname === 'postgres' &&
        /^codexia_ci_[a-f0-9]{32}$/u.test(clonedDatabase)
      ) {
        if ((await inspectPostgresSchema(options.databaseUrl)).state !== 'converged') {
          throw new Error('Cloned browser database does not have the converged application schema');
        }
      } else {
        await initializeFreshPostgresSchema(
          options.databaseUrl,
          options.pgschemaContainer ? { pgschemaContainer: options.pgschemaContainer } : {},
        );
      }
    }

    bootstrapPool = new Pool({ connectionString: options.databaseUrl });
    await bootstrapPool.query('CREATE SCHEMA IF NOT EXISTS codexia_auth');
    await bootstrapPool.end();
    bootstrapPool = undefined;

    const ownerClientIds: string[] = ['fixture-owner-client-pending-registration'];
    const runtimeConfig = {
      databaseUrl: options.databaseUrl,
      publicOrigin: apiOrigin,
      oidcIssuer: idpIssuer,
      oidcClientId: 'codexia-fixture-client',
      oidcClientSecret: 'fixture-oidc-client-secret-with-sufficient-length',
      oidcAllowedOrigins: [idpIssuer],
      authSecret: 'codexia-fixture-auth-secret-at-least-32-bytes-long',
      oauthIntrospectionClientId: 'fixture-introspector-pending-registration',
      oauthIntrospectionClientSecret: 'fixture-introspector-secret-placeholder-32-long',
      ownerSubject: '',
      ownerClientIds,
      existingProjectIds: async (ids: readonly string[]) =>
        required(options.domain?.persistence ?? domainPersistence, 'domainPersistence').read(async reader => {
          const found = await required(reader.listProjectPage, 'listProjectPage').call(reader, ids.length, undefined, ids as ProjectId[]);
          return found.map(project => project.id);
        }),
      fetchMetadataForTests: (async input => {
        const url = input instanceof Request ? input.url : String(input);
        if (url !== FIXTURE_MCP_CLIENT_ID && url !== FIXTURE_OTHER_MCP_CLIENT_ID) return new Response(null, { status: 404 });
        return Response.json({
          client_id: url,
          client_name: 'Codexia Fixture MCP Public Client',
          redirect_uris: [FIXTURE_MCP_REDIRECT_URI],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: 'mcp:read mcp:compute mcp:propose offline_access',
        });
      }) satisfies typeof fetch,
      allowInsecureLoopbackForTests: true,
    };
    runtime = createBetterAuthRuntime(runtimeConfig);
    await (await runtime.auth.$context).runMigrations();
    // A reused disposable database must not keep a provider selection that points at an earlier fixture's IdP.
    await runtime.pool.query('DELETE FROM codexia_auth.owner_oidc_state; DELETE FROM codexia_auth."ssoProvider"');

    if (options.usePostgresPersistence) {
      domainPersistence = createPostgresPersistence(options.databaseUrl);
      domainStore = new CoreStore({ persistence: domainPersistence });
    }

    let mcpProjectId: string | undefined;
    let unassignedMcpProjectId: string | undefined;
    if (options.includeMcp) {
      if (!domainStore || !domainPersistence) throw new Error('MCP OAuth fixture requires PostgreSQL Core persistence');
      mcpProjectId = (await domainStore.createProject({ title: 'MCP OAuth assigned project' })).id;
      unassignedMcpProjectId = (await domainStore.createProject({ title: 'MCP OAuth unassigned project' })).id;
    }

    const makeApi = (): Server => {
      // Lazy pool: stub-persistence fixtures never open a connection unless a job route is used.
      hostDatabase ??= new Pool({ connectionString: options.databaseUrl ?? process.env.CODEXIA_TEST_DATABASE_URL });
      const server = (options.createApiServer ?? createServer)({
        profile: 'core',
        ...options.appProfile,
        store: options.domain?.store ?? domainStore ?? coreStoreForAuthFixture(),
        persistence: options.domain?.persistence ?? domainPersistence ?? persistenceForAuthFixture(),
        staticDir: options.staticDirectory ?? process.cwd(),
        hostDatabase,
        betterAuth: required(runtime, 'runtime'),
        ...(options.eventStreamClock ? { eventStreamClock: options.eventStreamClock } : {}),
        ...(options.includeMcp ? { trustProxy: true } : {}),
        oauthOwner: {
          issuer,
          audience,
          ownerSubject,
          requiredScopes: [CODEXIA_OWNER_SCOPE],
          allowedClientIds: ownerClientIds,
          introspectAccessToken: required(runtime, 'runtime').introspectAccessToken,
          allowInsecureLoopbackForTests: true,
        },
        ...(options.includeMcp
          ? {
              oauthMcp: {
                issuer,
                audience: mcpResource,
                ownerSubject,
                ownerClientIds,
                projectIdsFor: (clientId: string) => required(runtime, 'runtime').mcpClientProjectIds(clientId),
                introspectAccessToken: required(runtime, 'runtime').introspectAccessToken,
              },
            }
          : {}),
      });
      options.observeApiServer?.(server);
      return server;
    };

    const bootstrapOrigin =
      'http://127.0.0.1:' +
      (await (async () => {
        const probe = createHttpServer();
        const port = await listen(probe);
        await close(probe);
        return port;
      })());
    bootstrap = createBetterAuthBootstrap(
      {
        ...runtimeConfig,
        publicOrigin: bootstrapOrigin,
        apiAudience: audience,
        ownerClientIds: [`fixture-ios-${randomUUID()}`],
        oauthIntrospectionClientId: `fixture-introspection-${randomUUID()}`,
      },
      { ownerOidcSubject: subject },
    );
    bootstrapServer = createHttpServer(bootstrap.listener);
    await listenOnLoopbackAlias(bootstrapServer, Number(new URL(bootstrapOrigin).port), '127.0.0.1');
    const cookie = cookieJar();
    const postBootstrap = (path: string, headers: HeadersInit = {}) =>
      fetch(bootstrapOrigin + path, {
        method: 'POST',
        redirect: 'manual',
        headers: { origin: bootstrapOrigin, cookie: cookie.header(), ...headers },
      });
    if ((await postBootstrap('/api/auth/passkey/verify-registration')).status !== 404) {
      throw new Error('OIDC-only bootstrap exposed a Passkey ceremony on its temporary hostname');
    }
    if ((await postBootstrap('/register')).status !== 401) throw new Error('Bootstrap accepted a request without an IdP session');
    if ((await postBootstrap('/login', { origin: apiOrigin })).status !== 403) throw new Error('Bootstrap accepted a foreign origin');
    async function signIntoBootstrap(): Promise<void> {
      const signIn = await postBootstrap('/login');
      cookie.remember(signIn);
      const signInHtml = await signIn.text();
      const link = signInHtml.match(/href="([^"]+)"/u)?.[1];
      if (!link) throw new Error(`Bootstrap did not issue an IdP sign-in link (${signIn.status}): ${signInHtml}`);
      const upstream = await fetch(link.replaceAll('&amp;', '&'), { redirect: 'manual' });
      const callback = upstream.headers.get('location');
      if (!callback) throw new Error('Synthetic OIDC authorization did not return to bootstrap');
      const callbackResponse = await fetch(callback, { redirect: 'manual', headers: { cookie: cookie.header() } });
      cookie.remember(callbackResponse);
    }
    upstreamSubject = `${subject}-unauthorized`;
    await signIntoBootstrap();
    if ((await postBootstrap('/register')).status !== 401)
      throw new Error('Bootstrap established an owner session for a different IdP subject');
    upstreamSubject = subject;
    const registered = options.registerInBrowser
      ? await options.registerInBrowser(bootstrapOrigin)
      : await (async () => {
          await signIntoBootstrap();
          const registration = await postBootstrap('/register');
          if (registration.status !== 200) throw new Error(`Protected bootstrap registration failed: ${await registration.text()}`);
          const result = (await registration.json()) as BootstrapRegistration;
          const retry = await postBootstrap('/register');
          if (JSON.stringify(await retry.json()) !== JSON.stringify(result))
            throw new Error('Bootstrap registration retry changed the registered IDs');
          if ((await postBootstrap('/api/auth/admin/oauth2/create-client')).status !== 404)
            throw new Error('Bootstrap exposed the raw registration API');
          return result;
        })();
    ownerSubject = registered.ownerSubject;
    runtimeConfig.ownerSubject = ownerSubject;
    ownerClientIds.splice(0, ownerClientIds.length, registered.iosClientId);
    runtimeConfig.oauthIntrospectionClientId = registered.introspectionClientId;

    // Construct the serving runtime with its final owner subject, as production does.
    await runtime.pool.end();
    runtime = createBetterAuthRuntime(runtimeConfig);
    async function signInFixtureOwner() {
      const activeRuntime = required(runtime, 'runtime');
      const signIn = await activeRuntime.auth.api.signInSocial({
        body: { provider: 'workspace-oidc', callbackURL: '/oauth/login', requestSignUp: true },
        asResponse: true,
      });
      const cookie = cookieJar();
      cookie.remember(signIn);
      const productionUrl = ((await signIn.json()) as { url: string }).url;
      const upstream = await fetch(productionUrl, { redirect: 'manual' });
      const callback = upstream.headers.get('location');
      if (!callback) throw new Error('Fixture owner sign-in did not reach the registered callback');
      cookie.remember(await activeRuntime.handler(new Request(callback, { headers: { cookie: cookie.header() } })));
      const session = await fixtureOwnerSession(cookie);
      if (session?.user.id !== ownerSubject) throw new Error('Fixture login did not confirm the established owner');
      return cookie;
    }

    function fixtureOwnerSession(cookie: ReturnType<typeof cookieJar>) {
      return required(runtime, 'runtime').auth.api.getSession({
        headers: new Headers({ cookie: cookie.header() }),
        query: { disableCookieCache: true, disableRefresh: true },
      });
    }

    let productionCookie = await signInFixtureOwner();
    const foreignClient = await runtime.auth.api.adminCreateOAuthClient({
      headers: new Headers({ cookie: productionCookie.header() }),
      body: {
        redirect_uris: [`${apiOrigin}/foreign-client`],
        client_name: 'Codexia Fixture Foreign Public Client',
        resources: [audience],
        scope: `${CODEXIA_OWNER_SCOPE} offline_access`,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        application_type: 'native',
        require_pkce: true,
        skip_consent: false,
      },
    });
    if (options.includeMcp) {
      if (!mcpProjectId) throw new Error('MCP OAuth fixture project was not initialized');
      // A reused disposable database keeps earlier permissions; the fixture owns its single client.
      await runtime.pool.query('DELETE FROM codexia_auth.mcp_client_grant; DELETE FROM codexia_auth.mcp_client_state');
      const management = runtime.auth.api as unknown as {
        mcpClientsSet(input: { readonly headers: Headers; readonly body: object }): Promise<unknown>;
      };
      await management.mcpClientsSet({
        headers: new Headers({ cookie: productionCookie.header(), origin: apiOrigin }),
        body: { clientId: FIXTURE_MCP_CLIENT_ID, projectIds: [mcpProjectId], revision: 0 },
      });
    }
    runtimeConfig.oauthIntrospectionClientSecret = 'fixture-introspector-secret-placeholder-32-long';
    await runtime.assertRegisteredClients();

    await close(bootstrapServer);
    bootstrapServer = undefined;
    await bootstrap.close();
    bootstrap = undefined;
    apiServer = makeApi();
    apiBackendPort = await listen(apiServer);

    async function prepareAuthorizationCode(clientId: string, path: string, scopes = `${CODEXIA_OWNER_SCOPE} offline_access`) {
      // Browser tests can revoke the fixture's previous owner session along with other devices.
      if ((await fixtureOwnerSession(productionCookie))?.user.id !== ownerSubject) {
        productionCookie = await signInFixtureOwner();
      }
      const cookie = productionCookie.header();
      const verifier = randomBytes(32).toString('base64url');
      const state = randomUUID();
      const resource = clientId === FIXTURE_MCP_CLIENT_ID || clientId === FIXTURE_OTHER_MCP_CLIENT_ID ? mcpResource : audience;
      const redirectUri = path.includes(':') ? path : new URL(path, apiOrigin).href;
      const authorization = await fetch(
        `${issuer}/oauth2/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          scope: scopes,
          state,
          prompt: 'consent',
          resource,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
        })}`,
        { redirect: 'manual', headers: { accept: 'application/json', cookie } },
      );
      if (!authorization.ok) throw new Error(`OAuth authorization failed (${authorization.status})`);
      const pending = (await authorization.json()) as { url?: string };
      const consentPage = new URL(pending.url ?? '', apiOrigin);
      if (consentPage.origin !== apiOrigin || consentPage.pathname !== '/oauth/consent') {
        throw new Error('OAuth authorization did not reach the consent page');
      }

      const consent = await fetch(`${issuer}/oauth2/consent`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json', cookie, origin: apiOrigin },
        body: JSON.stringify({ accept: true, oauth_query: consentPage.searchParams.toString() }),
      });
      if (!consent.ok) throw new Error(`OAuth consent failed (${consent.status})`);
      const granted = (await consent.json()) as { url?: string };
      const callback = new URL(granted.url ?? '', apiOrigin);
      const code = callback.searchParams.get('code');
      if (
        callback.href.split(/[?#]/u, 1)[0] !== redirectUri ||
        !code ||
        callback.searchParams.get('state') !== state ||
        callback.searchParams.get('iss') !== issuer
      ) {
        throw new Error('OAuth consent did not return the bound authorization code');
      }

      return () =>
        fetch(`${issuer}/oauth2/token`, {
          method: 'POST',
          redirect: 'manual',
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            redirect_uri: redirectUri,
            code_verifier: verifier,
            resource,
          }),
        });
    }

    async function issueAccessToken(clientId: string, path: string, scopes?: string) {
      const exchange = await prepareAuthorizationCode(clientId, path, scopes);
      const tokenResponse = await exchange();
      if (!tokenResponse.ok) throw new Error(`OAuth token exchange failed (${tokenResponse.status})`);
      const token = (await tokenResponse.json()) as { access_token?: string; refresh_token?: string; token_type?: string };
      if (!token.access_token || token.token_type !== 'Bearer') throw new Error('OAuth token exchange did not issue an API bearer token');
      return { accessToken: token.access_token, refreshToken: token.refresh_token ?? '' };
    }

    const fixtureSessionIds = new Map<string, string>();
    return {
      apiOrigin,
      backendOrigin: () => `http://127.0.0.1:${apiBackendPort}`,
      ...(tls ? { tlsCaCertificate: tls.certificate.toString('utf8') } : {}),
      issuer,
      audience,
      mcpResource,
      idpIssuer,
      iosClientId: registered.iosClientId,
      upstreamOidcIssuer: idpIssuer,
      ...(options.includeMcp ? { mcpClientId: FIXTURE_MCP_CLIENT_ID } : {}),
      ...(mcpProjectId ? { mcpProjectId } : {}),
      ...(unassignedMcpProjectId ? { unassignedMcpProjectId } : {}),
      foreignClientId: foreignClient.client_id,
      ownerSubject,
      introspectionClientId: registered.introspectionClientId,
      introspectionClientSecret: runtimeConfig.oauthIntrospectionClientSecret,
      ownerSessionCookie: () => productionCookie.header(),
      async setOwnerSessionExpiresAt(cookie, expiresAt) {
        const existingSessionId = fixtureSessionIds.get(cookie);
        const session = existingSessionId
          ? undefined
          : await required(runtime, 'runtime').auth.api.getSession({
              headers: new Headers({ cookie }),
              query: { disableCookieCache: true, disableRefresh: true },
            });
        const sessionId = session?.session.id ?? existingSessionId;
        if (!sessionId) throw new Error('Fixture owner session unavailable');
        fixtureSessionIds.set(cookie, sessionId);
        await (await required(runtime, 'runtime').auth.$context).adapter.update({
          model: 'session',
          where: [{ field: 'id', value: sessionId }],
          update: { expiresAt: new Date(expiresAt) },
        });
      },
      async setOwnerAccessTokenExpiresAt(cookie, expiresAt) {
        const existingSessionId = fixtureSessionIds.get(cookie);
        const session = existingSessionId
          ? undefined
          : await required(runtime, 'runtime').auth.api.getSession({
              headers: new Headers({ cookie }),
              query: { disableCookieCache: true, disableRefresh: true },
            });
        const sessionId = session?.session.id ?? existingSessionId;
        if (!sessionId) throw new Error('Fixture owner session unavailable');
        fixtureSessionIds.set(cookie, sessionId);
        const updated = await (await required(runtime, 'runtime').auth.$context).adapter.update({
          model: 'oauthAccessToken',
          where: [{ field: 'sessionId', value: sessionId }],
          update: { expiresAt: new Date(expiresAt) },
        });
        if (!updated) throw new Error('Fixture owner access token unavailable');
      },
      async expireOwnerFreshProof() {
        const active = await fixtureOwnerSession(productionCookie);
        if (!active) throw new Error('Fixture owner session unavailable');
        await (await required(runtime, 'runtime').auth.$context).adapter.update({
          model: 'session',
          where: [{ field: 'id', value: active.session.id }],
          update: { createdAt: new Date(Date.now() - 10 * 60 * 1000) },
        });
      },
      issueOwnerAccessToken: async () => (await issueAccessToken(registered.iosClientId, 'jp.yohn.codexia:/oauth2redirect')).accessToken,
      issueOwnerOAuthTokens: async () => issueAccessToken(registered.iosClientId, 'jp.yohn.codexia:/oauth2redirect'),
      prepareOwnerAuthorizationCode: async scopes =>
        prepareAuthorizationCode(registered.iosClientId, 'jp.yohn.codexia:/oauth2redirect', scopes),
      issueIosOAuthTokens: async () => issueAccessToken(registered.iosClientId, 'jp.yohn.codexia:/oauth2redirect'),
      async createFreshOwnerSession() {
        productionCookie = await signInFixtureOwner();
        return productionCookie.header();
      },
      async ageOwnerSession() {
        const current = await fixtureOwnerSession(productionCookie);
        if (!current) throw new Error('Fixture owner session is unavailable');
        await (await required(runtime, 'runtime').auth.$context).internalAdapter.updateSession(current.session.token, {
          createdAt: new Date(Date.now() - 6 * 60_000),
        });
      },
      issueForeignClientAccessToken: async () => (await issueAccessToken(foreignClient.client_id, '/foreign-client')).accessToken,
      async prepareMcpAuthorizationCode() {
        if (!options.includeMcp) throw new Error('MCP OAuth client was not permitted in this fixture');
        return prepareAuthorizationCode(FIXTURE_MCP_CLIENT_ID, FIXTURE_MCP_REDIRECT_URI, 'mcp:read mcp:compute mcp:propose offline_access');
      },
      async issueMcpAccessToken(clientId = FIXTURE_MCP_CLIENT_ID, scopes = 'mcp:read mcp:compute mcp:propose offline_access') {
        if (!options.includeMcp) throw new Error('MCP OAuth client was not permitted in this fixture');
        return issueAccessToken(clientId, FIXTURE_MCP_REDIRECT_URI, scopes);
      },
      async refreshMcpAccessToken(refreshToken: string) {
        if (!options.includeMcp || !refreshToken) throw new Error('MCP refresh requires a registered client and token');
        const response = await fetch(`${issuer}/oauth2/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: FIXTURE_MCP_CLIENT_ID,
            refresh_token: refreshToken,
            resource: mcpResource,
          }),
        });
        if (!response.ok) throw new Error(`MCP OAuth refresh failed (${response.status})`);
        const token = (await response.json()) as { access_token?: string; refresh_token?: string; token_type?: string };
        if (!token.access_token || token.token_type !== 'Bearer') throw new Error('MCP refresh did not issue an API bearer token');
        return { accessToken: token.access_token, refreshToken: token.refresh_token ?? refreshToken };
      },
      async restartApi() {
        const previousPort = apiBackendPort;
        // During restart, the public proxy must not forward requests to the retired listener.
        apiBackendPort = undefined;
        if (apiServer) await close(apiServer);
        apiServer = undefined;
        const moduleCache = options.appProfile?.runtimeOptions?.cacheDirectory;
        if (moduleCache) await rm(moduleCache, { recursive: true, force: true });
        if (options.usePostgresPersistence) {
          await domainPersistence?.close();
          domainPersistence = createPostgresPersistence(options.databaseUrl);
          domainStore = new CoreStore({ persistence: domainPersistence });
        }
        await required(runtime, 'runtime').pool.end();
        runtime = createBetterAuthRuntime(runtimeConfig);
        await runtime.assertRegisteredClients();
        apiServer = makeApi();
        apiBackendPort = await listen(apiServer, previousPort ?? 0);
      },
      async close() {
        try {
          // Shut off the external fixture ingress before draining the real
          // API. Keep its normal shutdown path and database cleanup intact.
          if (apiProxyServer) await observeFixtureClose('proxy', () => closeApiProxy(required(apiProxyServer, 'apiProxyServer')));
          if (apiServer) await observeFixtureClose('api', () => close(required(apiServer, 'apiServer')));
          if (bootstrapServer) await observeFixtureClose('bootstrap', () => close(required(bootstrapServer, 'bootstrapServer')));
          if (idpServer) await observeFixtureClose('idp', () => close(required(idpServer, 'idpServer')));
          if (runtime) await observeFixtureClose('auth-pool', () => required(runtime, 'runtime').pool.end());
          if (domainPersistence)
            await observeFixtureClose('domain-persistence', () => required(domainPersistence, 'domainPersistence').close());
          if (hostDatabase) await observeFixtureClose('host-database', () => required(hostDatabase, 'hostDatabase').end());
          if (bootstrapPool) await observeFixtureClose('bootstrap-pool', () => required(bootstrapPool, 'bootstrapPool').end());
          if (tlsDirectory)
            await observeFixtureClose('tls-directory', () => rm(required(tlsDirectory, 'tlsDirectory'), { recursive: true, force: true }));
        } finally {
          restoreFixtureDns?.();
          restoreFixtureTls?.();
          restoreNodeEnv();
        }
      },
    };
  } catch (error) {
    if (apiProxyServer) await closeApiProxy(apiProxyServer).catch(() => undefined);
    if (apiServer) await close(apiServer).catch(() => undefined);
    if (bootstrapServer) await close(bootstrapServer).catch(() => undefined);
    await bootstrap?.close().catch(() => undefined);
    if (idpServer) await close(idpServer).catch(() => undefined);
    if (runtime) await runtime.pool.end().catch(() => undefined);
    if (domainPersistence) await domainPersistence.close().catch(() => undefined);
    if (hostDatabase) await hostDatabase.end().catch(() => undefined);
    if (bootstrapPool) await bootstrapPool.end().catch(() => undefined);
    if (tlsDirectory) await rm(tlsDirectory, { recursive: true, force: true }).catch(() => undefined);
    restoreFixtureDns?.();
    restoreFixtureTls?.();
    restoreNodeEnv();
    throw error;
  }
}
