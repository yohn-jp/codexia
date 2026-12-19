import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type ActionDescriptor, CODEXIA_OWNER_SCOPE, MCP_OAUTH_SCOPE_BY_EFFECT, protectedResourceMetadataUrl } from '@codexia/contracts';
import type { CoreStore } from '@codexia/core';
import { ModuleRuntime, type ModuleRuntimeOptions, type WorkerJobLifecycleSnapshot } from '@codexia/module-runtime';
import { type Persistence, PersistenceError } from '@codexia/persistence-contracts';
import {
  createHostDatabasePool,
  createPostgresPersistence,
  initializeFreshPostgresSchema,
  type PostgresPersistence,
  verifyPostgresSchema,
} from '@codexia/persistence-postgres';
import Fastify, { type FastifyInstance, type FastifyRequest, type HTTPMethods } from 'fastify';
import type { Pool } from 'pg';
import type { EventStreamAuthorization } from './auth-credentials.js';
import { resolveBetterAuthOidcSettings } from './auth-mode.js';
import { verifyAuthSchema } from './auth-schema.js';
import { type BackupConsoleOptions, loadBackupConsole, registerBackupConsole } from './backup-console-routes.js';
import type { createBetterAuthRuntime } from './better-auth.js';
import { readCodexiaEnvironment } from './environment.js';
import { type EventStreamClock, EventStreams } from './event-streams.js';
import { type ContractAdmission, httpContract, httpContractSchemaController } from './http-contract.js';
import { deriveModuleHttpRoutes } from './http-contributions.js';
import { type JobEvent, JobHistoryError, JobHistoryStore } from './job-history-store.js';
import { createOAuthMcpAuthenticator, type OAuthMcpOptions, type OAuthMcpPrincipal, parseOAuthMcpProjectAssignments } from './oauth-mcp.js';
import { createOAuthOwnerAuthenticator, type OAuthOwnerOptions } from './oauth-owner.js';
import { OAuthAuthenticationError } from './oauth-token.js';
import { RecentActivityStore } from './recent-activity-store.js';
import { createActionHostFactory } from './server/action-host.js';
import { createCoreActionBuilder } from './server/core-actions.js';
import type { Admission, AdmissionPolicy, AdmitRequest, Handler, RuntimeHttpHost, SendJson } from './server/handler-context.js';
import { createAuthHandlers } from './server/handlers/auth.js';
import { createContributionInvoker } from './server/handlers/module-contribution.js';
import { createPersistenceHandlers } from './server/handlers/persistence.js';
import { createPlatformHandlers } from './server/handlers/platform.js';
import { createProjectHandlers } from './server/handlers/project.js';
import { createProjectActionHandlers } from './server/handlers/project-actions.js';
import {
  CORS_HEADERS,
  type HttpFailure,
  httpFailure,
  isHttpFailure,
  MCP_CORS_HEADERS,
  mcpChallenge,
  normalizeCorsOrigins,
  queryOf,
  requestPath,
  requestProtocol,
  sameOrigin,
  sendError,
  setSecurityHeaders,
  vary,
} from './server/http-support.js';
import {
  createRequestScopes,
  createRuntimeShutdown,
  createServerLifecycle,
  installDrainingClose,
  startupMark,
} from './server/lifecycle.js';
import { createProjectAccess } from './server/project-access.js';
import { serveStatic } from './server/static-assets.js';
import { createPostgresSpeakerState } from './speaker-state-store.js';

export {
  inspectPostgresSchema,
  packagedSchemaFingerprint,
  verifyPostgresSchema,
} from '@codexia/persistence-postgres';

const BETTER_AUTH_HTTP_ROUTES = [
  ['GET', '/api/auth/oauth2/authorize'],
  ['POST', '/api/auth/oauth2/authorize'],
  ['POST', '/api/auth/oauth2/token'],
  ['POST', '/api/auth/oauth2/revoke'],
  ['POST', '/api/auth/oauth2/introspect'],
  ['POST', '/api/auth/oauth2/consent'],
  ['POST', '/api/auth/oauth2/continue'],
  ['POST', '/api/auth/oauth2/register'],
  ['GET', '/api/auth/get-session'],
  ['GET', '/api/auth/list-sessions'],
  ['POST', '/api/auth/revoke-session'],
  ['POST', '/api/auth/revoke-other-sessions'],
  ['POST', '/api/auth/revoke-sessions'],
  ['POST', '/api/auth/sign-out'],
  ['POST', '/api/auth/sign-in/sso'],
  ['POST', '/api/auth/sign-in/social'],
  ['GET', '/api/auth/callback/workspace-oidc'],
  ['POST', '/api/auth/sign-up/email'],
  ['GET', '/api/auth/sso/callback/codexia-owner-oidc'],
  ['GET', '/api/auth/passkey/generate-authenticate-options'],
  ['POST', '/api/auth/passkey/verify-authentication'],
  ['GET', '/api/auth/passkey/generate-register-options'],
  ['POST', '/api/auth/passkey/verify-registration'],
  ['GET', '/api/auth/passkey/list-user-passkeys'],
  ['POST', '/api/auth/passkey/update-passkey'],
  ['POST', '/api/auth/passkey/delete-passkey'],
] as const;

const MAX_JSON_BYTES = 12 * 1024 * 1024;
const apiManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const standaloneIdentity =
  process.env.CODEXIA_STANDALONE_IDENTITY === '1'
    ? (JSON.parse(readFileSync('/app/update-identity.json', 'utf8')) as { version: string; apiEpoch: number })
    : undefined;
const API_VERSION = standaloneIdentity?.version ?? apiManifest.version;
if (
  !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(API_VERSION) ||
  (standaloneIdentity && (!Number.isSafeInteger(standaloneIdentity.apiEpoch) || standaloneIdentity.apiEpoch < 1))
) {
  throw new Error('Invalid API release identity');
}
const STYLE_NONCES = new WeakMap<IncomingMessage, string>();

export interface ApiServerOptions {
  backupConsole?: BackupConsoleOptions;
  store: CoreStore;
  /** Sole durable manuscript authority. */
  persistence: Persistence;
  /** Set only by `start()` when it created the PostgreSQL pool itself. */
  closePersistenceOnShutdown?: boolean;
  /** PostgreSQL handle for host job history; closed on shutdown only with `closePersistenceOnShutdown`. */
  hostDatabase?: Pool;
  /** Close the API-owned Better Auth PostgreSQL pool, never a caller-owned test/runtime pool. */
  closeBetterAuthOnShutdown?: boolean;
  /** Optional standalone API-audience OAuth access tokens for the configured owner. */
  oauthOwner?: OAuthOwnerOptions;
  /** Explicitly registered standalone MCP OAuth clients, always separate from owner admission. */
  oauthMcp?: OAuthMcpOptions;
  /** Better Auth is the standalone OIDC and OAuth provider when configured. */
  betterAuth?: ReturnType<typeof createBetterAuthRuntime>;
  /** Injectable event-stream time source for deterministic lifetime verification. */
  eventStreamClock?: EventStreamClock;
  /** Exact HTTPS browser origins allowed to call the API cross-origin with bearer tokens. */
  corsAllowedOrigins?: readonly string[];
  /** Defaults to `<cwd>/app/dist`. */
  staticDir?: string;
  /** Trust X-Forwarded-Proto when TLS terminates at a reverse proxy. */
  trustProxy?: boolean;
  /** A deployment-selected, metadata-first runtime. Omitted modules are never imported. */
  runtime?: ModuleRuntime;
  /** Trusted profile composition; loaders remain lazy until their module is activated. */
  runtimeOptions?: Omit<ModuleRuntimeOptions, 'cacheDirectory'> & { cacheDirectory?: string };
  profile?: string;
}

function resolveDataPath(child: string): string {
  return resolve(readCodexiaEnvironment('DATA_DIR') ?? process.env.CODEXIA_BUILD_DATA_DIR ?? './data', child);
}

export function createServer(options: ApiServerOptions, profileStartup = false, history?: JobHistoryStore): Server {
  return createApiServer(options, profileStartup, history).server;
}

type ApiOwnedResources = Pick<
  ApiServerOptions,
  'backupConsole' | 'betterAuth' | 'closeBetterAuthOnShutdown' | 'persistence' | 'hostDatabase' | 'closePersistenceOnShutdown'
>;

function createApiResourceCleanup(resourceOptions: () => Partial<ApiOwnedResources>): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= Promise.resolve().then(async () => {
      const options = resourceOptions();
      const closed = await Promise.allSettled([
        (async () => {
          if (options.backupConsole?.closeStoreOnShutdown) await options.backupConsole.store.close();
        })(),
        (async () => {
          if (options.closeBetterAuthOnShutdown) await options.betterAuth?.pool.end();
        })(),
        (async () => {
          if (options.closePersistenceOnShutdown) await options.persistence?.close();
        })(),
        (async () => {
          if (options.closePersistenceOnShutdown) await options.hostDatabase?.end();
        })(),
      ]);
      const failure = closed.find(outcome => outcome.status === 'rejected');
      if (failure) throw failure.reason;
    });
    return closing;
  };
}

function createApiServer(
  options: ApiServerOptions,
  profileStartup: boolean,
  history?: JobHistoryStore,
  closeOwnedResources = createApiResourceCleanup(() => options),
) {
  if (!options.persistence) throw new Error('PostgreSQL persistence is required for Codexia authoring');
  if (!options.betterAuth) throw new Error('Standalone authentication requires Better Auth');
  if (
    options.oauthOwner &&
    options.oauthMcp &&
    (options.oauthOwner.issuer !== options.oauthMcp.issuer ||
      options.oauthOwner.audience !== options.oauthMcp.audience ||
      options.oauthOwner.introspectAccessToken !== options.oauthMcp.introspectAccessToken)
  ) {
    throw new Error('Owner and MCP OAuth must use the same introspection authority');
  }
  const authenticateOAuthOwner = options.oauthOwner ? createOAuthOwnerAuthenticator(options.oauthOwner) : undefined;
  const authenticateOAuthMcp = options.oauthMcp ? createOAuthMcpAuthenticator(options.oauthMcp) : undefined;
  const publicBetterAuth =
    options.betterAuth?.audience?.startsWith('https://') && options.betterAuth.issuer?.startsWith('https://')
      ? options.betterAuth
      : undefined;
  const oauthResource = options.oauthMcp?.audience ?? publicBetterAuth?.audience;
  const oauthAuthorizationServer = options.oauthMcp?.issuer ?? publicBetterAuth?.issuer;
  const oauthMcpMetadataUrl = oauthResource ? protectedResourceMetadataUrl(oauthResource) : undefined;
  const oauthMcpMetadata =
    oauthResource && oauthAuthorizationServer ? { resource: oauthResource, authorizationServer: oauthAuthorizationServer } : undefined;
  const corsAllowedOrigins = normalizeCorsOrigins(options.corsAllowedOrigins);
  const staticDir = options.staticDir ?? resolve(process.cwd(), 'app/dist');
  const trustProxy = options.trustProxy ?? false;
  if (!options.hostDatabase) throw new Error('PostgreSQL host database is required for job history');
  const jobHistory = history ?? new JobHistoryStore(options.hostDatabase);
  const recentActivity = new RecentActivityStore(options.hostDatabase);
  const requestScopes = createRequestScopes();
  const asyncDomainJobControllers = new Set<AbortController>();
  const activeDomainJobIds = new Set<string>();
  const projectEventStreams = new EventStreams(100, 30_000, options.eventStreamClock);
  const jobEventStreams = new EventStreams(100, 30_000, options.eventStreamClock);
  const unsubscribeCredentialRevocations =
    options.betterAuth?.subscribeCredentialRevocations?.(revocation => {
      projectEventStreams.revokeCredential(revocation);
      jobEventStreams.revokeCredential(revocation);
    }) ?? (() => {});
  const access = createProjectAccess(options.store, options.persistence);
  const { assertAssignedProject, findAuthorizedProject, freshReader } = access;
  const lifecycle = createServerLifecycle();
  const capabilityProviders = options.runtimeOptions?.capabilityProviders ?? {};
  const hostCapabilities = options.runtimeOptions?.hostCapabilities ?? Object.keys(capabilityProviders);
  const runtime: RuntimeHttpHost =
    options.runtime ??
    new ModuleRuntime({
      manifests: options.runtimeOptions?.manifests ?? [],
      enabled: options.runtimeOptions?.enabled ?? [],
      ...(options.runtimeOptions ?? {}),
      hostCapabilities,
      capabilityProviders,
      speakerState: createPostgresSpeakerState(options.hostDatabase),
      cacheDirectory:
        options.runtimeOptions?.cacheDirectory ?? readCodexiaEnvironment('MODULE_CACHE_DIR') ?? resolveDataPath('module-cache'),
    });
  const profile = options.profile ?? readCodexiaEnvironment('PROFILE') ?? process.env.CODEXIA_BUILD_PROFILE ?? 'core';
  if (profile === 'full' && !options.runtime && !options.runtimeOptions) {
    throw new Error('The full profile requires trusted runtime manifests and lazy loaders');
  }
  const app: FastifyInstance = Fastify({
    logger: false,
    trustProxy,
    exposeHeadRoutes: false,
    bodyLimit: MAX_JSON_BYTES,
    schemaController: httpContractSchemaController,
  });
  const publishJobEvent = (event: JobEvent): void => {
    jobEventStreams.publish(`data: ${JSON.stringify(event)}\n\n`);
  };
  const unsubscribeJobLifecycle = runtime.subscribeJobLifecycle(async (workerLifecycle: WorkerJobLifecycleSnapshot) => {
    try {
      publishJobEvent(await jobHistory.record(workerLifecycle));
    } catch (error) {
      const code = error instanceof JobHistoryError ? error.code : 'storage_failure';
      console.error(`Codexia worker lifecycle history was not retained (${code}).`);
    }
  });
  const shutdownRuntime = createRuntimeShutdown({
    runtime,
    asyncDomainJobControllers,
    unsubscribeJobLifecycle,
    unsubscribeCredentialRevocations,
    jobHistory,
  });

  app.addHook('onRequest', (request, reply, done) => {
    const nonce = randomBytes(18).toString('base64');
    STYLE_NONCES.set(request.raw, nonce);
    setSecurityHeaders(reply.raw, nonce);
    lifecycle.activeRequests++;
    reply.raw.once('close', () => {
      lifecycle.activeRequests--;
    });
    done();
  });
  app.setErrorHandler((error: Error & { statusCode?: number; validationContext?: string; code?: string }, _request, reply) => {
    // Admission and non-MCP errors keep ApiError. Only authenticated MCP
    // POSTs that reached the JSON parser get the JSON-RPC parse error.
    const route = _request.routeOptions.url;
    const mcpPost = _request.method === 'POST' && (route === '/mcp' || route === '/api/projects/:projectId/modules/mcp/streamable');
    if (
      mcpPost &&
      routeContexts.has(_request) &&
      error.statusCode === 400 &&
      !error.validationContext &&
      (error instanceof SyntaxError || error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY')
    ) {
      void reply
        .code(400)
        .type('application/json; charset=utf-8')
        .send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    let failure: HttpFailure;
    if (isHttpFailure(error)) failure = error;
    else if (error instanceof PersistenceError && error.code === 'unavailable')
      failure = httpFailure(503, 'PERSISTENCE_UNAVAILABLE', error.message);
    else if (error instanceof PersistenceError && error.code === 'validation')
      failure = httpFailure(400, 'INVALID_ID', 'Request identifier does not match the persistence contract');
    else if (error.statusCode === 413) failure = httpFailure(413, 'BODY_TOO_LARGE', 'Request body is too large');
    else if (error.statusCode === 415) failure = httpFailure(415, 'JSON_REQUIRED', 'Send a JSON request body');
    else if (error.validationContext) {
      const code =
        error.validationContext === 'querystring' &&
        _request.routeOptions.url === '/api/projects/:projectId/snapshot' &&
        error.message.includes('/projection')
          ? 'INVALID_PROJECTION'
          : error.validationContext === 'querystring' && queryOf(_request.raw).has('view')
            ? 'INVALID_SNAPSHOT'
            : error.validationContext === 'querystring'
              ? 'INVALID_QUERY'
              : error.validationContext === 'params'
                ? 'INVALID_ID'
                : 'INVALID_BODY';
      failure = httpFailure(400, code, 'Request does not match the HTTP contract');
    } else if (error.statusCode === 400) failure = httpFailure(400, 'INVALID_JSON', 'Request body must be valid JSON');
    else {
      console.error('Unhandled Codexia API error', error);
      failure = httpFailure(500, 'INTERNAL_ERROR', 'Internal server error');
    }
    void reply.code(failure.status).send({ error: failure.message, code: failure.code });
  });
  app.addHook('onClose', async () => {
    try {
      if (!lifecycle.closed) await shutdownRuntime();
    } finally {
      await closeOwnedResources();
    }
  });
  const buildCoreActions = createCoreActionBuilder({ store: options.store, persistence: options.persistence, access });
  const actionHost = createActionHostFactory({
    store: options.store,
    buildCoreActions,
    access,
    jobHistory,
    publishJobEvent,
    activeDomainJobIds,
  });

  const publicAuthorities = new Set(
    [oauthResource, oauthAuthorizationServer, options.betterAuth.issuer]
      .filter((url): url is string => typeof url === 'string')
      .map(url => new URL(url).host),
  );
  const checkRequestTarget = (request: IncomingMessage, mcp: boolean): void => {
    const rawPath = (request.url ?? '/').split('?', 1)[0] ?? '/';
    if (
      !rawPath.startsWith('/') ||
      rawPath.startsWith('//') ||
      Array.from(rawPath).some(character => character <= ' ' || character === '\x7f' || character === '\\')
    ) {
      throw httpFailure(400, 'INVALID_PATH', 'Request target must use an origin-relative path');
    }
    const host = request.headers.host;
    if (!host || /[\s,@/\\?#]/u.test(host)) throw httpFailure(400, 'HOST_INVALID', 'Request Host is invalid');
    let target: URL;
    try {
      target = new URL(`${requestProtocol(request, trustProxy)}//${host}`);
    } catch {
      throw httpFailure(400, 'HOST_INVALID', 'Request Host is invalid');
    }
    const forwardedHost = request.headers['x-forwarded-host'];
    if (trustProxy && forwardedHost !== undefined && forwardedHost !== host) {
      throw httpFailure(400, 'HOST_INVALID', 'Forwarded Host does not match the request Host');
    }
    if (mcp && publicAuthorities.size > 0 && !publicAuthorities.has(target.host)) {
      const peer = request.socket.remoteAddress?.replace(/^::ffff:/u, '');
      const local = peer === '127.0.0.1' || peer === '::1';
      if (!local || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
        throw httpFailure(403, 'MCP_HOST_DENIED', 'Request Host is not configured for MCP');
      }
    }
  };
  const checkOrigin = (request: IncomingMessage, response: ServerResponse, isApiRoute: boolean, mcpStreamableRoute: boolean) => {
    checkRequestTarget(request, mcpStreamableRoute);
    const originHeader = request.headers.origin;
    const crossOrigin = originHeader !== undefined && !sameOrigin(request, trustProxy);
    if (isApiRoute && crossOrigin) {
      vary(response, 'Origin');
      vary(response, 'Access-Control-Request-Method');
      vary(response, 'Access-Control-Request-Headers');
      if (typeof originHeader !== 'string' || !corsAllowedOrigins.has(originHeader)) {
        throw httpFailure(403, 'CORS_ORIGIN_DENIED', 'Cross-origin API access is not configured for this origin');
      }
      if (request.headers.cookie !== undefined) {
        throw httpFailure(403, 'CORS_COOKIE_DENIED', 'Cross-origin API access requires bearer credentials without cookies');
      }
      response.setHeader('Access-Control-Allow-Origin', originHeader);
      if (mcpStreamableRoute) response.setHeader('Access-Control-Expose-Headers', 'MCP-Protocol-Version, WWW-Authenticate');
    }

    return crossOrigin;
  };
  const checkPathParams = (params: Record<string, string>): void => {
    for (const param of Object.values(params)) {
      if (
        Array.from(param).some(character => character < ' ' || character === '\x7f' || character === '/' || character === '\\') ||
        param === '.' ||
        param === '..'
      ) {
        throw httpFailure(400, 'INVALID_ID', 'Invalid route parameter');
      }
    }
  };
  const admit: AdmitRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
    params: Record<string, string>,
    query: URLSearchParams,
    policy: AdmissionPolicy,
    deadline?: AbortSignal,
    declared?: ContractAdmission,
  ) => {
    const standaloneMcpRoute = policy === 'mcp';
    const mcpStreamableRoute = standaloneMcpRoute || policy === 'mcp-module';
    const needsAuth = policy !== 'public';
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    let resolvedProjectId = params.projectId ?? '';
    // An explicit descriptor policy delegates to the existing action resolver.
    const declaredMcp = declared?.mcp;
    const authHeader = request.headers.authorization;
    const bearer = typeof authHeader === 'string' && /^bearer /iu.test(authHeader) ? authHeader.slice(7) : '';
    const challenge = (invalidToken = false) => {
      const header =
        mcpStreamableRoute && oauthMcpMetadataUrl
          ? mcpChallenge(oauthMcpMetadataUrl)
          : `Bearer realm="codexia"${invalidToken ? ', error="invalid_token"' : ''}`;
      response.setHeader('WWW-Authenticate', header);
    };
    const rejectOAuth = (error: unknown): never => {
      const failure =
        error instanceof OAuthAuthenticationError
          ? error
          : new OAuthAuthenticationError(401, 'OAUTH_TOKEN_INVALID', 'OAuth access token is invalid or unverifiable');
      if (failure.status === 401) challenge(true);
      throw httpFailure(failure.status, failure.code, failure.message);
    };
    let oauthPrincipal: ReturnType<NonNullable<typeof authenticateOAuthOwner>['authorize']> | undefined;
    let sessionOwnerId: string | undefined;
    let streamAuthorization: EventStreamAuthorization | undefined;
    // Cookie credentials can only establish an author principal on author API routes.
    const auth = options.betterAuth;
    if (needsAuth && auth && request.headers.cookie && (await auth.hasSessionCookie(request.headers.cookie))) {
      if (authHeader !== undefined) {
        throw httpFailure(403, 'AMBIGUOUS_CREDENTIALS', 'Send only one authentication credential');
      }
      if (policy === 'api' || policy === 'persistence') {
        let session: Awaited<ReturnType<typeof auth.checkOwnerSession>>;
        try {
          session = await auth.checkOwnerSession(auth.toHeaders(request.headers), { write: !isRead, fresh: false });
        } catch {
          throw httpFailure(503, 'OWNER_SESSION_UNAVAILABLE', 'Owner session verification is unavailable');
        }
        if (session.status !== 200) {
          if (session.status === 403) throw httpFailure(403, 'OWNER_SESSION_DENIED', 'Owner session admission was denied');
          throw httpFailure(401, 'UNAUTHORIZED', 'A valid owner session is required');
        }
        sessionOwnerId = session.ownerId;
        streamAuthorization = { expiresAt: session.expiresAt, sessionId: session.sessionId };
      }
    }
    // OAuth admission returns the verified identity and policy fields.
    let admittedMcpClient: OAuthMcpPrincipal | undefined;
    if (standaloneMcpRoute) {
      if (!oauthMcpMetadataUrl) throw httpFailure(503, 'MCP_OAUTH_UNAVAILABLE', 'Standalone MCP OAuth is not configured');
      if (!bearer || !authenticateOAuthMcp) {
        challenge();
        throw httpFailure(401, 'UNAUTHORIZED', 'MCP OAuth authentication required');
      }
    }
    const bearerAuthenticator = standaloneMcpRoute ? authenticateOAuthMcp : (authenticateOAuthOwner ?? authenticateOAuthMcp);
    if (needsAuth && bearer && bearerAuthenticator) {
      try {
        const claims = await bearerAuthenticator.verify(bearer);
        if (standaloneMcpRoute || !authenticateOAuthOwner) {
          admittedMcpClient = authenticateOAuthMcp?.authorize(claims);
        } else {
          try {
            oauthPrincipal = authenticateOAuthOwner.authorize(claims);
            streamAuthorization = {
              expiresAt: oauthPrincipal.expiresAt,
              oauthTokenId: oauthPrincipal.tokenId,
              oauthGrantId: oauthPrincipal.grantId,
              ...(oauthPrincipal.sessionId ? { sessionId: oauthPrincipal.sessionId } : {}),
            };
          } catch (error) {
            if (!authenticateOAuthMcp || !(error instanceof OAuthAuthenticationError) || error.code !== 'OAUTH_SCOPE_REQUIRED') throw error;
            admittedMcpClient = authenticateOAuthMcp.authorize(claims);
          }
        }
      } catch (error) {
        rejectOAuth(error);
      }
    }
    if (standaloneMcpRoute && admittedMcpClient) {
      const requested = query.getAll('projectId');
      if (requested.length > 1 || requested[0] === '') {
        throw httpFailure(400, 'INVALID_PROJECT', 'Specify at most one projectId');
      }
      const assigned = admittedMcpClient.projectIds;
      const projectId = requested[0] ?? (assigned.length === 1 ? assigned[0] : undefined);
      if (!projectId)
        throw httpFailure(400, 'MCP_PROJECT_REQUIRED', 'Specify projectId when the OAuth client has several project assignments');
      assertAssignedProject(projectId, assigned);
      resolvedProjectId = projectId;
    }
    if (admittedMcpClient && policy === 'persistence') {
      throw httpFailure(403, 'OAUTH_MCP_PERSISTENCE_DENIED', 'Standalone MCP clients cannot use the direct persistence API');
    }
    deadline?.throwIfAborted();
    const ownerId = sessionOwnerId ?? oauthPrincipal?.subject;
    const isAuthor = ownerId !== undefined;
    const isBearer = Boolean(admittedMcpClient);
    const canReviewPrivateChangeSets = isAuthor;
    const hasAuth = isAuthor || isBearer;
    const mcpAllowedEffects: readonly ActionDescriptor['effect'][] | undefined = admittedMcpClient
      ? (['read', 'compute', 'propose'] as const).filter(effect => admittedMcpClient.scopes.includes(MCP_OAUTH_SCOPE_BY_EFFECT[effect]))
      : undefined;
    const requireMcpEffect = (effect: ActionDescriptor['effect']): void => {
      if (!admittedMcpClient) return;
      const requiredScope = MCP_OAUTH_SCOPE_BY_EFFECT[effect];
      if (admittedMcpClient.scopes.includes(requiredScope)) return;
      if (oauthMcpMetadataUrl) response.setHeader('WWW-Authenticate', mcpChallenge(oauthMcpMetadataUrl, requiredScope));
      throw httpFailure(403, 'OAUTH_MCP_SCOPE_REQUIRED', `Access token does not grant ${requiredScope}`);
    };
    if (admittedMcpClient && (declaredMcp === 'read' || (!declared && isRead && !mcpStreamableRoute))) {
      requireMcpEffect('read');
    }
    if (!hasAuth && needsAuth) {
      challenge();
      throw httpFailure(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const requireAuthorSession = async (): Promise<string> => {
      if (!isAuthor) throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'An authenticated author identity is required');
      return 'owner';
    };
    const resolvePublishingAuthor = isAuthor ? requireAuthorSession : undefined;
    const authorizeActionProposal = async (): Promise<void> => {
      requireMcpEffect('propose');
      if (!isAuthor && !isBearer)
        throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'An authenticated author or bearer identity is required to propose changes');
    };
    const resolveNativeProposalActor = hasAuth
      ? async (): Promise<string> => {
          await authorizeActionProposal();
          return admittedMcpClient?.userId ?? 'owner';
        }
      : undefined;
    if (needsAuth && lifecycle.shuttingDown && !isRead) {
      throw httpFailure(503, 'SHUTTING_DOWN', 'The server is draining and is not accepting new mutations');
    }
    if (admittedMcpClient && resolvedProjectId && !(await findAuthorizedProject(resolvedProjectId, admittedMcpClient.projectIds))) {
      throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project was not found');
    }
    if (admittedMcpClient && declaredMcp === 'deny') {
      throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'An authenticated author identity is required');
    }
    if (admittedMcpClient && declaredMcp === 'propose') requireMcpEffect('propose');
    return {
      projectId: resolvedProjectId,
      isAuthor,
      ownerId,
      isBearer,
      canReviewPrivateChangeSets,
      admittedMcpClient,
      streamAuthorization,
      mcpAllowedEffects,
      requireMcpEffect,
      requireAuthorSession,
      authorizeActionProposal,
      resolveNativeProposalActor,
      resolvePublishingAuthor,
      signal: requestScopes.signalFor(request, response),
    };
  };
  const routeContexts = new WeakMap<FastifyRequest, Admission>();

  const handlers: Record<string, Handler> = {
    ...createPlatformHandlers({
      persistence: options.persistence,
      lifecycle,
      profileStartup,
      profile,
      apiVersion: API_VERSION,
      standaloneIdentity,
      runtime,
      jobHistory,
      projectEventStreams,
      jobEventStreams,
    }),
    ...createProjectHandlers({ store: options.store, access, recentActivity }),
    ...createProjectActionHandlers({ runtime, actionHost, freshReader, jobHistory, asyncDomainJobControllers }),
    ...createAuthHandlers({ betterAuth: options.betterAuth, trustProxy, oauthMcpMetadata }),
  };
  const pathMethods = new Map<string, Set<HTTPMethods>>();
  const knownMethods = new Set<HTTPMethods>();
  for (const schema of httpContract.schemas) app.addSchema(schema);

  const register = (
    instance: FastifyInstance,
    method: HTTPMethods,
    url: string,
    handler: Handler,
    contract?: (typeof httpContract.routes)[number],
    policy: AdmissionPolicy = 'public',
  ) => {
    const methods = pathMethods.get(url) ?? new Set<HTTPMethods>();
    methods.add(method);
    knownMethods.add(method);
    pathMethods.set(url, methods);
    const schema = contract && { ...contract.schema };
    instance.route({
      method,
      url,
      ...(schema ? { schema } : {}),
      onRequest: async (request, reply) => {
        const input = request.raw;
        const response = reply.raw;
        const params = (request.params ?? {}) as Record<string, string>;
        const query = queryOf(input);
        const crossOrigin = checkOrigin(
          input,
          response,
          url.startsWith('/api/') || url === '/mcp',
          policy === 'mcp' || policy === 'mcp-module',
        );
        checkPathParams(params);
        if (contract?.admission.exactOrigin) {
          if (!sameOrigin(input, trustProxy))
            throw httpFailure(403, 'CROSS_ORIGIN_REQUEST', 'The authentication operation requires the exact same origin');
        }
        const admission = await admit(input, response, params, query, policy, undefined, contract?.admission);
        const requestContentTypes = contract?.requestContentTypes ?? [];
        if (requestContentTypes.length > 0) {
          const contentType = input.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
          if (!requestContentTypes.includes(contentType)) {
            throw httpFailure(415, 'JSON_REQUIRED', 'Send a supported request body');
          }
        }
        routeContexts.set(request, { ...admission, params, query, crossOrigin });
      },
      handler: async (request, reply) => {
        const admission = routeContexts.get(request);
        if (!admission) throw new Error('The request was not admitted before its handler ran');
        const json: SendJson = (status, value) => {
          void reply.code(status).type('application/json; charset=utf-8').send(value);
        };
        try {
          await handler({
            ...admission,
            request: request.raw,
            response: reply.raw,
            reply,
            parsedBody: request.body,
            json,
            reject: (status, code, message) => json(status, { error: message, code }),
          });
        } catch (error) {
          if (reply.raw.headersSent || reply.sent) {
            reply.raw.destroy(error instanceof Error ? error : undefined);
          } else {
            throw error;
          }
        }
      },
    });
  };

  const ownerSecurityAdapters = new Set(['owner_security_identity_get', 'owner_security_revoke_consent_post']);
  const requiredHandler = (operationId: string) => {
    const found = handlers[operationId];
    if (!found) throw new Error(`Handler ${operationId} is not registered`);
    return found;
  };
  for (const operationId of ownerSecurityAdapters) handlers[operationId] = requiredHandler('betterAuthWeb');
  handlers.auth_methods_get = requiredHandler('betterAuthWeb');
  handlers.api_browser_version_get = requiredHandler('api_version_get');

  const invokeContribution = createContributionInvoker({ runtime, actionHost, access, trustProxy });
  const moduleHttpRoutes = deriveModuleHttpRoutes(runtime.httpRegistrationManifests());
  const contractByRoute = new Map(httpContract.routes.map(route => [`${route.method} ${route.url}`, route]));
  const standaloneMcp = invokeContribution(
    { moduleId: 'mcp', contributionId: 'streamable', effect: 'propose', access: 'owner', relativePath: 'streamable' },
    true,
  );

  const { persistenceHandler, openWorkExport } = createPersistenceHandlers({ persistence: options.persistence, access, admit });
  const streamingPersistenceHandlers: Partial<Record<string, Handler>> = {
    persistence_project_open_export_get: openWorkExport,
  };
  for (const route of httpContract.routes) {
    const policy = route.admission.kind;
    if (
      policy === 'mcp-module' ||
      policy === 'unserved' ||
      policy === 'setup' ||
      policy === 'auth' ||
      policy === 'share' ||
      policy === 'backup'
    )
      continue;
    const handler =
      policy === 'mcp'
        ? standaloneMcp
        : policy === 'persistence'
          ? (streamingPersistenceHandlers[route.operationId] ?? persistenceHandler(route))
          : (handlers[route.operationId] ?? (route.method === 'HEAD' ? handlers[route.operationId.replace(/_head$/u, '_get')] : undefined));
    if (!handler) throw new Error(`No handler registered for ${route.operationId}`);
    register(app, route.method, route.url, handler, route, policy);
  }

  registerBackupConsole(app, options.betterAuth, options.backupConsole, () => lifecycle.shuttingDown);

  app.register(async auth => {
    if (!options.betterAuth) return;
    auth.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    for (const route of httpContract.routes) {
      if (route.admission.kind === 'auth') {
        // Preserve Better Auth's request validation, session checks and error body for its owner-security plugin.
        const contract = ownerSecurityAdapters.has(route.operationId) ? undefined : route;
        register(auth, route.method, route.url, requiredHandler(route.operationId), contract);
      }
    }
    register(auth, 'GET', '/.well-known/oauth-authorization-server/api/auth', requiredHandler('authorizationServerMetadata'));
    for (const [method, url] of BETTER_AUTH_HTTP_ROUTES) register(auth, method, url, requiredHandler('betterAuthWeb'));
  });
  if (oauthMcpMetadataUrl && oauthMcpMetadata) {
    register(app, 'GET', new URL(oauthMcpMetadataUrl).pathname, requiredHandler('protectedResourceMetadata'));
  }
  for (const route of moduleHttpRoutes) {
    const contract = contractByRoute.get(`${route.method} ${route.url}`);
    const kind = contract?.admission.kind;
    // A deployed profile may only register contract-owned contributions.
    // An explicitly injected runtime still supplies its own trusted contribution descriptors.
    if ((!contract && (profileStartup || !options.runtime)) || (contract && kind !== 'mcp-module' && kind !== 'share')) {
      throw new Error(`Missing or invalid HTTP admission for module contribution ${route.method} ${route.url}`);
    }
    if (contract && (kind === 'share') !== (route.access === 'public')) {
      throw new Error(`HTTP admission does not match module contribution access for ${contract.operationId}`);
    }
    const mcp = kind === 'mcp-module';
    register(
      app,
      route.method,
      route.url,
      invokeContribution(route, mcp),
      contract,
      mcp ? 'mcp-module' : route.access === 'public' ? 'public' : 'api',
    );
  }

  app.after(() => {
    for (const [url, methods] of pathMethods) {
      if (!(url.startsWith('/api/') || url === '/mcp')) continue;
      app.options(url, async (request, reply) => {
        const mcp = url === '/mcp' || url === '/api/projects/:projectId/modules/mcp/streamable';
        const crossOrigin = checkOrigin(request.raw, reply.raw, true, mcp);
        const allow = [...methods, 'OPTIONS'].join(', ');
        if (crossOrigin) {
          const requestedMethod = request.headers['access-control-request-method'];
          if (typeof requestedMethod !== 'string' || !methods.has(requestedMethod.toUpperCase() as HTTPMethods)) {
            throw httpFailure(403, 'CORS_METHOD_DENIED', 'Cross-origin API method is not allowed');
          }
          const rawHeaders = request.headers['access-control-request-headers'];
          const requestedHeaders =
            typeof rawHeaders === 'string' && rawHeaders.trim() ? rawHeaders.split(',').map(header => header.trim().toLowerCase()) : [];
          const available = (header: string) => CORS_HEADERS.get(header) ?? (mcp ? MCP_CORS_HEADERS.get(header) : undefined);
          if (requestedHeaders.some(header => !available(header))) {
            throw httpFailure(403, 'CORS_HEADER_DENIED', 'Cross-origin API request headers are not allowed');
          }
          reply.header('Access-Control-Allow-Methods', requestedMethod.toUpperCase());
          if (requestedHeaders.length)
            reply.header('Access-Control-Allow-Headers', [...new Set(requestedHeaders)].map(available).join(', '));
        }
        return reply.code(204).header('Allow', allow).send();
      });
    }
  });
  app.setNotFoundHandler(async (request, reply) => {
    const isMcp = request.url.split('?', 1)[0] === '/mcp';
    checkOrigin(request.raw, reply.raw, request.url.startsWith('/api/') || isMcp, isMcp);
    const methods = [...knownMethods].filter(method => app.findRoute({ method, url: request.url }));
    if (methods.length > 0) {
      reply.header('Allow', methods.join(', '));
      throw httpFailure(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
    }
    const path = requestPath(request.raw);
    if (['GET', 'HEAD'].includes(request.method) && !path.startsWith('/api/') && path !== '/mcp') {
      const styleNonce = STYLE_NONCES.get(request.raw);
      if (styleNonce !== undefined && (await serveStatic(request.raw, reply.raw, staticDir, styleNonce))) {
        reply.hijack();
        return;
      }
    }
    throw httpFailure(404, 'NOT_FOUND', 'Route not found');
  });

  // Node Server consumers may listen immediately. Each server has one Fastify boot,
  // and production awaits it before binding the socket.
  const ready = Promise.resolve(app.ready()).then(() => {
    if (profileStartup) startupMark('fastify_ready');
  });
  // The synchronous factory cannot await startup; retain the original error for its requests.
  void ready.catch(() => undefined);
  const server = createHttpServer((request, response) => {
    if (profileStartup && !lifecycle.startupRequestObserved) {
      lifecycle.startupRequestObserved = true;
      startupMark('first_request');
    }
    void ready.then(() => app.routing(request, response)).catch((error: unknown) => sendError(response, error));
  });
  installDrainingClose(server, {
    app,
    lifecycle,
    requestScopes,
    streams: { project: projectEventStreams, job: jobEventStreams },
    shutdownRuntime,
  });
  Object.defineProperty(server, 'codexia', { value: { fastify: app, runtime, profile }, enumerable: false });
  return { server, ready };
}

function parsePositivePort(value: string | undefined): number {
  if (!value) return 3000;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  return port;
}

export async function start(options?: ApiServerOptions): Promise<Server> {
  if (options) return startServer(options);
  const corsOriginsValue = readCodexiaEnvironment('CORS_ALLOWED_ORIGINS');
  const deprecatedSettings = [
    'AUTH_TOKEN',
    'AUTH_TOKEN_FILE',
    'BROWSER_AUTH',
    'ACCESS_ISSUER',
    'ACCESS_AUDIENCE',
    'ACCESS_ORIGIN',
    'ACCESS_OWNER_EMAIL',
    'OAUTH_ISSUER',
    'OAUTH_AUDIENCE',
    'OAUTH_JWKS_URL',
  ];
  if (deprecatedSettings.some(setting => readCodexiaEnvironment(setting) !== undefined)) {
    throw new Error('Standalone authentication supports only Better Auth settings');
  }
  const configuredAuthMode = readCodexiaEnvironment('AUTH_MODE');
  if (configuredAuthMode === 'setup-only') {
    const { createOwnerSetupApp, readOwnerSetupConfig } = await import('./owner-setup.js');
    const { config, publicationPeers } = readOwnerSetupConfig();
    if (publicationPeers.length !== 2) throw new Error('Setup publication requires both reviewed rootless network gateway addresses');
    const app = createOwnerSetupApp(config, publicationPeers);
    try {
      await app.verifySchema();
      await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: parsePositivePort(process.env.PORT) });
      app.server.once('close', () => {
        void app.close();
      });
      return app.server;
    } catch (error) {
      await app.close();
      throw error;
    }
  }
  if (configuredAuthMode !== undefined && configuredAuthMode !== 'better-auth') {
    throw new Error('CODEXIA_AUTH_MODE must be better-auth or setup-only');
  }
  startupMark('start');
  const { CoreStore, SNAPSHOT_PROJECTION_EPOCH } = await import('@codexia/core');
  startupMark('core_loaded');
  const betterAuthValues = {
    databaseUrl: readCodexiaEnvironment('AUTH_DATABASE_URL'),
    publicOrigin: readCodexiaEnvironment('PUBLIC_ORIGIN'),
    oidcIssuer: readCodexiaEnvironment('OIDC_ISSUER'),
    oidcClientId: readCodexiaEnvironment('OIDC_CLIENT_ID'),
    oidcClientSecret: readCodexiaEnvironment('OIDC_CLIENT_SECRET'),
    authSecret: readCodexiaEnvironment('AUTH_SECRET'),
    introspectionClientId: readCodexiaEnvironment('OAUTH_INTROSPECTION_CLIENT_ID'),
    introspectionClientSecret: readCodexiaEnvironment('OAUTH_INTROSPECTION_CLIENT_SECRET'),
    ownerSubject: readCodexiaEnvironment('OAUTH_OWNER_SUBJECT'),
    ownerClientIds: readCodexiaEnvironment('OAUTH_OWNER_CLIENT_IDS'),
    mcpClientIds: readCodexiaEnvironment('OAUTH_MCP_CLIENT_IDS'),
    mcpProjectAssignments: readCodexiaEnvironment('OAUTH_MCP_PROJECT_ASSIGNMENTS'),
    apiAudience: readCodexiaEnvironment('API_AUDIENCE'),
  };
  const betterAuthOidcSettings = resolveBetterAuthOidcSettings({
    oidcIssuer: betterAuthValues.oidcIssuer,
    oidcClientId: betterAuthValues.oidcClientId,
    oidcClientSecret: betterAuthValues.oidcClientSecret,
  });
  const { databaseUrl, publicOrigin, authSecret, introspectionClientId, introspectionClientSecret, ownerSubject } = betterAuthValues;
  if (
    !databaseUrl ||
    !publicOrigin ||
    !authSecret ||
    !introspectionClientId ||
    !introspectionClientSecret ||
    !ownerSubject ||
    !betterAuthValues.ownerClientIds
  ) {
    throw new Error(
      'Standalone Better Auth requires AUTH_DATABASE_URL, PUBLIC_ORIGIN, AUTH_SECRET, OAUTH_INTROSPECTION_CLIENT_ID, OAUTH_INTROSPECTION_CLIENT_SECRET, OAUTH_OWNER_SUBJECT, and OAUTH_OWNER_CLIENT_IDS',
    );
  }
  const mcpClientIds = (betterAuthValues.mcpClientIds ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const mcpProjectAssignments = parseOAuthMcpProjectAssignments(betterAuthValues.mcpProjectAssignments, mcpClientIds);
  const ownerClientIds = betterAuthValues.ownerClientIds
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const { CODEXIA_IOS_REDIRECT_URI, createBetterAuthRuntime } = await import('./better-auth.js');
  const [iosClientId] = ownerClientIds;
  if (ownerClientIds.length !== 1 || !iosClientId) throw new Error('Exactly one iOS OAuth owner client is required');
  const betterAuth = createBetterAuthRuntime({
    databaseUrl: databaseUrl,
    publicOrigin: publicOrigin,
    ...betterAuthOidcSettings,
    authSecret: authSecret,
    oauthIntrospectionClientId: introspectionClientId,
    oauthIntrospectionClientSecret: introspectionClientSecret,
    ownerSubject: ownerSubject,
    ...(betterAuthValues.apiAudience ? { apiAudience: betterAuthValues.apiAudience } : {}),
    ownerClientIds,
    mcpClientIds,
  });
  startupMark('auth_runtime_created');
  let persistenceOptions: Awaited<ReturnType<typeof postgresPersistenceOptions>> | undefined;
  let backupConsole: BackupConsoleOptions | undefined;
  // Startup fallback and Fastify shutdown share one cleanup, even when boot fails partway.
  const closeOwnedResources = createApiResourceCleanup(() => ({
    betterAuth,
    closeBetterAuthOnShutdown: true,
    ...persistenceOptions,
    ...(backupConsole ? { backupConsole } : {}),
  }));
  try {
    await verifyAuthSchema(betterAuth.pool);
    startupMark('auth_schema_verified');
    const { installedSetupOwner } = await import('./owner-setup-store.js');
    await installedSetupOwner(betterAuth.pool, ownerSubject);
    await betterAuth.assertRegisteredClients(undefined, { [iosClientId]: [CODEXIA_IOS_REDIRECT_URI] });
    await betterAuth.verifyIntrospectionCredentials();
    startupMark('auth_verified');
    const oauthOwner: OAuthOwnerOptions = {
      issuer: betterAuth.issuer,
      audience: betterAuth.audience,
      ownerSubject: ownerSubject,
      requiredScopes: [CODEXIA_OWNER_SCOPE],
      allowedClientIds: ownerClientIds,
      introspectAccessToken: betterAuth.introspectAccessToken,
    };
    const oauthMcp: OAuthMcpOptions | undefined =
      betterAuth.mcpClientIds.length > 0
        ? {
            issuer: betterAuth.issuer,
            audience: betterAuth.audience,
            introspectAccessToken: betterAuth.introspectAccessToken,
            allowedClientIds: betterAuth.mcpClientIds,
            projectIdsByClient: mcpProjectAssignments,
            ownerClientIds,
            ownerSubject: ownerSubject,
          }
        : undefined;
    const corsAllowedOrigins: string[] | undefined =
      corsOriginsValue === undefined
        ? undefined
        : corsOriginsValue
            .split(',')
            .map(origin => origin.trim())
            .filter(Boolean);
    if (corsOriginsValue !== undefined && corsAllowedOrigins?.length === 0) {
      throw new Error('CODEXIA_CORS_ALLOWED_ORIGINS must contain at least one exact HTTPS origin');
    }
    const profile = readCodexiaEnvironment('PROFILE') ?? process.env.CODEXIA_BUILD_PROFILE ?? 'core';
    const runtimeOptions = await loadProfileRuntimeOptions(profile);
    startupMark('profile_loaded');
    persistenceOptions = await postgresPersistenceOptions();
    if (Object.keys(mcpProjectAssignments).length > 0) {
      const { persistence } = persistenceOptions;
      if (!persistence) throw new Error('MCP project assignments require PostgreSQL persistence');
      const missingMcpProjects = await persistence.read(async reader => {
        const missing: string[] = [];
        for (const projectIds of Object.values(mcpProjectAssignments)) {
          for (const projectId of projectIds) {
            const project = await reader.getProject(projectId as import('@codexia/persistence-contracts').ProjectId);
            if (project?.id !== projectId) missing.push(projectId);
          }
        }
        return missing;
      });
      if (missingMcpProjects.length) throw new Error('CODEXIA_OAUTH_MCP_PROJECT_ASSIGNMENTS contains a project that does not exist');
    }
    startupMark('assignments_verified');
    await assertSnapshotProjectionReady(persistenceOptions.persistence, SNAPSHOT_PROJECTION_EPOCH);
    startupMark('projections_verified');
    const store = new CoreStore({ persistence: persistenceOptions.persistence });
    backupConsole = loadBackupConsole();
    return await startServer(
      {
        ...(backupConsole ? { backupConsole } : {}),
        store,
        ...persistenceOptions,
        oauthOwner,
        ...(oauthMcp ? { oauthMcp } : {}),
        betterAuth,
        closeBetterAuthOnShutdown: true,
        ...(corsAllowedOrigins ? { corsAllowedOrigins } : {}),
        trustProxy: readCodexiaEnvironment('TRUST_PROXY') === '1',
        runtimeOptions,
        profile,
      },
      true,
      closeOwnedResources,
    );
  } catch (error) {
    await closeOwnedResources().catch(() => undefined);
    throw error;
  }
}

async function assertSnapshotProjectionReady(persistence: PostgresPersistence, projectionEpoch: number): Promise<void> {
  await persistence.snapshotStartupMode();
  const selection = { limit: 10 };
  const [unprovenSnapshots, unmigratedPublishing, unmigratedNlpSettings] = await Promise.all([
    persistence.findUnprovenCurrentSnapshotProjectIds(projectionEpoch, selection),
    persistence.findUnmigratedPublishingProjectIds(selection),
    persistence.findUnmigratedNlpFeatureSettingsProjectIds(selection),
  ]);
  const pending = [...new Set([...unprovenSnapshots, ...unmigratedPublishing, ...unmigratedNlpSettings])];
  if (pending.length > 0) {
    const maintenanceScript = fileURLToPath(new URL('./maintain-snapshot-projections.js', import.meta.url)).replaceAll("'", "'\\''");
    throw new Error(
      `SNAPSHOT_PROJECTION_MAINTENANCE_REQUIRED: PostgreSQL projects ${pending.join(', ')} require maintenance for snapshot projections, Publishing records, or NLP feature settings. ` +
        `Run node '${maintenanceScript}' --check, then replace --check with --apply using the PostgreSQL writer before starting Codexia.`,
    );
  }
}

async function postgresPersistenceOptions() {
  const connectionString = readCodexiaEnvironment('DATABASE_URL');
  // PostgreSQL is the only manuscript authority; startup never has a local or Git fallback.
  if (!connectionString) {
    throw new Error('CODEXIA_DATABASE_URL is required for Codexia authoring');
  }
  const migrateOnStart = readCodexiaEnvironment('DATABASE_MIGRATE_ON_START');
  if (migrateOnStart !== undefined && migrateOnStart !== '0' && migrateOnStart !== '1') {
    throw new Error('CODEXIA_DATABASE_MIGRATE_ON_START must be 1 or 0');
  }
  if (migrateOnStart === '1') await initializeFreshPostgresSchema(connectionString);
  // A healthy connection alone cannot prove that this image supports the deployed schema.
  await verifyPostgresSchema(connectionString);
  startupMark('db_schema_verified');
  const persistence = createPostgresPersistence(connectionString);
  try {
    await persistence.checkHealth();
  } catch (error) {
    await persistence.close();
    throw new Error('Codexia PostgreSQL is unavailable at startup', { cause: error });
  }
  startupMark('db_connected');
  return { persistence, hostDatabase: createHostDatabasePool(connectionString), closePersistenceOnShutdown: true };
}

async function loadProfileRuntimeOptions(profile: string): Promise<Omit<ModuleRuntimeOptions, 'cacheDirectory'>> {
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(profile)) throw new Error('CODEXIA_PROFILE must be a valid profile name');
  const generated =
    readCodexiaEnvironment('MODULE_PROFILE_PATH') ??
    process.env.CODEXIA_BUILD_MODULE_PROFILE_PATH ??
    resolve(process.cwd(), 'profiles', profile, 'generated/server.mjs');
  let composition:
    | {
        profile?: unknown;
        moduleManifests?: ModuleRuntimeOptions['manifests'];
        moduleLoaders?: ModuleRuntimeOptions['loaders'];
        moduleDirectories?: ModuleRuntimeOptions['moduleDirectories'];
        moduleWorkerEntries?: ModuleRuntimeOptions['workerEntries'];
      }
    | undefined;
  try {
    composition = (await import(pathToFileURL(generated).href)) as typeof composition;
  } catch (error) {
    if (profile === 'core' && (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') {
      return { manifests: [], enabled: [] };
    }
    throw new Error(
      `Unable to load trusted ${profile} module composition from ${generated}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (composition?.profile !== profile || !Array.isArray(composition.moduleManifests))
    throw new Error(`Generated composition does not match profile ${profile}`);
  const enabledByEnvironment = readCodexiaEnvironment('ENABLED_MODULES');
  const manifests = composition.moduleManifests;
  const enabled =
    enabledByEnvironment === undefined
      ? manifests.map(manifest => manifest.id)
      : enabledByEnvironment
          .split(',')
          .map(id => id.trim())
          .filter(Boolean);
  if (new Set(enabled).size !== enabled.length || enabled.some(id => !manifests.some(manifest => manifest.id === id))) {
    throw new Error('Requested enabled module set does not match the immutable composition');
  }
  return {
    manifests: composition.moduleManifests,
    enabled,
    loaders: composition.moduleLoaders,
    moduleDirectories: composition.moduleDirectories,
    workerEntries: composition.moduleWorkerEntries,
  };
}

async function startServer(options: ApiServerOptions, profileStartup = false, closeOwnedResources?: () => Promise<void>): Promise<Server> {
  if (!options.hostDatabase) throw new Error('PostgreSQL host database is required for job history');
  // The server keeps this store: its recovery also measured the retained records, so no lifecycle listener ever waits for that.
  const history = new JobHistoryStore(options.hostDatabase);
  await history.recoverInterrupted();
  if (profileStartup) startupMark('history_verified');
  const host = process.env.HOST ?? '127.0.0.1';
  const port = parsePositivePort(process.env.PORT);
  const { server, ready } = createApiServer(options, profileStartup, history, closeOwnedResources);
  if (profileStartup) startupMark('server_created');
  try {
    await ready;
    await new Promise<void>((resolveListen, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.off('error', onError);
        resolveListen();
      });
    });
  } catch (error) {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    throw error;
  }
  if (profileStartup) startupMark('listening');
  console.info(`Codexia is listening on http://${host}:${port}`);
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  void start().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Codexia failed to start');
    process.exitCode = 1;
  });
}
