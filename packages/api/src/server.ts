import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, STATUS_CODES } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CODEXIA_OWNER_SCOPE } from '@codexia/contracts';
import type { CoreStore } from '@codexia/core';
import { ModuleRuntime, type ModuleRuntimeOptions, type WorkerJobLifecycleSnapshot } from '@codexia/module-runtime';
import { type Persistence, PersistenceError, type ProjectId } from '@codexia/persistence-contracts';
import { createHostDatabasePool, createPostgresPersistence, type PostgresPersistence } from '@codexia/persistence-postgres';
import Fastify, { type FastifyError, type FastifyInstance, type HTTPMethods } from 'fastify';
import type { Pool } from 'pg';
import { WebSocketServer } from 'ws';
import { verifyAuthSchema } from './auth-schema.js';
import { type BackupConsoleOptions, loadBackupConsole, registerBackupConsole } from './backup-console-routes.js';
import type { createBetterAuthRuntime } from './better-auth.js';
import { createDriveSyncHandlers, type DriveSyncService } from './drive-sync/routes.js';
import { createDriveSyncService } from './drive-sync/service.js';
import { readCodexiaEnvironment } from './environment.js';
import { type EventStreamClock, EventStreams } from './event-streams.js';
import { httpContract, httpContractSchemaController } from './http-contract.js';
import { deriveModuleHttpRoutes } from './http-contributions.js';
import { type JobEvent, JobHistoryError, JobHistoryStore } from './job-history-store.js';
import { LocalInferenceBridges, MAX_LOCAL_INFERENCE_FRAME_BYTES } from './local-inference-bridge.js';
import { readMcpChangeSets } from './mcp-events.js';
import { type MemberAccessStore, PostgresMemberAccessStore } from './member-access.js';
import type { OAuthMcpOptions } from './oauth-mcp.js';
import type { OAuthOwnerOptions } from './oauth-owner.js';
import { RecentActivityStore } from './recent-activity-store.js';
import { createActionHostFactory } from './server/action-host.js';
import { createCoreActionBuilder } from './server/core-actions.js';
import type { AdmissionPolicy, AssignmentView, Handler, RuntimeHttpHost, SendJson } from './server/handler-context.js';
import { createAuthHandlers } from './server/handlers/auth.js';
import { createContributionInvoker } from './server/handlers/module-contribution.js';
import { createPersistenceHandlers } from './server/handlers/persistence.js';
import { createPlatformHandlers } from './server/handlers/platform.js';
import { createProjectHandlers } from './server/handlers/project.js';
import { createProjectActionHandlers } from './server/handlers/project-actions.js';
import { type HttpFailure, httpFailure, isHttpFailure, queryOf, sendError, setSecurityHeaders } from './server/http-support.js';
import {
  createRequestScopes,
  createRuntimeShutdown,
  createServerLifecycle,
  installDrainingClose,
  startupMark,
} from './server/lifecycle.js';
import { createProjectAccess } from './server/project-access.js';
import { preparePublication } from './server/publication.js';
import { createRequestAdmission } from './server/request-admission.js';
import { serveStatic } from './server/static-assets.js';
import { createPostgresSpeakerState } from './speaker-state-store.js';

export {
  inspectPostgresSchema,
  packagedSchemaFingerprint,
} from '@codexia/persistence-postgres';

const BETTER_AUTH_HTTP_ROUTES = [
  ['GET', '/api/auth/oauth2/authorize'],
  ['POST', '/api/auth/oauth2/authorize'],
  ['POST', '/api/auth/oauth2/token'],
  ['POST', '/api/auth/oauth2/revoke'],
  ['POST', '/api/auth/oauth2/introspect'],
  ['POST', '/api/auth/oauth2/consent'],
  ['POST', '/api/auth/oauth2/continue'],
  ['GET', '/api/auth/get-session'],
  ['POST', '/api/auth/get-session'],
  ['GET', '/api/auth/list-sessions'],
  ['POST', '/api/auth/revoke-session'],
  ['POST', '/api/auth/revoke-other-sessions'],
  ['POST', '/api/auth/revoke-sessions'],
  ['POST', '/api/auth/sign-out'],
  ['POST', '/api/auth/sign-in/sso'],
  ['GET', '/api/auth/sso/callback/codexia-owner-oidc'],
  ['GET', '/api/auth/passkey/generate-authenticate-options'],
  ['POST', '/api/auth/passkey/verify-authentication'],
  ['GET', '/api/auth/passkey/generate-register-options'],
  ['POST', '/api/auth/passkey/verify-registration'],
  ['GET', '/api/auth/passkey/list-user-passkeys'],
  ['POST', '/api/auth/passkey/update-passkey'],
  ['POST', '/api/auth/passkey/delete-passkey'],
] as const;

const ROUTE_METHODS: readonly HTTPMethods[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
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
const DRIVE_SYNC_TICK_MS = 5_000;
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
  /** Additional users' assignments; without it only the owner is admitted. */
  memberAccess?: MemberAccessStore;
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
  /** Google Drive Markdown sync; without it its operations answer 503. */
  driveSync?: DriveSyncService;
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
      options.oauthOwner.introspectAccessToken !== options.oauthMcp.introspectAccessToken)
  ) {
    throw new Error('Owner and MCP OAuth must use the same introspection authority');
  }
  const trustProxy = options.trustProxy ?? false;
  const requestScopes = createRequestScopes();
  const access = createProjectAccess(options.store, options.persistence);
  const { freshReader } = access;
  const lifecycle = createServerLifecycle();
  const requestAdmission = createRequestAdmission({
    betterAuth: options.betterAuth,
    oauthOwner: options.oauthOwner,
    oauthMcp: options.oauthMcp,
    corsAllowedOrigins: options.corsAllowedOrigins,
    trustProxy,
    access,
    requestScopes,
    lifecycle,
    ...(options.memberAccess ? { memberAccess: options.memberAccess } : {}),
  });
  const staticDir = options.staticDir ?? resolve(process.cwd(), 'app/dist');
  if (!options.hostDatabase) throw new Error('PostgreSQL host database is required for job history');
  const jobHistory = history ?? new JobHistoryStore(options.hostDatabase);
  const recentActivity = new RecentActivityStore(options.hostDatabase);
  const asyncDomainJobControllers = new Set<AbortController>();
  const activeDomainJobIds = new Set<string>();
  const projectEventStreams = new EventStreams(100, 30_000, options.eventStreamClock);
  const jobEventStreams = new EventStreams(100, 30_000, options.eventStreamClock);
  const localInferenceBridges = new LocalInferenceBridges();
  const unsubscribeCredentialRevocations =
    options.betterAuth.subscribeCredentialRevocations?.(revocation => {
      projectEventStreams.revokeCredential(revocation);
      jobEventStreams.revokeCredential(revocation);
      localInferenceBridges.revokeCredential(revocation);
    }) ?? (() => {});
  const eventAccess = options.oauthMcp && options.betterAuth.mcpEventAccess?.(options.oauthMcp.ownerSubject);
  const mcpEvents = eventAccess && {
    subscriptions: eventAccess.subscriptions,
    projectFor: eventAccess.projectFor,
    readChangeSets: (projectId: string) => readMcpChangeSets(options.store, projectId),
  };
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
      ...(mcpEvents ? { mcpEvents } : {}),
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
    // Proposal and operation IDs may be 128 characters; the router default is 100.
    routerOptions: { maxParamLength: 128 },
    schemaController: httpContractSchemaController,
  });
  // A restart resumes delivery to stored subscriptions without waiting for the next MCP request.
  if (mcpEvents)
    app.addHook('onReady', async () => {
      try {
        for await (const _ of mcpEvents.subscriptions.listByName('changeset.status_changed')) {
          await runtime.activate('mcp');
          break;
        }
      } catch {
        console.error('Codexia MCP event delivery could not resume at startup.');
      }
    });
  const publishJobEvent = (event: JobEvent): void => {
    jobEventStreams.publish(`data: ${JSON.stringify(event)}\n\n`, event.jobId);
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
  app.setErrorHandler(async (error: FastifyError, request, reply) => {
    // Admission and non-MCP errors keep ApiError. Only authenticated MCP
    // POSTs that reached the JSON parser get the JSON-RPC parse error.
    const route = request.routeOptions.url;
    const mcpPost = request.method === 'POST' && (route === '/mcp' || route === '/api/projects/:projectId/modules/mcp/streamable');
    if (
      mcpPost &&
      error.statusCode === 400 &&
      !error.validationContext &&
      (error instanceof SyntaxError || error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY')
    ) {
      try {
        // A malformed body has no project selector. Authenticate before reporting its JSON-RPC error.
        const policy = route === '/mcp' ? 'mcp' : 'mcp-module';
        await requestAdmission.admit(
          request.raw,
          reply.raw,
          (request.params ?? {}) as Record<string, string>,
          queryOf(request.raw),
          policy,
        );
        void reply
          .code(400)
          .type('application/json; charset=utf-8')
          .send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      } catch (admissionError) {
        error = admissionError as FastifyError;
      }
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
        route === '/api/projects/:projectId/snapshot' &&
        error.validation?.some(issue => issue.instancePath === '/projection')
          ? 'INVALID_PROJECTION'
          : error.validationContext === 'querystring' && queryOf(request.raw).has('view')
            ? 'INVALID_SNAPSHOT'
            : error.validationContext === 'querystring'
              ? 'INVALID_QUERY'
              : error.validationContext === 'params'
                ? 'INVALID_ID'
                : 'INVALID_BODY';
      // The validator message names the field and the violated rule, so an over-limit value is distinguishable from a blank one.
      failure = httpFailure(400, code, `Request does not match the HTTP contract: ${error.message}`);
    } else if (error.statusCode === 400) failure = httpFailure(400, 'INVALID_JSON', 'Request body must be valid JSON');
    else {
      console.error('Unhandled Codexia API error', error);
      failure = httpFailure(500, 'INTERNAL_ERROR', 'Internal server error');
    }
    void reply.code(failure.status).send({ error: failure.message, code: failure.code });
  });
  const driveSync = options.driveSync;
  // Pending uploads and missed notifications are found again by each pass, so a restart needs no replay.
  const driveSyncTimer =
    driveSync &&
    setInterval(() => {
      void driveSync.engine.run().catch(() => console.error('Codexia Drive sync pass failed.'));
    }, DRIVE_SYNC_TICK_MS).unref();
  app.addHook('onClose', async () => {
    try {
      clearInterval(driveSyncTimer);
      localInferenceBridges.close();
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

  const handlers: Record<string, Handler> = {
    ...createPlatformHandlers({
      ...(options.memberAccess ? { memberAccess: options.memberAccess } : {}),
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
    ...createAuthHandlers({ betterAuth: options.betterAuth, trustProxy, oauthMcpMetadata: requestAdmission.oauthMcpMetadata }),
    ...createDriveSyncHandlers({ service: options.driveSync, persistence: options.persistence, betterAuth: options.betterAuth }),
  };
  for (const schema of httpContract.schemas) app.addSchema(schema);

  const register = (
    instance: FastifyInstance,
    method: HTTPMethods,
    url: string,
    handler: Handler,
    contract?: (typeof httpContract.routes)[number],
    policy: AdmissionPolicy = 'public',
  ) => {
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
        const crossOrigin = requestAdmission.checkOrigin(
          input,
          response,
          url.startsWith('/api/') || url === '/mcp',
          policy === 'mcp' || policy === 'mcp-module',
        );
        requestAdmission.checkPathParams(params);
        // The project of an MCP tool call is part of its JSON body. Admit it once, after the bounded body parser.
        if (policy !== 'mcp' && policy !== 'mcp-module') {
          const admitted = await requestAdmission.admit(input, response, params, query, policy, undefined, contract?.admission);
          requestAdmission.routeContexts.set(request, { ...admitted, params, query, crossOrigin });
        }
        const requestContentTypes = contract?.requestContentTypes ?? [];
        if (requestContentTypes.length > 0) {
          const contentType = input.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
          if (!requestContentTypes.includes(contentType)) {
            // Preserve the OAuth challenge for unauthenticated MCP requests even without a body.
            if (policy === 'mcp' || policy === 'mcp-module') {
              await requestAdmission.admit(input, response, params, query, policy, undefined, contract?.admission);
            }
            throw httpFailure(415, 'JSON_REQUIRED', 'Send a supported request body');
          }
        }
      },
      preValidation: async (request, reply) => {
        if (policy !== 'mcp' && policy !== 'mcp-module') return;
        const params = (request.params ?? {}) as Record<string, string>;
        const query = queryOf(request.raw);
        const crossOrigin = requestAdmission.checkOrigin(request.raw, reply.raw, true, true);
        const admitted = await requestAdmission.admit(
          request.raw,
          reply.raw,
          params,
          query,
          policy,
          undefined,
          contract?.admission,
          request.body,
        );
        requestAdmission.routeContexts.set(request, { ...admitted, params, query, crossOrigin });
      },
      onSend: async (request, reply, payload) => {
        // Every ordinary successful MCP HTTP response must still be authorized at delivery.
        // Hijacked MCP transports use their own guarded result boundary.
        const admitted = requestAdmission.routeContexts.get(request);
        if (admitted?.admittedMcpClient && reply.statusCode < 400) await admitted.requireCurrentMcpAssignment();
        return payload;
      },
      handler: async (request, reply) => {
        const admitted = requestAdmission.routeContexts.get(request);
        if (!admitted) throw new Error('The request was not admitted before its handler ran');
        const json: SendJson = (status, value) => {
          void reply.code(status).type('application/json; charset=utf-8').send(value);
        };
        const run = async (view?: AssignmentView) =>
          handler({
            ...admitted,
            ...view,
            request: request.raw,
            response: reply.raw,
            reply,
            parsedBody: request.body,
            json,
            reject: (status, code, message) => json(status, { error: message, code }),
          });
        // A member's change is ordered against changes of that member's assignment and re-authorized inside that
        // order. MCP clients change only through `withCoauthorGrant`, which takes the same member lock itself.
        const mutation = policy !== 'mcp' && policy !== 'mcp-module' && request.method !== 'GET' && request.method !== 'HEAD';
        try {
          if (mutation && !admitted.isBearer) await admitted.commit(run);
          else await run();
          const projectMutation =
            mutation &&
            contract &&
            (contract.url === '/api/projects' ||
              contract.url.startsWith('/api/projects/') ||
              contract.url.startsWith('/api/v1/persistence/projects/'));
          if (projectMutation && reply.statusCode >= 200 && reply.statusCode < 300)
            projectEventStreams.publish('event: project-changed\ndata: {}\n\n');
        } catch (error) {
          if (reply.raw.headersSent || reply.sent) {
            reply.raw.destroy(error instanceof Error ? error : undefined);
          } else {
            throw error;
          }
        }
        // reply.send() may still be awaiting asynchronous onSend authorization.
        // Returning the reply prevents Fastify's async handler from sending undefined in parallel.
        return reply;
      },
    });
  };

  const ownerSecurityAdapters = new Set([
    'owner_security_identity_get',
    'owner_security_revoke_consent_post',
    'owner_oidc_get',
    'owner_oidc_stage_post',
    'owner_oidc_link_start_post',
    'owner_oidc_activate_post',
    'owner_oidc_disable_post',
    'owner_oidc_remove_post',
    'mcp_clients_get',
    'mcp_clients_set_post',
    'mcp_clients_remove_post',
    'members_get',
    'members_invite_post',
    'members_invitation_revoke_post',
    'members_access_post',
    'members_status_post',
    'members_sessions_revoke_post',
    'member_mcp_clients_get',
    'member_mcp_clients_set_post',
    'member_mcp_clients_remove_post',
    'member_invitation_start_post',
  ]);
  const requiredHandler = (operationId: string) => {
    const found = handlers[operationId];
    if (!found) throw new Error(`Handler ${operationId} is not registered`);
    return found;
  };
  for (const operationId of ownerSecurityAdapters) handlers[operationId] = requiredHandler('betterAuthWeb');
  handlers.auth_methods_get = requiredHandler('betterAuthWeb');
  handlers.api_browser_version_get = requiredHandler('api_version_get');

  const invokeContribution = createContributionInvoker({
    runtime,
    actionHost,
    access,
    localInferenceForProject: (projectId, authorization, memberUserId) =>
      localInferenceBridges.forProject(projectId, authorization, memberUserId),
    ...(eventAccess ? { eventPrincipalFor: eventAccess.principal } : {}),
    trustProxy,
  });
  const moduleHttpRoutes = deriveModuleHttpRoutes(runtime.httpRegistrationManifests());
  const contractByRoute = new Map(httpContract.routes.map(route => [`${route.method} ${route.url}`, route]));
  const standaloneMcp = invokeContribution(
    { moduleId: 'mcp', contributionId: 'streamable', effect: 'propose', access: 'owner', relativePath: 'streamable' },
    true,
  );

  const { persistenceHandler, openWorkExport } = createPersistenceHandlers({
    persistence: options.persistence,
    access,
    admit: requestAdmission.admit,
    driveSync: options.driveSync?.engine,
  });
  for (const route of httpContract.routes) {
    const policy = route.admission.kind;
    if (policy !== 'public' && policy !== 'api' && policy !== 'persistence' && policy !== 'mcp') continue;
    const handler =
      policy === 'mcp'
        ? standaloneMcp
        : policy === 'persistence'
          ? route.operationId === 'persistence_project_open_export_get'
            ? openWorkExport
            : persistenceHandler(route)
          : (handlers[route.operationId] ?? (route.method === 'HEAD' ? handlers[route.operationId.replace(/_head$/u, '_get')] : undefined));
    if (!handler) throw new Error(`No handler registered for ${route.operationId}`);
    register(app, route.method, route.url, handler, route, policy);
  }

  registerBackupConsole(app, options.betterAuth, options.backupConsole, () => lifecycle.shuttingDown);

  app.register(async auth => {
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
  if (requestAdmission.oauthMcpMetadataUrl && requestAdmission.oauthMcpMetadata) {
    register(app, 'GET', new URL(requestAdmission.oauthMcpMetadataUrl).pathname, requiredHandler('protectedResourceMetadata'));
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

  app.setNotFoundHandler(async (request, reply) => {
    const rawPath = (request.url ?? '/').split('?', 1)[0] ?? '/';
    const isApi = rawPath.startsWith('/api/') || rawPath === '/mcp';
    const isMcp = rawPath === '/mcp' || /^\/api\/projects\/[^/]+\/modules\/mcp\/streamable$/u.test(rawPath);
    const crossOrigin = requestAdmission.checkOrigin(request.raw, reply.raw, isApi, isMcp);
    const methods = ROUTE_METHODS.filter(method => app.findRoute({ method, url: rawPath }));
    if (methods.length > 0) {
      if (request.method === 'OPTIONS' && isApi) {
        if (crossOrigin) requestAdmission.checkCorsPreflight(request.raw, reply.raw, methods, isMcp);
        return reply
          .code(204)
          .header('Allow', [...methods, 'OPTIONS'].join(', '))
          .send();
      }
      reply.header('Allow', methods.join(', '));
      throw httpFailure(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
    }
    if (['GET', 'HEAD'].includes(request.method) && !isApi) {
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
  const sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: MAX_LOCAL_INFERENCE_FRAME_BYTES,
    perMessageDeflate: false,
  });
  server.on('upgrade', (request, socket, head) => {
    const reject = (status: number) => {
      if (!socket.destroyed)
        socket.end(
          `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n`,
        );
    };
    const onError = () => socket.destroy();
    socket.on('error', onError);
    void ready
      .then(async () => {
        const { projectId, memberUserId, session, validateSession } = await requestAdmission.admitLocalInferenceUpgrade(request, () =>
          ['mcp', 'assistant'].every(id => ['enabled-idle', 'active'].includes(runtime.status(id).availability)),
        );
        if (socket.destroyed || lifecycle.shuttingDown) return reject(503);
        // ws validates the handshake synchronously. Invalid handshakes never reserve a project.
        if (localInferenceBridges.has(projectId, memberUserId)) return reject(409);
        if (localInferenceBridges.full) return reject(503);
        socket.off('error', onError);
        sockets.handleUpgrade(request, socket, head, ws =>
          localInferenceBridges.attach(projectId, session, ws, validateSession, memberUserId),
        );
      })
      .catch((error: unknown) => reject(isHttpFailure(error) ? error.status : 503));
  });
  installDrainingClose(server, {
    app,
    lifecycle,
    requestScopes,
    streams: { project: projectEventStreams, job: jobEventStreams },
    localInference: localInferenceBridges,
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
    'OIDC_ISSUER',
    'OIDC_CLIENT_ID',
    'OIDC_CLIENT_SECRET',
    'OAUTH_ISSUER',
    'OAUTH_AUDIENCE',
    'OAUTH_JWKS_URL',
  ];
  if (deprecatedSettings.some(setting => readCodexiaEnvironment(setting) !== undefined)) {
    throw new Error('Standalone authentication supports only Better Auth settings');
  }
  const configuredAuthMode = readCodexiaEnvironment('AUTH_MODE');
  if (configuredAuthMode === 'setup-only') {
    const { createAccessVerifier, createOwnerSetupApp, readOwnerSetupConfig } = await import('./owner-setup.js');
    const { config, access } = readOwnerSetupConfig();
    if (!access) throw new Error('Setup publication requires the Cloudflare Access team and AUD');
    const app = createOwnerSetupApp(config, createAccessVerifier(access));
    try {
      await app.verifySchema();
      const path = readCodexiaEnvironment('API_SOCKET');
      if (path !== undefined) await app.listen(await preparePublication(app.server, path, config.publicOrigin));
      else await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: parsePositivePort(process.env.PORT) });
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
    authSecret: readCodexiaEnvironment('AUTH_SECRET'),
    introspectionClientId: readCodexiaEnvironment('OAUTH_INTROSPECTION_CLIENT_ID'),
    introspectionClientSecret: readCodexiaEnvironment('OAUTH_INTROSPECTION_CLIENT_SECRET'),
    ownerSubject: readCodexiaEnvironment('OAUTH_OWNER_SUBJECT'),
    ownerClientIds: readCodexiaEnvironment('OAUTH_OWNER_CLIENT_IDS'),
    apiAudience: readCodexiaEnvironment('API_AUDIENCE'),
    oidcAllowedOrigins: readCodexiaEnvironment('OIDC_ALLOWED_ORIGINS'),
  };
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
  const ownerClientIds = betterAuthValues.ownerClientIds
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const { CODEXIA_IOS_REDIRECT_URI, createBetterAuthRuntime } = await import('./better-auth.js');
  const [iosClientId] = ownerClientIds;
  if (ownerClientIds.length !== 1 || !iosClientId) throw new Error('Exactly one iOS OAuth owner client is required');
  const memberAccess = new PostgresMemberAccessStore(() => {
    if (!persistenceOptions) throw new Error('PostgreSQL persistence is not ready');
    return persistenceOptions.hostDatabase;
  });
  const betterAuth = createBetterAuthRuntime({
    memberAccess,
    databaseUrl: databaseUrl,
    publicOrigin: publicOrigin,
    oidcAllowedOrigins: (betterAuthValues.oidcAllowedOrigins ?? '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean),
    authSecret: authSecret,
    oauthIntrospectionClientId: introspectionClientId,
    oauthIntrospectionClientSecret: introspectionClientSecret,
    ownerSubject: ownerSubject,
    ...(betterAuthValues.apiAudience ? { apiAudience: betterAuthValues.apiAudience } : {}),
    ownerClientIds,
    existingProjectIds: async ids => {
      if (!persistenceOptions) throw new Error('PostgreSQL persistence is not ready');
      return persistenceOptions.persistence.read(async reader => {
        if (!reader.listProjectPage) throw new Error('PostgreSQL persistence reader must support listProjectPage');
        return (await reader.listProjectPage(ids.length, undefined, ids as ProjectId[])).map(project => project.id);
      });
    },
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
    const oauthMcp: OAuthMcpOptions = {
      issuer: betterAuth.issuer,
      audience: betterAuth.mcpResource,
      introspectAccessToken: betterAuth.introspectAccessToken,
      delegationsFor: betterAuth.mcpClientDelegations,
      isActiveMember: betterAuth.isActiveMember,
      ownerClientIds,
      ownerSubject: ownerSubject,
    };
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
    await assertSnapshotProjectionReady(persistenceOptions.persistence, SNAPSHOT_PROJECTION_EPOCH);
    startupMark('projections_verified');
    const store = new CoreStore({ persistence: persistenceOptions.persistence });
    backupConsole = loadBackupConsole();
    return await startServer(
      {
        ...(backupConsole ? { backupConsole } : {}),
        store,
        ...persistenceOptions,
        driveSync: createDriveSyncService({
          database: persistenceOptions.hostDatabase,
          persistence: persistenceOptions.persistence,
          authSecret,
          publicOrigin,
        }),
        oauthOwner,
        oauthMcp,
        betterAuth,
        memberAccess,
        closeBetterAuthOnShutdown: true,
        ...(corsAllowedOrigins ? { corsAllowedOrigins } : {}),
        trustProxy: readCodexiaEnvironment('API_SOCKET') === undefined && readCodexiaEnvironment('TRUST_PROXY') === '1',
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
  const pending = await persistence.findUnprovenCurrentSnapshotProjectIds(projectionEpoch, { limit: 10 });
  if (pending.length > 0) {
    const maintenanceScript = fileURLToPath(new URL('./maintain-snapshot-projections.js', import.meta.url)).replaceAll("'", "'\\''");
    throw new Error(
      `SNAPSHOT_PROJECTION_MAINTENANCE_REQUIRED: PostgreSQL projects ${pending.join(', ')} require snapshot projection maintenance. ` +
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
  const path = readCodexiaEnvironment('API_SOCKET');
  const endpoint = path === undefined ? { host, port: parsePositivePort(process.env.PORT) } : undefined;
  const { server, ready } = createApiServer(options, profileStartup, history, closeOwnedResources);
  if (profileStartup) startupMark('server_created');
  try {
    await ready;
    const listener = endpoint ?? (await preparePublication(server, path ?? '', readCodexiaEnvironment('PUBLIC_ORIGIN') ?? ''));
    await new Promise<void>((resolveListen, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(listener, () => {
        server.off('error', onError);
        resolveListen();
      });
    });
  } catch (error) {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    throw error;
  }
  if (profileStartup) startupMark('listening');
  console.info(endpoint ? `Codexia is listening on http://${host}:${endpoint.port}` : 'Codexia is listening on the publication socket');
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  void start().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Codexia failed to start');
    process.exitCode = 1;
  });
}
