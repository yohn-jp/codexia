import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, get as httpGet, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ActionResult,
  ChangeOperation,
  ChangeProposal,
  HttpContribution,
  JobRequest,
  ModuleAction,
  ModuleDefinition,
  ModuleManifest,
  ProposalStatus,
  SnapshotId,
  ValueSchema,
} from '@codexia/contracts';
import { delegationPreset } from '@codexia/contracts';
import { coreProposalIdForChangeSet } from '@codexia/contracts/narrative-reference';
import { CoreStore, type CoreStore as CoreStoreShape } from '@codexia/core';
import { ModuleRuntime } from '@codexia/module-runtime';
import type { ChangeSetApplicationResult, ChangeSetId, ChangeSetResult, JsonObject } from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import { fromNodeHeaders } from 'better-auth/node';
import { Pool } from 'pg';
import { httpContract } from './http-contract.js';
import { JobHistoryError, JobHistoryStore, type WorkerJobLifecycle } from './job-history-store.js';
import type { createOAuthMcpAuthenticator } from './oauth-mcp.js';
import { type ApiServerOptions, createServer, start } from './server.js';

const ACCESS_TOKEN = 'test-access-token-which-is-longer-than-32-characters';
const SNAPSHOT: SnapshotId = { projectId: 'project-1', projectVersion: 1 };
async function fetchWithHost(input: string, init: RequestInit, host: string): Promise<Response> {
  const url = new URL(input);
  const headers = new Headers(init.headers);
  headers.set('host', host);
  headers.set('connection', 'close');
  const body = typeof init.body === 'string' ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : undefined;
  return new Promise((resolveResponse, reject) => {
    const request = httpRequest(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        method: init.method ?? 'GET',
        path: `${url.pathname}${url.search}`,
        headers: Object.fromEntries(headers.entries()),
      },
      response => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item);
          else if (value !== undefined) responseHeaders.set(name, value);
        }
        const status = response.statusCode ?? 500;
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            response.on('data', (chunk: Buffer | string) => controller.enqueue(Buffer.from(chunk)));
            response.on('error', error => controller.error(error));
            response.on('end', () => controller.close());
          },
          cancel() {
            response.destroy();
          },
        });
        resolveResponse(new Response([204, 205, 304].includes(status) ? null : bodyStream, { status, headers: responseHeaders }));
      },
    );
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}
let hostDatabasePool: Pool | undefined;
/** One migrated disposable PostgreSQL pool for host job history; closed with the test process. */
async function testHostDatabase(): Promise<Pool> {
  const url = process.env.CODEXIA_TEST_DATABASE_URL;
  if (!url) throw new Error('CODEXIA_TEST_DATABASE_URL must name a disposable PostgreSQL test database for host job history tests');
  if (!hostDatabasePool) {
    await initializeFreshPostgresSchema(url);
    hostDatabasePool = new Pool({ connectionString: url });
  }
  return hostDatabasePool;
}

after(async () => {
  await hostDatabasePool?.end();
});

beforeEach(async () => {
  await (await testHostDatabase()).query('TRUNCATE codexia_job_history.job, codexia_job_history.inbox, codexia_activity.cursor CASCADE');
});

async function hostHistoryText(): Promise<string> {
  const pool = await testHostDatabase();
  const jobs = await pool.query('SELECT * FROM codexia_job_history.job ORDER BY id');
  const inbox = await pool.query('SELECT * FROM codexia_job_history.inbox ORDER BY position');
  return JSON.stringify({ jobs: jobs.rows, inbox: inbox.rows });
}

async function nativePersistence(t: { after(callback: () => Promise<void>): void }) {
  const url = process.env.CODEXIA_TEST_DATABASE_URL;
  if (!url) throw new Error('CODEXIA_TEST_DATABASE_URL must name a disposable PostgreSQL test database for native Core API recovery tests');
  await initializeFreshPostgresSchema(url);
  const persistence = createPostgresPersistence(url);
  t.after(() => persistence.close());
  return persistence;
}

async function nativeProject(t: { after(callback: () => Promise<void>): void }, title: string) {
  const persistence = await nativePersistence(t);
  const store = new CoreStore({ persistence });
  const project = await store.createProject({ title: `${title} ${randomUUID()}` });
  return { persistence, store, project };
}

const TEST_PROJECT = {
  id: 'project-1',
  title: 'A Work',
  version: 1,
  settings: {},
  createdAt: '2026-10-17T00:00:00.000Z',
  updatedAt: '2026-10-17T00:00:00.000Z',
};
/** Admission-only fixture. Persistence integration cases below use a disposable PostgreSQL schema. */
function present<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

function makeStore(onSaveScene: () => void = () => undefined): CoreStoreShape {
  const project = TEST_PROJECT;
  return {
    listProjectsPage: async () => ({ projects: [project], nextCursor: null }),
    createProject: async ({ title }: { title: string }) => ({ ...project, id: 'project-2', title, version: 1 }),
    status: async () => ({ ...SNAPSHOT, state: 'durable' as const }),
    observe: async () => ({ snapshot: SNAPSHOT, observedAt: '2026-10-17T00:00:00.000Z', state: 'fresh' }),
    saveScene: async () => {
      onSaveScene();
      throw Error('direct scene writes are forbidden');
    },
  } as unknown as CoreStore;
}

function admissionPersistence(store: CoreStore, projects?: readonly { id: string; title: string }[]): ApiServerOptions['persistence'] {
  return {
    async checkHealth() {},
    async read<T>(read: (reader: { getProject(id: string): Promise<unknown> }) => Promise<T>) {
      return read({
        async getProject(id) {
          const project = (projects ?? (await store.listProjectsPage()).projects).find(item => item.id === id);
          return project
            ? { ...project, version: 1, settings: {}, createdAt: '2026-10-17T00:00:00.000Z', updatedAt: '2026-10-17T00:00:00.000Z' }
            : null;
        },
      });
    },
  } as unknown as ApiServerOptions['persistence'];
}

function makeSnapshotStore() {
  const proposed: ChangeProposal[] = [];
  const approvals: Array<{ proposalId: string; operationIds: string[]; authorScope: string }> = [];
  const pinnedReads: Array<number | undefined> = [];
  const snapshotReads: Array<{ kind: 'tree' | 'scene' | 'views'; pinned?: SnapshotId }> = [];
  const document = {
    path: 'manuscript/ms-one/scene-one.md',
    content: '---\nid: scene-one\n---\n\nA harbor at night.\n',
    revision: 'body-revision',
  };
  const documentId = '74182b28-459c-4bf1-b9bd-0ec48917ad4e';
  const revisionId = '11111111-1111-4111-8111-111111111111';
  const manuscriptDocument = {
    ...document,
    fromUtf16: 0,
    toUtf16: document.content.length,
    totalUtf16: document.content.length,
    nextFromUtf16: null,
  };
  const scene = (sceneId: string) => ({
    scene: { id: sceneId, title: 'Opening', revision: 'scene-revision' },
    document: { ...manuscriptDocument, documentId, baseRevisionId: revisionId },
    metadata: { path: 'plot/volumes/v1/chapters/c1/scenes/scene-one.yaml', content: 'id: scene-one\n', revision: 'metadata-revision' },
  });
  const store = Object.assign(makeStore(), {
    async reader(_projectId: string, pinned?: SnapshotId) {
      pinnedReads.push(pinned?.projectVersion);
      return {
        snapshot: pinned ?? SNAPSHOT,
        async read(path: string, encoding: 'utf8' | 'base64' = 'utf8') {
          if (path !== document.path) return null;
          return {
            content: encoding === 'base64' ? Buffer.from(document.content).toString('base64') : document.content,
            revision: document.revision,
          };
        },
        async list(prefix: string) {
          return prefix === 'manuscript/' ? [document.path] : [];
        },
      };
    },
    async resolveSnapshotDocument(_projectId: string, path: string, pinned?: SnapshotId) {
      return { snapshot: pinned ?? SNAPSHOT, documentId: path === document.path ? documentId : null };
    },
    async readTreeSnapshot(_projectId: string, pinned?: SnapshotId) {
      snapshotReads.push({ kind: 'tree', pinned });
      return { snapshot: pinned ?? SNAPSHOT, tree: { title: 'A Work', volumes: [] } };
    },
    async readSceneSnapshot(_projectId: string, sceneId: string, pinned?: SnapshotId) {
      snapshotReads.push({ kind: 'scene', pinned });
      return { snapshot: pinned ?? SNAPSHOT, ...scene(sceneId) };
    },
    async listManuscriptSnapshots(_projectId: string, manuscriptId: string, sceneId?: string, pinned?: SnapshotId) {
      return {
        snapshot: pinned ?? SNAPSHOT,
        documentId,
        headRevisionId: revisionId,
        nextBefore: null,
        snapshots: [{ id: revisionId, manuscriptId, sceneId, createdAt: Date.now(), charCount: 18, source: 'postgres' }],
      };
    },
    async readManuscriptSnapshot(_projectId: string, snapshotId: string, manuscriptId: string, _sceneId?: string, pinned?: SnapshotId) {
      return {
        snapshot: pinned ?? SNAPSHOT,
        manuscriptSnapshot: { id: snapshotId, manuscriptId, documentId, document: manuscriptDocument },
      };
    },
    async searchSnapshot(_projectId: string, query: string, limit = 20, pinned?: SnapshotId) {
      pinnedReads.push(pinned?.projectVersion);
      return {
        snapshot: pinned ?? SNAPSHOT,
        results: [
          {
            id: 'scene-one',
            type: 'scene',
            name: 'Opening',
            snippet: 'A harbor at night.',
            filePath: document.path,
            score: 1,
            field: 'body',
            offset: 2,
            length: query.length,
          },
        ].slice(0, limit),
      };
    },
    async writingStatsSnapshot(_projectId: string, pinned?: SnapshotId) {
      pinnedReads.push(pinned?.projectVersion);
      return { snapshot: pinned ?? SNAPSHOT, stats: { totalCharCount: 20, totalPages400: 1, volumes: [], sceneById: {} } };
    },
    async listProposals() {
      return [];
    },
    async getProposal() {
      return null;
    },
    async propose(_projectId: string, proposal: ChangeProposal) {
      proposed.push(proposal);
      return proposal;
    },
    async approve(_projectId: string, approval: { proposalId: string; operationIds: string[]; authorScope: string }) {
      approvals.push(approval);
    },
    async apply(_projectId: string, operation: ChangeOperation) {
      return {
        operationId: operation.id,
        generation: operation.generation,
        projectVersion: operation.baseProjectVersion + 1,
        revisions: operation.writes.map(({ path, revision }) => ({ path, revision })),
      };
    },
  }) as unknown as CoreStore;
  return { store, proposed, approvals, pinnedReads, snapshotReads };
}

interface PublishingObservations {
  paths: string[];
  forwardedHeaders?: {
    authorization: string | null;
    cookie: string | null;
    proxyAuthorization: string | null;
  };
  publicCoreActions?: ActionResult;
  publicActionIds?: string[];
  linkedReaderError?: string;
}

function withHttpDescriptors(manifest: ModuleManifest, definition: ModuleDefinition): ModuleManifest {
  return { ...manifest, http: definition.http?.map(({ handle: _handle, ...descriptor }) => descriptor) ?? [] };
}

function publishingRuntime(cacheDirectory: string, observed: PublishingObservations): ModuleRuntime {
  const manifest: ModuleManifest = {
    id: 'publishing',
    version: '0.1.0',
    contractVersion: 1,
    dependencies: [],
    provides: [],
    requires: [],
    statePaths: [],
    locality: 'local',
  };
  const schema: ValueSchema = {
    parse(value) {
      return value;
    },
  };
  const readCore: ModuleAction = {
    id: 'read-core',
    effect: 'read',
    inputSchema: schema,
    outputSchema: schema,
    async invoke(_input, context): Promise<ActionResult> {
      return context.invoke('core.status', {});
    },
  };
  const definition: ModuleDefinition = {
    manifest,
    actions: [readCore],
    ui: [],
    http: [
      {
        id: 'share',
        path: 'share/:token',
        methods: ['GET'],
        access: 'public',
        effect: 'read',
        async handle(request, context) {
          observed.paths.push(new URL(request.url).pathname);
          observed.forwardedHeaders = {
            authorization: request.headers.get('authorization'),
            cookie: request.headers.get('cookie'),
            proxyAuthorization: request.headers.get('proxy-authorization'),
          };
          observed.publicCoreActions = await context.invoke('core.proposals.list', {});
          observed.publicActionIds = (await context.listActions()).map(({ id }) => id);
          try {
            await context.linkedReader('123');
          } catch (error) {
            observed.linkedReaderError =
              typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unavailable';
          }
          return Response.json(
            { path: new URL(request.url).pathname, access: context.projectId, snapshot: context.reader.snapshot.projectVersion },
            {
              headers: {
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
                'X-Robots-Tag': 'noindex, nofollow',
              },
            },
          );
        },
      },
    ],
    async dispose() {},
  };
  return new ModuleRuntime({
    manifests: [withHttpDescriptors(manifest, definition)],
    enabled: ['publishing'],
    loaders: { publishing: async () => definition },
    cacheDirectory,
  });
}

function actionBoundaryRuntime(cacheDirectory: string, onLinkedRead?: (stage: 'before' | 'after') => void): ModuleRuntime {
  const schema: ValueSchema = {
    parse(value) {
      return value;
    },
  };
  const mcpManifest: ModuleManifest = {
    id: 'mcp',
    version: '0.1.0',
    contractVersion: 1,
    dependencies: [],
    provides: [],
    requires: [],
    statePaths: [],
    locality: 'local',
  };
  const nlpManifest: ModuleManifest = {
    id: 'nlp',
    version: '0.1.0',
    contractVersion: 1,
    dependencies: [],
    provides: [],
    requires: [],
    statePaths: [],
    locality: 'local',
  };
  const mcpDefinition: ModuleDefinition = {
    manifest: mcpManifest,
    actions: [
      {
        id: 'propose',
        effect: 'propose',
        inputSchema: schema,
        outputSchema: schema,
        async invoke(input, context): Promise<ActionResult> {
          const proposal = await context.propose([input as ChangeOperation]);
          return { ok: true, snapshot: context.reader.snapshot, data: { proposal } };
        },
      },
    ],
    ui: [],
    http: [
      {
        id: 'propose',
        path: 'propose',
        methods: ['POST'],
        access: 'owner',
        effect: 'propose',
        async handle(request, context) {
          const proposal = await context.propose([(await request.json()) as ChangeOperation]);
          return Response.json({ source: proposal.source });
        },
      },
      {
        id: 'streamable',
        path: 'streamable',
        methods: ['GET', 'POST'],
        access: 'owner',
        effect: 'propose',
        async handle(request, context) {
          if (request.method === 'POST') {
            const mcp = (await import(new URL('../../../modules/mcp/dist/index.js', import.meta.url).href)) as {
              createMcpHttpContribution(options: { strict: boolean }): HttpContribution;
            };
            return mcp.createMcpHttpContribution({ strict: false }).handle(request, context);
          }
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('data: ready\n\n'));
              },
            }),
            {
              headers: {
                'Content-Type': 'text/event-stream',
                'X-Test-MCP-Project': context.projectId,
              },
            },
          );
        },
      },
      {
        id: 'native-propose',
        path: 'native-propose',
        methods: ['POST'],
        access: 'owner',
        effect: 'propose',
        async handle(request, context) {
          return Response.json(await context.invoke('core.knowledge.propose', await request.json()));
        },
      },
      {
        id: 'compute',
        path: 'compute',
        methods: ['POST'],
        access: 'owner',
        effect: 'compute',
        async handle(request, context) {
          const input = (await request.json()) as { operation?: ChangeOperation; linkedProjectId?: string };
          const document = await context.reader.read('manuscript/ms-one/scene-one.md');
          const nested = await context.invoke('nlp.analyze', {});
          let linkedProjectError: string | null = null;
          if (input.linkedProjectId) {
            try {
              onLinkedRead?.('before');
              await context.linkedReader(input.linkedProjectId);
              onLinkedRead?.('after');
            } catch (error) {
              linkedProjectError = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown';
            }
          }
          let proposalCode: string | null = null;
          try {
            await context.propose([input.operation as ChangeOperation]);
          } catch (error) {
            proposalCode = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown';
          }
          return Response.json({ document: document?.content ?? null, nested, proposalCode, linkedProjectError });
        },
      },
    ],
    async dispose() {},
  };
  const nlpDefinition: ModuleDefinition = {
    manifest: nlpManifest,
    actions: [
      {
        id: 'analyze',
        effect: 'compute',
        inputSchema: schema,
        outputSchema: schema,
        async invoke(_input, context): Promise<ActionResult> {
          const nested = await context.invoke('core.hierarchy.create', {
            kind: 'volume',
            id: 'blocked',
            title: 'Blocked',
            idempotencyKey: 'blocked-action',
          });
          return { ok: true, snapshot: context.reader.snapshot, data: { nested } };
        },
      },
    ],
    ui: [],
    async dispose() {},
  };
  return new ModuleRuntime({
    manifests: [withHttpDescriptors(mcpManifest, mcpDefinition), nlpManifest],
    enabled: ['mcp', 'nlp'],
    cacheDirectory,
    loaders: { mcp: async () => mcpDefinition, nlp: async () => nlpDefinition },
  });
}

const testWorkerEntry = fileURLToPath(new URL('../../module-runtime/src/fixtures/worker.mjs', import.meta.url));

function jobHistoryRuntime(cacheDirectory: string): ModuleRuntime {
  const manifest: ModuleManifest = {
    id: 'speaker',
    version: '0.1.0',
    contractVersion: 1,
    dependencies: [],
    provides: [],
    requires: [],
    statePaths: [],
    locality: 'local',
  };
  const schema: ValueSchema = {
    parse(value) {
      return value;
    },
  };
  const definition: ModuleDefinition = {
    manifest,
    actions: [
      {
        id: 'test-worker',
        effect: 'compute',
        inputSchema: schema,
        outputSchema: schema,
        async invoke(input, context): Promise<ActionResult> {
          const value = input as { jobId: string; task?: string };
          const request: JobRequest = {
            id: value.jobId,
            module: 'speaker',
            task: value.task ?? 'echo',
            snapshot: context.reader.snapshot,
            model: 'test-model',
            modelVersion: '1',
            moduleVersion: manifest.version,
            deadline: Date.now() + 10_000,
            input: { privatePayload: 'worker-input-must-not-enter-owner-history' },
          };
          return { ok: true, snapshot: context.reader.snapshot, data: await context.runJob(request) };
        },
      },
    ],
    ui: [],
    async dispose() {},
  };
  return new ModuleRuntime({
    manifests: [manifest],
    enabled: ['speaker'],
    loaders: { speaker: async () => definition },
    workerEntries: { speaker: testWorkerEntry },
    cacheDirectory,
  });
}

function sourceDomainJobRuntime(cacheDirectory: string): {
  runtime: ModuleRuntime;
  asyncStarted: Promise<void>;
  releaseAsync(): void;
} {
  const schema: ValueSchema = {
    parse(value) {
      return value;
    },
  };
  const speakerManifest: ModuleManifest = {
    id: 'speaker',
    version: '0.1.0',
    contractVersion: 1,
    dependencies: [],
    provides: [],
    requires: [],
    statePaths: [],
    locality: 'local',
  };
  const mcpManifest: ModuleManifest = {
    id: 'mcp',
    version: '0.1.0',
    contractVersion: 1,
    dependencies: [],
    provides: [],
    requires: [],
    statePaths: [],
    locality: 'local',
  };
  let resolveAsyncStarted!: () => void;
  const asyncStarted = new Promise<void>(resolveStarted => {
    resolveAsyncStarted = resolveStarted;
  });
  let releaseAsync!: () => void;
  const asyncGate = new Promise<void>(resolveGate => {
    releaseAsync = resolveGate;
  });
  const speakerAction: ModuleAction = {
    id: 'speaker.evaluation.run',
    effect: 'compute',
    job: { type: 'speaker-eval' },
    inputSchema: schema,
    outputSchema: schema,
    async invoke(rawInput, context): Promise<ActionResult> {
      const input = rawInput as { fail?: boolean; wait?: boolean; progress?: number[]; oversizedResult?: boolean };
      if (Array.isArray(input.progress)) {
        if (!context.reportProgress) throw new Error('The host did not scope domain progress to this invocation');
        for (const progress of input.progress) await context.reportProgress(progress);
      }
      if (input.wait) {
        resolveAsyncStarted();
        await asyncGate;
      }
      if (input.fail) {
        return {
          ok: false,
          snapshot: context.reader.snapshot,
          error: { code: 'synthetic_evaluation_failed', message: 'Synthetic evaluation failure', retryable: true },
        };
      }
      return {
        ok: true,
        snapshot: context.reader.snapshot,
        data: input.oversizedResult
          ? { details: 'x'.repeat(8 * 1024 * 1024) }
          : { report: { examples: 3, accuracy: 0.75 }, version: 'synthetic-v1' },
      };
    },
  };
  const definition: ModuleDefinition = {
    manifest: speakerManifest,
    actions: [speakerAction],
    ui: [],
    async dispose() {},
  };
  const mcpDefinition: ModuleDefinition = {
    manifest: mcpManifest,
    actions: [],
    ui: [],
    http: [
      {
        id: 'invoke',
        path: 'invoke',
        methods: ['POST'],
        access: 'owner',
        effect: 'propose',
        async handle(request, context) {
          return Response.json(await context.invoke('speaker.evaluation.run', await request.json()));
        },
      },
    ],
    async dispose() {},
  };
  return {
    runtime: new ModuleRuntime({
      manifests: [speakerManifest, withHttpDescriptors(mcpManifest, mcpDefinition)],
      enabled: ['speaker', 'mcp'],
      cacheDirectory,
      loaders: { speaker: async () => definition, mcp: async () => mcpDefinition },
    }),
    asyncStarted,
    releaseAsync: () => releaseAsync(),
  };
}

async function startCustomApi(
  store: CoreStore,
  staticDir: string,
  options: Partial<
    Pick<
      ApiServerOptions,
      | 'trustProxy'
      | 'runtime'
      | 'runtimeOptions'
      | 'hostDatabase'
      | 'persistence'
      | 'oauthOwner'
      | 'oauthMcp'
      | 'betterAuth'
      | 'closeBetterAuthOnShutdown'
      | 'corsAllowedOrigins'
    >
  > = {},
) {
  const defaults = testClientSettings('project-1', signedRequests.introspectAccessToken);
  const explicitIdentity = options.betterAuth || options.oauthOwner || options.oauthMcp;
  const server = createServer({
    store,
    staticDir,
    persistence: admissionPersistence(store),
    hostDatabase: await testHostDatabase(),
    ...(explicitIdentity ? { betterAuth: defaults.betterAuth } : defaults),
    ...options,
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const close = () =>
    new Promise<void>((resolveClose, reject) => {
      server.close(error => (error ? reject(error) : resolveClose()));
    });
  return { server, base, close };
}

const TEST_ISSUER = 'https://auth.codexia.test/api/auth';
const TEST_AUDIENCE = 'https://auth.codexia.test/api';
const TEST_MCP_AUDIENCE = 'https://auth.codexia.test/mcp';
const TEST_OWNER_SUBJECT = 'owner';
const TEST_IOS_CLIENT = 'codexia-ios';
const TEST_MCP_CLIENT = 'codexia-mcp';

function createSignedRequestFixture() {
  const replies = new Map<string, Record<string, unknown>>();
  function requestHeaders(clientId: string, scope: string) {
    const token = `synthetic-request-${randomUUID()}`;
    replies.set(token, {
      active: true,
      iss: TEST_ISSUER,
      aud: clientId === TEST_MCP_CLIENT ? TEST_MCP_AUDIENCE : TEST_AUDIENCE,
      sub: TEST_OWNER_SUBJECT,
      client_id: clientId,
      azp: clientId,
      token_type: 'Bearer',
      exp: Math.floor(Date.now() / 1000) + 300,
      scope,
    });
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  }
  return {
    introspectAccessToken: async (token: string) => replies.get(token) ?? { active: false },
    ownerHeaders: () => requestHeaders(TEST_IOS_CLIENT, 'codexia:api'),
    mcpHeaders: (scope = 'mcp:read mcp:compute mcp:propose') => requestHeaders(TEST_MCP_CLIENT, scope),
  };
}

function testClientSettings(projectId: string, introspectAccessToken: (token: string) => Promise<unknown>) {
  const verifier = {
    issuer: TEST_ISSUER,
    audience: TEST_AUDIENCE,
    ownerSubject: TEST_OWNER_SUBJECT,
    introspectAccessToken,
  };
  return {
    // These API contracts exercise bearer verification and do not call the OAuth provider routes.
    betterAuth: {
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      mcpResource: TEST_MCP_AUDIENCE,
      hasSessionCookie: async () => false,
    } as unknown as NonNullable<ApiServerOptions['betterAuth']>,
    oauthOwner: { ...verifier, requiredScopes: ['codexia:api'], allowedClientIds: [TEST_IOS_CLIENT] },
    oauthMcp: {
      ...verifier,
      audience: TEST_MCP_AUDIENCE,
      ownerClientIds: [TEST_IOS_CLIENT],
      delegationsFor: async (clientId: string) => (clientId === TEST_MCP_CLIENT ? { [projectId]: delegationPreset('propose') } : undefined),
    },
  };
}

const signedRequests = createSignedRequestFixture();

it('starts standalone API only with Better Auth and exposes no static session mutation routes', async t => {
  const store = makeStore();
  const persistence = admissionPersistence(store);
  assert.throws(() => createServer({ store, persistence }));
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-canonical-auth-only-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const instance = await startCustomApi(store, staticDir);
  const owner = signedRequests.ownerHeaders();
  t.after(instance.close);
  const version = await fetch(`${instance.base}/api/browser/version`);
  assert.equal(version.status, 200);
  const identity = await version.json();
  assert.deepEqual(identity.auth, ['oauth-owner', 'oauth-mcp']);
  assert.equal('hosted' in identity, false);
  assert.equal((await fetch(`${instance.base}/api/platform/v1/metadata`, { headers: owner })).status, 404);
  const oldLogin = await fetch(`${instance.base}/api/login`, { method: 'POST', headers: owner, body: '{}' });
  assert.equal(oldLogin.status, 404);
  assert.equal(oldLogin.headers.get('set-cookie'), null);
  const session = await fetch(`${instance.base}/api/session`, { headers: owner });
  assert.deepEqual(await session.json(), { authenticated: true, authorScope: 'owner', userId: 'owner', principal: { role: 'owner' } });
  const retiredLogout = await fetch(`${instance.base}/api/logout`, { method: 'POST', headers: owner, body: '{}' });
  assert.equal(retiredLogout.status, 404);
  assert.equal(retiredLogout.headers.get('set-cookie'), null);
});

it('confirms only a cookie-backed owner session on the exact same origin', async t => {
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-owner-session-route-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const checks: string[] = [];
  const betterAuth = {
    issuer: TEST_ISSUER,
    audience: TEST_AUDIENCE,
    toHeaders: (input: Record<string, string | string[] | undefined>) => new Headers(input as HeadersInit),
    async checkOwnerSession(headers: Headers) {
      checks.push(headers.get('cookie') ?? '');
      if (headers.has('authorization') || !headers.has('cookie')) return { status: headers.has('authorization') ? 403 : 401 } as const;
      return { status: headers.get('cookie') === 'codexia_session=owner' ? 200 : 403 } as const;
    },
  } as unknown as NonNullable<ApiServerOptions['betterAuth']>;
  const api = await startCustomApi(makeStore(), staticDir, { betterAuth });
  t.after(api.close);
  const endpoint = `${api.base}/api/auth/codexia/owner-session`;
  const post = (headers: Record<string, string> = {}, body = '{}') =>
    fetch(endpoint, {
      method: 'POST',
      headers: { Origin: api.base, 'Content-Type': 'application/json', ...headers },
      body,
    });

  const owner = await post({ Cookie: 'codexia_session=owner' });
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await owner.json(), { authenticated: true });
  assert.equal(checks.at(-1), 'codexia_session=owner');

  assert.equal((await post()).status, 401, 'missing session is unauthenticated');
  assert.equal((await post({ Cookie: 'codexia_session=other' })).status, 403, 'a valid non-owner session is forbidden');
  const beforeBearer = checks.length;
  assert.equal((await post({ Authorization: 'Bearer ignored', Cookie: 'codexia_session=owner' })).status, 403);
  assert.equal(checks.length, beforeBearer, 'bearer/cookie ambiguity is rejected before Better Auth session lookup');
  assert.equal((await post({ Cookie: 'codexia_session=owner' }, JSON.stringify({ role: 'owner' }))).status, 400);

  const beforeMissingOrigin = checks.length;
  const missingOrigin = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'codexia_session=owner' },
    body: '{}',
  });
  assert.equal(missingOrigin.status, 403, 'Origin is required on the cookie-backed confirmation request');
  assert.equal(checks.length, beforeMissingOrigin, 'a missing Origin must not reach Better Auth session lookup');

  const beforeCrossOrigin = checks.length;
  const crossOrigin = await post({ Origin: 'https://attacker.example', Cookie: 'codexia_session=owner' });
  assert.equal(crossOrigin.status, 403);
  assert.equal(checks.length, beforeCrossOrigin, 'a mismatched Origin must not reach Better Auth session lookup');
});

it('admits cookie authors on API reads and writes while excluding invalid, cross-site, mixed, and MCP credentials', async t => {
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-cookie-author-admission-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const checks: Array<{ cookie: string; write: boolean }> = [];
  let unavailable = false;
  let sameOrigin = '';
  const betterAuth = {
    issuer: TEST_ISSUER,
    audience: TEST_AUDIENCE,
    toHeaders: (input: Record<string, string | string[] | undefined>) => new Headers(input as HeadersInit),
    hasSessionCookie: (cookie: string) =>
      cookie.split(';').some(part => part.trim() === 'codexia_session=owner' || part.trim() === 'codexia_session=invalid'),
    checkOwnerSession,
    async admitOwnerSession(headers: Headers, options: { write?: boolean } = {}) {
      const result = await checkOwnerSession(headers, options);
      return result.status === 200 ? { ...result, sessionId: 'owner-session', expiresAt: Date.now() + 3_600_000 } : result;
    },
  } as unknown as NonNullable<ApiServerOptions['betterAuth']>;
  async function checkOwnerSession(headers: Headers, options: { write?: boolean } = {}) {
    const cookie = headers.get('cookie') ?? '';
    checks.push({ cookie, write: options.write === true });
    if (unavailable) throw new Error('session store unavailable');
    const origin = headers.get('origin');
    if (
      (origin !== null && origin !== sameOrigin) ||
      (options.write && origin !== sameOrigin) ||
      headers.get('sec-fetch-site') === 'cross-site'
    ) {
      return { status: 403 } as const;
    }
    if (cookie.includes('codexia_session=owner')) return { status: 200, ownerId: 'owner' } as const;
    if (cookie.includes('codexia_session=invalid')) return { status: 403 } as const;
    return { status: 401 } as const;
  }
  const api = await startCustomApi(makeStore(), staticDir, {
    betterAuth,
    oauthMcp: testClientSettings('project-1', signedRequests.introspectAccessToken).oauthMcp,
  });
  t.after(api.close);
  sameOrigin = api.base;

  const session = await fetch(`${api.base}/api/session`, {
    headers: { Cookie: 'codexia_session=owner', 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { authenticated: true, authorScope: 'owner', userId: 'owner', principal: { role: 'owner' } });
  assert.equal(checks.at(-1)?.write, false, 'session probes verify without requesting a fresh write session');

  const write = await fetch(`${api.base}/api/projects`, {
    method: 'POST',
    headers: { Cookie: 'codexia_session=owner', Origin: api.base, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Cookie author project' }),
  });
  assert.equal(write.status, 201, await write.text());
  assert.equal(checks.at(-1)?.write, true, 'writer routes request write session admission');

  assert.equal((await fetch(`${api.base}/api/session`)).status, 401, 'missing cookie is unauthenticated');
  assert.equal(
    (await fetch(`${api.base}/api/session`, { headers: { Cookie: 'codexia_session=invalid' } })).status,
    403,
    'a present but invalid owner session is forbidden',
  );
  const beforeMixed = checks.length;
  const mixed = await fetch(`${api.base}/api/session`, {
    headers: { Cookie: 'codexia_session=owner', Authorization: 'Bearer opaque-token' },
  });
  assert.equal(mixed.status, 403, 'actual cookie and bearer credentials cannot be combined');
  assert.equal(checks.length, beforeMixed, 'ambiguous credentials are rejected before session lookup');

  const crossOrigin = await fetch(`${api.base}/api/session`, {
    headers: { Cookie: 'codexia_session=owner', Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossOrigin.status, 403, 'cross-origin cookies are denied');
  const crossSite = await fetch(`${api.base}/api/session`, {
    headers: { Cookie: 'codexia_session=owner', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403, 'Fetch-Site cross-site requests are denied without relying on Origin');

  unavailable = true;
  assert.equal(
    (await fetch(`${api.base}/api/session`, { headers: { Cookie: 'codexia_session=owner' } })).status,
    503,
    'session authority outages fail closed',
  );
  unavailable = false;
  const mcp = await fetchWithHost(
    `${api.base}/mcp`,
    {
      method: 'POST',
      headers: { Cookie: 'codexia_session=owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    },
    new URL(TEST_ISSUER).host,
  );
  assert.equal(mcp.status, 401, 'cookies cannot authenticate MCP requests');
});

it('registers every contracted backup console operation on the owner session boundary', async t => {
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-backup-console-route-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const betterAuth = {
    issuer: TEST_ISSUER,
    audience: TEST_AUDIENCE,
    toHeaders: (input: Record<string, string | string[] | undefined>) => new Headers(input as HeadersInit),
    async checkOwnerSession(headers: Headers) {
      return { status: headers.get('cookie') === 'codexia_session=owner' ? 200 : 401 } as const;
    },
  } as unknown as NonNullable<ApiServerOptions['betterAuth']>;
  const api = await startCustomApi(makeStore(), staticDir, { betterAuth });
  t.after(api.close);

  const operations = httpContract.routes.filter(route => route.operationId.startsWith('backup_console_'));
  assert.ok(operations.length > 0);
  for (const route of operations) {
    assert.equal(route.contractStatus, 'complete', route.operationId);
    const url = api.base + route.url.replace(/:\w+/gu, randomUUID());
    const mutation = route.method !== 'GET';
    const headers = { Origin: api.base, 'Content-Type': 'application/json', 'X-Codexia-Csrf': '1' };
    const request = { method: route.method, ...(mutation ? { body: '{}' } : {}) };

    const anonymous = await fetch(url, { ...request, headers });
    assert.equal(anonymous.status, 401, route.operationId);
    assert.equal((await anonymous.json()).code, 'BACKUP_OWNER_SESSION_REQUIRED', route.operationId);

    const owner = await fetch(url, { ...request, headers: { ...headers, Cookie: 'codexia_session=owner' } });
    assert.equal(owner.status, 503, route.operationId);
    assert.equal((await owner.json()).code, 'BACKUP_CONTROL_PLANE_UNAVAILABLE', route.operationId);
    assert.equal(owner.headers.get('cache-control'), 'no-store', route.operationId);
  }
});

async function startApi(staticDir: string, trustProxy = false) {
  return startCustomApi(makeStore(), staticDir, { trustProxy });
}

async function waitForJob(base: string, ownerAuthorization: string, id: string): Promise<{ status: string; result: unknown }> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(`${base}/api/jobs/${encodeURIComponent(id)}`, { headers: { Authorization: ownerAuthorization } });
    assert.equal(response.status, 200);
    const job = (await response.json()) as { status: string; result: unknown };
    if (job.status === 'done' || job.status === 'error') return job;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
  assert.fail(`Job ${id} did not reach a terminal state`);
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe('Codexia HTTP boundary', () => {
  it('[TEST-AUTH-002-001] runs admission before payload validation and rejects unregistered methods and origins', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-fastify-admission-'));
    tempDirs.push(staticDir);
    const store = makeStore();
    let creates = 0;
    const create = store.createProject.bind(store);
    store.createProject = input => {
      creates++;
      return create(input);
    };
    const api = await startCustomApi(store, staticDir, { corsAllowedOrigins: ['https://web.codexia.test'] });
    t.after(api.close);

    const projects = `${api.base}/api/projects`;
    const malformed = await fetch(projects, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.equal(malformed.status, 401);
    const headers = { ...signedRequests.ownerHeaders(), 'Content-Type': 'application/json' };
    const numericTitle = await fetch(projects, { method: 'POST', headers, body: '{"title":42}' });
    assert.equal(numericTitle.status, 400, 'Ajv must retain JSON scalar types');
    const wrongMedia = await fetch(projects, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'text/plain' },
      body: '{"title":"draft"}',
    });
    assert.equal(wrongMedia.status, 415);
    assert.equal(creates, 0);
    const preflight = { Origin: 'https://web.codexia.test', 'Access-Control-Request-Method': 'DELETE' };
    assert.equal((await fetch(projects, { method: 'OPTIONS', headers: preflight })).status, 403);
    assert.equal((await fetch(`${projects}/missing/operation`, { method: 'OPTIONS', headers: preflight })).status, 404);
    const encodedSeparator = await fetch(`${projects}/project%2Felsewhere`, { headers });
    assert.equal(encodedSeparator.status, 400);
    const hostStatus = await new Promise<number | undefined>((resolveStatus, rejectRequest) => {
      const probe = httpGet(`${api.base}/mcp`, { headers: { Host: 'unexpected.example' } }, response => {
        response.resume();
        resolveStatus(response.statusCode);
      });
      probe.once('error', rejectRequest);
    });
    assert.equal(hostStatus, 403);
    for (const route of ['/api/version', '/api/browser/version']) {
      const version = await fetch(api.base + route);
      assert.equal(version.status, 200);
      assert.equal((await version.json()).contractVersion, 1);
    }
  });

  it('routes Better Auth discovery and token requests through the Fastify entry point', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-better-auth-routes-'));
    tempDirs.push(staticDir);
    const delegated: Array<{ method: string; path: string; body: string }> = [];
    const metadata = Response.json({
      issuer: 'https://api.example.test/api/auth',
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post', 'private_key_jwt'],
    });
    const fake = {
      issuer: 'https://api.example.test/api/auth',
      audience: 'https://api.example.test/api',
      mcpResource: 'https://api.example.test/mcp',
      handler: async (request: Request) => {
        const body = request.method === 'GET' ? '' : await request.text();
        delegated.push({ method: request.method, path: new URL(request.url).pathname, body });
        return Response.json({ accepted: true });
      },
      authorizationServerMetadata: async () => metadata.clone(),
      toHeaders: fromNodeHeaders,
    } as unknown as NonNullable<ApiServerOptions['betterAuth']>;
    const api = await startCustomApi(makeStore(), staticDir, { betterAuth: fake });
    t.after(api.close);

    const oauthMetadata = await fetch(`${api.base}/.well-known/oauth-authorization-server/api/auth`);
    assert.equal(oauthMetadata.status, 200);
    const document = (await oauthMetadata.json()) as { token_endpoint_auth_methods_supported: string[] };
    assert.deepEqual(document.token_endpoint_auth_methods_supported, [
      'none',
      'client_secret_basic',
      'client_secret_post',
      'private_key_jwt',
    ]);
    assert.equal((await fetch(`${api.base}/.well-known/openid-configuration/api/auth`)).status, 404);
    assert.equal((await fetch(`${api.base}/api/auth/jwks`)).status, 404);
    const mcp = await fetchWithHost(`${api.base}/mcp`, { method: 'POST' }, new URL(fake.audience).host);
    assert.equal(mcp.status, 401);
    assert.match(
      mcp.headers.get('www-authenticate') ?? '',
      /resource_metadata="https:\/\/api\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/u,
    );
    const resource = await fetch(`${api.base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(resource.status, 200);
    assert.deepEqual(await resource.json(), {
      resource: fake.mcpResource,
      authorization_servers: [fake.issuer],
      scopes_supported: ['offline_access', 'mcp:read', 'mcp:compute', 'mcp:propose'],
      bearer_methods_supported: ['header'],
    });
    const token = await fetch(`${api.base}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=authorization_code&code=fixture-code',
    });
    assert.equal(token.status, 200);
    assert.deepEqual(delegated, [
      { method: 'POST', path: '/api/auth/oauth2/token', body: 'grant_type=authorization_code&code=fixture-code' },
    ]);
  });

  it('releases only API-owned Better Auth PostgreSQL pools on shutdown', async () => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-auth-pool-close-'));
    tempDirs.push(staticDir);
    for (const apiOwned of [true, false]) {
      let closedPools = 0;
      const fake = {
        pool: {
          end: async () => {
            closedPools += 1;
          },
        },
      } as unknown as NonNullable<ApiServerOptions['betterAuth']>;
      const api = await startCustomApi(makeStore(), staticDir, { betterAuth: fake, closeBetterAuthOnShutdown: apiOwned });
      assert.equal((await fetch(`${api.base}/api/health`)).status, 200);
      await api.close();
      assert.equal(closedPools, apiOwned ? 1 : 0, 'Only a pool owned by the API lifecycle is released');
    }
  });

  it('binds only the private publication socket and uses the configured HTTPS origin for OAuth admission', async t => {
    const directory = await mkdtemp(resolve(tmpdir(), 'codexia-origin-'));
    tempDirs.push(directory);
    const socketPath = resolve(directory, 'api.sock');
    const store = makeStore();
    const settings = {
      ...testClientSettings('project-1', signedRequests.introspectAccessToken),
      store,
      hostDatabase: await testHostDatabase(),
      persistence: admissionPersistence(store),
    };
    const saved = { ...process.env };
    const origin = new URL(TEST_ISSUER).origin;
    process.env.CODEXIA_PUBLIC_ORIGIN = origin;
    process.env.CODEXIA_API_SOCKET = socketPath;
    try {
      const server = await start(settings);
      t.after(() => new Promise<void>(done => server.close(() => done())));
      assert.equal(server.address(), socketPath);
      await assert.rejects(start(settings));
      const get = (host: string, headers: Record<string, string> = {}) =>
        new Promise<number>((resolveStatus, reject) => {
          httpGet({ socketPath, path: '/api/session', headers: { Host: host, ...headers } }, response => {
            response.resume();
            resolveStatus(response.statusCode ?? 0);
          }).on('error', reject);
        });
      assert.equal(await get('wrong.example', signedRequests.ownerHeaders()), 403);
      assert.equal(await get(new URL(origin).host, { Origin: origin, 'X-Forwarded-Proto': 'http' }), 401);
      assert.equal(await get(new URL(origin).host, signedRequests.ownerHeaders()), 200);
    } finally {
      for (const key of ['CODEXIA_PUBLIC_ORIGIN', 'CODEXIA_API_SOCKET']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it('releases an API-owned pool when the listener cannot bind', async t => {
    const listener = createHttpServer();
    await new Promise<void>((resolveListen, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(() => new Promise<void>(resolveClose => listener.close(() => resolveClose())));
    const address = listener.address();
    assert.ok(address && typeof address !== 'string');
    const store = makeStore();
    let closed = 0;
    const betterAuth = {
      pool: {
        end: async () => {
          closed += 1;
        },
      },
    } as unknown as NonNullable<ApiServerOptions['betterAuth']>;
    const { HOST, PORT } = process.env;
    process.env.HOST = '127.0.0.1';
    process.env.PORT = String(address.port);
    try {
      await assert.rejects(
        start({
          store,
          persistence: admissionPersistence(store),
          hostDatabase: await testHostDatabase(),
          betterAuth,
          closeBetterAuthOnShutdown: true,
        }),
        { code: 'EADDRINUSE' },
      );
      assert.equal(closed, 1);
    } finally {
      if (HOST === undefined) delete process.env.HOST;
      else process.env.HOST = HOST;
      if (PORT === undefined) delete process.env.PORT;
      else process.env.PORT = PORT;
    }
  });

  it('keeps health public, protects project data, and serves the app shell', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-'));
    tempDirs.push(staticDir);
    await writeFile(
      resolve(staticDir, 'index.html'),
      '<meta name="codexia-style-nonce" content="__CODEXIA_STYLE_NONCE__"><h1>Codexia</h1>',
    );
    await Promise.all(['main.js', 'api.js', 'drafts.js', 'styles.css'].map(name => writeFile(resolve(staticDir, name), name)));
    await writeFile(resolve(staticDir, 'server.test.js'), 'private test file');
    await mkdir(resolve(staticDir, 'assets'));
    await writeFile(resolve(staticDir, 'assets', 'main-a1b2.js'), 'compiled lazy chunk');
    await symlink(resolve(staticDir, 'server.test.js'), resolve(staticDir, 'assets', 'leak-a1b2.js'));
    await mkdir(resolve(staticDir, 'oauth', 'assets'), { recursive: true });
    await writeFile(
      resolve(staticDir, 'oauth', 'oauth-login.html'),
      '<meta name="codexia-style-nonce" content="__CODEXIA_STYLE_NONCE__"><h1>OAuth sign in</h1><link rel="stylesheet" href="/oauth/assets/styles-AbCd1234.css"><script type="module" src="/oauth/assets/login-AbCd1234.js"></script>',
    );
    await writeFile(
      resolve(staticDir, 'oauth', 'oauth-consent.html'),
      '<meta name="codexia-style-nonce" content="__CODEXIA_STYLE_NONCE__"><h1>OAuth consent</h1><link rel="stylesheet" href="/oauth/assets/styles-AbCd1234.css"><script type="module" src="/oauth/assets/consent-example-entry.js"></script>',
    );
    await writeFile(resolve(staticDir, 'oauth', 'assets', 'login-AbCd1234.js'), 'OAuth login bundle');
    await writeFile(resolve(staticDir, 'oauth', 'assets', 'consent-example-entry.js'), 'OAuth consent bundle');
    await writeFile(resolve(staticDir, 'oauth', 'assets', 'styles-AbCd1234.css'), 'OAuth-only styles');
    await writeFile(resolve(staticDir, 'oauth', 'assets', 'icon-GhIj9012.svg'), '<svg></svg>');
    await symlink(resolve(staticDir, 'server.test.js'), resolve(staticDir, 'oauth', 'assets', 'leak-KlMn3456.js'));
    for (const ui of ['desktop', 'mobile']) {
      await mkdir(resolve(staticDir, ui, 'assets'), { recursive: true });
      await writeFile(
        resolve(staticDir, ui, 'index.html'),
        `<meta name="codexia-style-nonce" content="__CODEXIA_STYLE_NONCE__"><h1>${ui}</h1>`,
      );
      await writeFile(resolve(staticDir, ui, 'main.js'), `${ui} bundle`);
      await writeFile(resolve(staticDir, ui, 'assets', 'chunk.js'), `${ui} chunk`);
    }
    await writeFile(resolve(staticDir, 'favicon.svg'), '<svg>brand</svg>');
    const apiServer = await startApi(staticDir);
    t.after(apiServer.close);

    const brandMark = await fetch(`${apiServer.base}/favicon.svg`);
    assert.equal(brandMark.status, 200);
    assert.equal(brandMark.headers.get('content-type'), 'image/svg+xml');
    assert.equal(await brandMark.text(), '<svg>brand</svg>');

    for (const ui of ['desktop']) {
      for (const route of [
        `/${ui}`,
        `/${ui}/`,
        `/${ui}/writing?project=fixture&scene=s1`,
        `/${ui}/projects/project.1/scenes/scene.1?volume=volume.1&chapter=chapter.1`,
      ]) {
        const page = await fetch(`${apiServer.base}${route}`);
        assert.equal(page.status, 200);
        assert.match(await page.text(), new RegExp(`<h1>${ui}</h1>`));
        assert.ok(page.headers.get('content-security-policy')?.includes("style-src-attr 'unsafe-inline'"));
        assert.ok(!page.headers.get('content-security-policy')?.includes("script-src 'unsafe-inline'"));
      }
      assert.equal(await (await fetch(`${apiServer.base}/${ui}/main.js`)).text(), `${ui} bundle`);
      assert.equal(await (await fetch(`${apiServer.base}/${ui}/assets/chunk.js`)).text(), `${ui} chunk`);
      assert.equal((await fetch(`${apiServer.base}/${ui}/assets/missing.js`)).status, 404);
      assert.equal((await fetch(`${apiServer.base}/${ui}/unknown-route`)).status, 404);
      assert.equal((await fetch(`${apiServer.base}/${ui}/server.test.js`)).status, 404);
    }

    // Even if stale files remain on disk, retired authoring routes must never serve them.
    for (const route of [
      '/mobile',
      '/mobile/',
      '/mobile/writing',
      '/mobile/projects/p/scenes/s',
      '/mobile/index.html',
      '/mobile/main.js',
      '/mobile/assets/chunk.js',
    ]) {
      assert.equal((await fetch(`${apiServer.base}${route}`, { redirect: 'manual' })).status, 404, route);
    }

    const health = await fetch(`${apiServer.base}/api/health`);
    assert.equal(health.status, 200);
    const healthBody: unknown = await health.json();
    assert.deepEqual(healthBody, { status: 'ok' });
    assert.equal(JSON.stringify(healthBody).includes(ACCESS_TOKEN), false);

    const projects = await fetch(`${apiServer.base}/api/projects`);
    assert.equal(projects.status, 401);
    assert.equal(((await projects.json()) as { code: string }).code, 'UNAUTHORIZED');

    const shell = await fetch(`${apiServer.base}/`);
    assert.equal(shell.status, 200);
    const html = await shell.text();
    assert.match(html, /Codexia/u);
    const nonce = /name="codexia-style-nonce" content="([^"]+)"/u.exec(html)?.[1];
    assert.ok(nonce && nonce !== '__CODEXIA_STYLE_NONCE__');
    assert.ok(shell.headers.get('content-security-policy')?.includes(`style-src 'self' 'nonce-${nonce}'`));
    assert.ok(shell.headers.get('content-security-policy')?.includes("style-src-attr 'unsafe-inline'"));
    assert.ok(!shell.headers.get('content-security-policy')?.includes("script-src 'unsafe-inline'"));
    for (const [path, heading, entry] of [
      ['/oauth/login?oauth_query=opaque', 'OAuth sign in', 'login-AbCd1234.js'],
      ['/oauth/consent?oauth_query=opaque', 'OAuth consent', 'consent-example-entry.js'],
    ] as const) {
      const oauthShell = await fetch(`${apiServer.base}${path}`);
      assert.equal(oauthShell.status, 200, `${path} must return its dedicated OAuth entry`);
      assert.match(oauthShell.headers.get('content-type') ?? '', /text\/html/u);
      const oauthHtml = await oauthShell.text();
      assert.ok(oauthHtml.includes(`<h1>${heading}</h1>`));
      assert.ok(oauthHtml.includes(`/oauth/assets/${entry}`));
      assert.ok(oauthHtml.includes('/oauth/assets/styles-AbCd1234.css'));
      assert.ok(!oauthHtml.includes('src="/assets/'));
      assert.ok(!oauthHtml.includes('href="/assets/'));
      const nonce = /name="codexia-style-nonce" content="([^"]+)"/u.exec(oauthHtml)?.[1];
      assert.ok(nonce && nonce !== '__CODEXIA_STYLE_NONCE__');
      assert.ok(oauthShell.headers.get('content-security-policy')?.includes(`style-src 'self' 'nonce-${nonce}'`));
    }
    assert.equal((await fetch(`${apiServer.base}/oauth/login/`)).status, 404);
    assert.equal((await fetch(`${apiServer.base}/oauth/consent/`)).status, 404);
    assert.equal((await fetch(`${apiServer.base}/oauth/oauth-login.html`)).status, 404);
    assert.equal((await fetch(`${apiServer.base}/oauth/unknown`)).status, 404);
    const oauthLoginAsset = await fetch(`${apiServer.base}/oauth/assets/login-AbCd1234.js`);
    assert.equal(await oauthLoginAsset.text(), 'OAuth login bundle');
    assert.equal(oauthLoginAsset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(
      (await fetch(`${apiServer.base}/oauth/assets/main-a1b2.js`)).status,
      404,
      'the dedicated prefix must not expose the generic application asset directory',
    );
    const oauthConsentAsset = await fetch(`${apiServer.base}/oauth/assets/consent-example-entry.js`);
    assert.equal(await oauthConsentAsset.text(), 'OAuth consent bundle');
    const oauthStyles = await fetch(`${apiServer.base}/oauth/assets/styles-AbCd1234.css`);
    assert.equal(await oauthStyles.text(), 'OAuth-only styles');
    const oauthIcon = await fetch(`${apiServer.base}/oauth/assets/icon-GhIj9012.svg`);
    assert.equal(await oauthIcon.text(), '<svg></svg>');
    assert.equal(oauthIcon.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const oauthMissingAsset = await fetch(`${apiServer.base}/oauth/assets/missing.js`);
    assert.equal(oauthMissingAsset.status, 404);
    assert.equal(((await oauthMissingAsset.json()) as { code: string }).code, 'NOT_FOUND');
    const oauthSymlinkAsset = await fetch(`${apiServer.base}/oauth/assets/leak-KlMn3456.js`);
    assert.equal(oauthSymlinkAsset.status, 404);
    assert.equal(((await oauthSymlinkAsset.json()) as { code: string }).code, 'NOT_FOUND');
    const oauthAssetsDirectory = resolve(staticDir, 'oauth', 'assets');
    const internalOAuthAssetsDirectory = resolve(staticDir, 'oauth', 'internal-assets');
    await rename(oauthAssetsDirectory, internalOAuthAssetsDirectory);
    await symlink(internalOAuthAssetsDirectory, oauthAssetsDirectory, 'dir');
    const oauthAssetsDirectoryAlias = await fetch(`${apiServer.base}/oauth/assets/login-AbCd1234.js`);
    assert.equal(oauthAssetsDirectoryAlias.status, 404);
    assert.equal(((await oauthAssetsDirectoryAlias.json()) as { code: string }).code, 'NOT_FOUND');
    await rm(oauthAssetsDirectory);
    await rename(internalOAuthAssetsDirectory, oauthAssetsDirectory);
    const oauthDirectory = resolve(staticDir, 'oauth');
    const internalOAuthDirectory = resolve(staticDir, 'oauth-internal');
    await rename(oauthDirectory, internalOAuthDirectory);
    await symlink(internalOAuthDirectory, oauthDirectory, 'dir');
    const oauthDirectoryAlias = await fetch(`${apiServer.base}/oauth/login`);
    assert.equal(oauthDirectoryAlias.status, 404);
    assert.equal(((await oauthDirectoryAlias.json()) as { code: string }).code, 'NOT_FOUND');
    const nextShell = await fetch(`${apiServer.base}/`);
    assert.notEqual(nextShell.headers.get('content-security-policy'), shell.headers.get('content-security-policy'));
    const publicProjectId = randomUUID();
    const publicReader = await fetch(`${apiServer.base}/r/publishing/${publicProjectId}/e2e-invalid-token`);
    assert.equal(publicReader.status, 200, 'a structurally valid public reader URL must load the SPA before token validation');
    assert.match(publicReader.headers.get('content-type') ?? '', /text\/html/u);
    assert.equal(publicReader.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(publicReader.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.match(await publicReader.text(), /Codexia/u);
    assert.equal((await fetch(`${apiServer.base}/r/unknown/${publicProjectId}/e2e-invalid-token`)).status, 404);
    assert.equal((await fetch(`${apiServer.base}/r/publishing/not-numeric/e2e-invalid-token`)).status, 404);
    assert.equal((await fetch(`${apiServer.base}/r/publishing/${publicProjectId}/e2e-invalid-token/extra`)).status, 404);
    assert.equal((await fetch(`${apiServer.base}/r/publishing/123/e2e-invalid-token`)).status, 404);
    const owner = signedRequests.ownerHeaders();
    assert.equal(
      (await fetch(`${apiServer.base}/api/no-such-route`, { headers: { Authorization: owner.Authorization } })).status,
      404,
      'the SPA fallback must not turn missing API routes into index.html',
    );
    for (const name of ['main.js', 'api.js', 'drafts.js', 'styles.css']) {
      assert.equal((await fetch(`${apiServer.base}/${name}`)).status, 200);
    }
    const chunk = await fetch(`${apiServer.base}/assets/main-a1b2.js`);
    assert.equal(chunk.status, 200);
    assert.match(chunk.headers.get('content-type') ?? '', /javascript/u);
    assert.equal(
      await (await fetch(`${apiServer.base}/assets/leak-a1b2.js`)).json().then((body: unknown) => (body as { code: string }).code),
      'NOT_FOUND',
    );
    assert.equal((await fetch(`${apiServer.base}/server.test.js`)).status, 404);
  });

  it('keeps fixed UI aliases fresh while caching only content-hashed JS and CSS', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-static-manifest-'));
    tempDirs.push(staticDir);
    await writeFile(resolve(staticDir, 'server.test.js'), 'private test file');
    const fixtures = new Map<string, { entry: string; stylesheet: string; scriptBody: string; styleBody: string }>();
    for (const ui of ['launcher', 'desktop', 'mobile'] as const) {
      const uiRoot = ui === 'launcher' ? staticDir : resolve(staticDir, ui);
      const prefix = ui === 'launcher' ? '' : `/${ui}`;
      const suffix = ui === 'launcher' ? 'a1B2c3D4' : ui === 'desktop' ? 'e5F6g7H8' : 'i9J0k1L2';
      const entry = `main-${suffix}.js`;
      const stylesheet = `styles-${suffix}.css`;
      const scriptBody = `${ui} hashed bundle`;
      const styleBody = `${ui} hashed styles`;
      await Promise.all([mkdir(resolve(uiRoot, '.vite'), { recursive: true }), mkdir(resolve(uiRoot, 'assets'), { recursive: true })]);
      await writeFile(
        resolve(uiRoot, 'index.html'),
        `<meta name="codexia-style-nonce" content="__CODEXIA_STYLE_NONCE__"><link rel="stylesheet" href="${prefix}/assets/${stylesheet}"><script type="module" src="${prefix}/assets/${entry}"></script>`,
      );
      await writeFile(resolve(uiRoot, 'main.js'), `${ui} legacy bundle`);
      await writeFile(resolve(uiRoot, 'styles.css'), `${ui} legacy styles`);
      await writeFile(resolve(uiRoot, 'assets', entry), scriptBody);
      await writeFile(resolve(uiRoot, 'assets', stylesheet), styleBody);
      await writeFile(resolve(uiRoot, 'assets', 'chunk.js'), `${ui} unhashed chunk`);
      await writeFile(
        resolve(uiRoot, '.vite', 'manifest.json'),
        JSON.stringify({
          'index.html': { file: `assets/${entry}`, src: 'index.html', isEntry: true },
          'style.css': { file: `assets/${stylesheet}`, src: 'style.css' },
        }),
      );
      fixtures.set(ui, { entry, stylesheet, scriptBody, styleBody });
    }
    await symlink(resolve(staticDir, 'server.test.js'), resolve(staticDir, 'assets', 'leak-LeakHa12.js'));

    const apiServer = await startApi(staticDir);
    t.after(apiServer.close);
    for (const [ui, fixture] of fixtures) {
      if (ui === 'mobile') {
        for (const route of [
          '/mobile/',
          '/mobile/main.js',
          '/mobile/styles.css',
          `/mobile/assets/${fixture.entry}`,
          `/mobile/assets/${fixture.stylesheet}`,
        ]) {
          assert.equal((await fetch(`${apiServer.base}${route}`, { redirect: 'manual' })).status, 404, route);
        }
        continue;
      }
      const prefix = ui === 'launcher' ? '' : `/${ui}`;
      const route = `${prefix}/`;
      const shell = await fetch(`${apiServer.base}${route}`);
      const shellHtml = await shell.text();
      const nonce = /name="codexia-style-nonce" content="([^"]+)"/u.exec(shellHtml)?.[1];
      assert.equal(shell.status, 200);
      assert.equal(shell.headers.get('cache-control'), 'no-store');
      assert.ok(nonce && nonce !== '__CODEXIA_STYLE_NONCE__');
      assert.ok(shell.headers.get('content-security-policy')?.includes(`style-src 'self' 'nonce-${nonce}'`));
      assert.ok(shell.headers.get('content-security-policy')?.includes("style-src-attr 'unsafe-inline'"));
      assert.ok(shellHtml.includes(`src="${prefix}/assets/${fixture.entry}"`));
      assert.ok(shellHtml.includes(`href="${prefix}/assets/${fixture.stylesheet}"`));
      const nextShell = await fetch(`${apiServer.base}${route}`);
      assert.notEqual(nextShell.headers.get('content-security-policy'), shell.headers.get('content-security-policy'));
      assert.equal(nextShell.headers.get('cache-control'), 'no-store');

      const jsAsset = await fetch(`${apiServer.base}${prefix}/assets/${fixture.entry}`);
      assert.equal(jsAsset.status, 200);
      assert.equal(await jsAsset.text(), fixture.scriptBody);
      assert.equal(jsAsset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      const cssAsset = await fetch(`${apiServer.base}${prefix}/assets/${fixture.stylesheet}`);
      assert.equal(cssAsset.status, 200);
      assert.equal(await cssAsset.text(), fixture.styleBody);
      assert.equal(cssAsset.headers.get('cache-control'), 'public, max-age=31536000, immutable');

      const jsAlias = await fetch(`${apiServer.base}${prefix}/main.js`);
      assert.equal(await jsAlias.text(), fixture.scriptBody, `${ui} fixed script URL resolves the active manifest`);
      assert.equal(jsAlias.headers.get('cache-control'), 'no-store');
      const cssAlias = await fetch(`${apiServer.base}${prefix}/styles.css`);
      assert.equal(await cssAlias.text(), fixture.styleBody, `${ui} fixed stylesheet URL resolves the active manifest`);
      assert.equal(cssAlias.headers.get('cache-control'), 'no-store');
      const unhashed = await fetch(`${apiServer.base}${prefix}/assets/chunk.js`);
      assert.equal(unhashed.headers.get('cache-control'), 'no-store');
      assert.equal((await fetch(`${apiServer.base}${prefix}/assets/stale-Ab1Cd2Ef.js`)).status, 404);
    }

    const symlinkResponse = await fetch(`${apiServer.base}/assets/leak-LeakHa12.js`);
    assert.equal(symlinkResponse.status, 404);
    assert.equal(((await symlinkResponse.json()) as { code: string }).code, 'NOT_FOUND');
    assert.equal(symlinkResponse.headers.get('cache-control'), 'no-store');

    const launcherAssets = resolve(staticDir, 'assets');
    const internalAssets = resolve(staticDir, 'internal-assets');
    await rename(launcherAssets, internalAssets);
    await symlink(internalAssets, launcherAssets, 'dir');
    for (const alias of ['/main.js', '/styles.css']) {
      const aliasResponse = await fetch(`${apiServer.base}${alias}`);
      assert.equal(aliasResponse.status, 404, `${alias} rejects a manifest target beneath a symlinked assets directory`);
      assert.equal(((await aliasResponse.json()) as { code: string }).code, 'NOT_FOUND');
    }
    await rm(launcherAssets);
    await rename(internalAssets, launcherAssets);

    await writeFile(
      resolve(staticDir, '.vite', 'manifest.json'),
      JSON.stringify({
        'index.html': { file: '../server.test.js', src: 'index.html', isEntry: true },
        'style.css': { file: '../server.test.js', src: 'style.css' },
      }),
    );
    const unsafeAlias = await fetch(`${apiServer.base}/main.js`);
    assert.equal(await unsafeAlias.text(), 'launcher legacy bundle', 'an unsafe manifest path cannot expose a private file');
    assert.equal(unsafeAlias.headers.get('cache-control'), 'no-store');

    await writeFile(
      resolve(staticDir, '.vite', 'manifest.json'),
      JSON.stringify({
        'index.html': { file: 'main.js', src: 'index.html', isEntry: true },
        'style.css': { file: 'styles.css', src: 'style.css' },
      }),
    );
    const rollbackAlias = await fetch(`${apiServer.base}/main.js`);
    assert.equal(await rollbackAlias.text(), 'launcher legacy bundle', 'a legacy manifest remains usable after rollback');
    assert.equal(rollbackAlias.headers.get('cache-control'), 'no-store');
  });

  it('stores only bounded worker lifecycle metadata and durable completion inbox state', async () => {
    const store = new JobHistoryStore(await testHostDatabase());
    const base = {
      module: 'assistant',
      task: 'draft.story',
      snapshot: SNAPSHOT,
      createdAt: '2026-10-17T02:00:00.000Z',
      startedAt: null,
      finishedAt: null,
    } satisfies Pick<WorkerJobLifecycle, 'module' | 'task' | 'snapshot' | 'createdAt' | 'startedAt' | 'finishedAt'>;
    const queued: WorkerJobLifecycle = { ...base, jobId: 'worker-job-1', state: 'queued', updatedAt: base.createdAt };
    assert.deepEqual(await store.record(queued), {
      type: 'job-status',
      jobId: 'worker-job-1',
      jobType: 'assistant.draft.story',
      status: 'queued',
      progress: null,
      at: base.createdAt,
    });
    const running: WorkerJobLifecycle = {
      ...queued,
      state: 'running',
      startedAt: '2026-10-17T02:00:01.000Z',
      updatedAt: '2026-10-17T02:00:01.000Z',
    };
    await store.record(running);
    const finished: WorkerJobLifecycle = {
      ...running,
      state: 'failed',
      updatedAt: '2026-10-17T02:00:02.000Z',
      finishedAt: '2026-10-17T02:00:02.000Z',
      errorCode: 'worker_failed',
    };
    const event = await store.record(finished);
    assert.deepEqual(event, {
      type: 'job-status',
      jobId: 'worker-job-1',
      jobType: 'assistant.draft.story',
      status: 'error',
      progress: null,
      error: 'worker_failed',
      at: '2026-10-17T02:00:02.000Z',
    });
    assert.deepEqual(await store.listJobs(), [
      {
        id: 'worker-job-1',
        type: 'assistant.draft.story',
        status: 'error',
        progress: null,
        result: null,
        error: 'worker_failed',
        createdAt: '2026-10-17T02:00:00.000Z',
        updatedAt: '2026-10-17T02:00:02.000Z',
        finishedAt: '2026-10-17T02:00:02.000Z',
      },
    ]);
    const inbox = await store.listInbox({ unreadOnly: true });
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.unreadCount, 1);
    assert.equal(inbox.items[0]?.body, 'The job failed (worker_failed).');
    assert.equal(inbox.items[0]?.projectKey.includes(SNAPSHOT.projectId), false);
    const stateText = await hostHistoryText();
    for (const secret of [
      'private-project-title',
      'private-owner-scope',
      ACCESS_TOKEN,
      'prompt-secret',
      'result-secret',
      'worker error text',
    ]) {
      assert.equal(stateText.includes(secret), false, `host history must not contain ${secret}`);
    }
    assert.equal(stateText.includes('"progress":null'), true);
    assert.equal(stateText.includes('"result":null'), true);
    assert.equal(stateText.includes('"type":"assistant.draft.story"'), true);
    await assert.rejects(
      store.record({ ...finished, errorCode: undefined, errorMessage: 'worker error text' } as unknown as WorkerJobLifecycle),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_event_invalid',
    );
    const reloaded = new JobHistoryStore(await testHostDatabase());
    assert.deepEqual(await reloaded.getJob('worker-job-1'), await store.getJob('worker-job-1'));
    assert.equal(await reloaded.markAllInboxRead(), 1);
    assert.deepEqual(await new JobHistoryStore(await testHostDatabase()).listInbox({ unreadOnly: true }), { items: [], unreadCount: 0 });
    await assert.rejects(
      reloaded.record({ ...queued, snapshot: { ...SNAPSHOT, projectId: 'another-project' } }),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_identity_conflict',
    );
  });

  it('retains exact declared domain action data and machine errors across host-history reopen', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-api-domain-job-history-'));
    tempDirs.push(root);
    const store = new JobHistoryStore(await testHostDatabase());
    const success: ActionResult = {
      ok: true,
      snapshot: SNAPSHOT,
      data: { report: { examples: 3, accuracy: 0.75 }, proposalId: 'speaker-proposal-1' },
    };
    const queued = await store.beginDomainJob({ id: 'domain-job-success', type: 'speaker-eval', projectId: SNAPSHOT.projectId });
    assert.equal(queued.status, 'queued');
    assert.equal(queued.progress, 0);
    const running = await store.markDomainJobRunning('domain-job-success');
    assert.equal(running.status, 'running');
    assert.deepEqual(await store.reportDomainJobProgress('domain-job-success', 0.4), {
      type: 'job-progress',
      jobId: 'domain-job-success',
      jobType: 'speaker-eval',
      status: 'running',
      progress: 0.4,
      at: present(await store.getJob('domain-job-success')).updatedAt,
    });
    const regressed = await store.reportDomainJobProgress('domain-job-success', 0.1);
    assert.equal(regressed?.type, 'job-progress', 'source progress may report a lower value in a later phase');
    assert.equal(regressed?.progress, 0.1);
    assert.equal(
      await store.reportDomainJobProgress('domain-job-success', 1.5).then(event => event?.progress),
      1,
      'finite source progress is bounded to the source 0–1 range',
    );
    assert.equal(await store.reportDomainJobProgress('domain-job-success', 1), null, 'identical progress may be coalesced');
    await assert.rejects(
      store.reportDomainJobProgress('domain-job-success', Number.NaN),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_progress_invalid',
    );
    assert.equal((await store.finishDomainJob('domain-job-success', success)).status, 'done');

    const failed: ActionResult = {
      ok: false,
      snapshot: SNAPSHOT,
      error: { code: 'aspect_scope_invalid', message: 'The selected chapter has no scenes', retryable: false },
    };
    await store.beginDomainJob({ id: 'domain-job-error', type: 'aspect-review', projectId: SNAPSHOT.projectId });
    await store.markDomainJobRunning('domain-job-error');
    assert.equal((await store.finishDomainJob('domain-job-error', failed)).status, 'error');

    const reopened = new JobHistoryStore(await testHostDatabase());
    assert.deepEqual(await reopened.getJob('domain-job-success'), {
      id: 'domain-job-success',
      type: 'speaker-eval',
      status: 'done',
      progress: 1,
      result: success.data,
      error: null,
      createdAt: present(await store.getJob('domain-job-success')).createdAt,
      updatedAt: present(await store.getJob('domain-job-success')).updatedAt,
      finishedAt: present(await store.getJob('domain-job-success')).finishedAt,
    });
    assert.deepEqual(await reopened.getJob('domain-job-error'), await store.getJob('domain-job-error'));
    const failedJob = await reopened.getJob('domain-job-error');
    assert.equal(failedJob?.errorCode, failed.error.code);
    assert.equal(failedJob?.retryable, false);
    await store.beginDomainJob({ id: 'domain-job-interrupted', type: 'speaker-retrain', projectId: SNAPSHOT.projectId });
    await store.markDomainJobRunning('domain-job-interrupted');
    await store.reportDomainJobProgress('domain-job-interrupted', 0.42);
    assert.equal((await reopened.listInbox()).unreadCount, 2);
    const afterRestart = new JobHistoryStore(await testHostDatabase());
    await afterRestart.recoverInterrupted();
    const interrupted = await afterRestart.getJob('domain-job-interrupted');
    assert.equal(interrupted?.status, 'error', 'an active target task becomes a non-replayed interruption after a store restart');
    assert.equal(interrupted?.errorCode, 'worker_interrupted');
    assert.equal(interrupted?.progress, 0.42, 'the latest fractional progress survives a host-history restart');
  });

  it('tracks exact source job results through direct actions and nested HTTP MCP invokes', async t => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-api-domain-job-runtime-'));
    tempDirs.push(root);
    const staticDir = resolve(root, 'static');
    await mkdir(staticDir);
    const domain = sourceDomainJobRuntime(resolve(root, 'module-cache'));
    const api = await startCustomApi(makeSnapshotStore().store, staticDir, {
      runtime: domain.runtime,
    });
    const owner = signedRequests.ownerHeaders();
    const ownerHeaders = { Authorization: owner.Authorization, Origin: api.base, 'Content-Type': 'application/json' };
    const expectedData = { report: { examples: 3, accuracy: 0.75 }, version: 'synthetic-v1' };
    let progressAbort: AbortController | undefined;
    let progressReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let progressEventsTask:
      | Promise<Array<{ type: string; jobId: string; jobType: string; status: string; progress: number; at: string }>>
      | undefined;
    t.after(async () => {
      domain.releaseAsync();
      progressAbort?.abort();
      await progressReader?.cancel().catch(() => undefined);
      await progressEventsTask?.catch(() => undefined);
      await api.close();
    });
    progressAbort = new AbortController();
    const progressResponse = await fetch(`${api.base}/api/jobs/events`, {
      headers: { Authorization: owner.Authorization },
      signal: progressAbort.signal,
    });
    assert.equal(progressResponse.status, 200);
    assert.ok(progressResponse.body);
    progressReader = progressResponse.body.getReader();
    progressEventsTask = (async () => {
      const decoder = new TextDecoder();
      const events: Array<{ type: string; jobId: string; jobType: string; status: string; progress: number; at: string }> = [];
      let buffer = '';
      while (events.length < 5) {
        const { value, done } = await present(progressReader).read();
        if (done) throw new Error('The owner job event stream closed before all progress events arrived');
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const data = frame
            .split('\n')
            .find(line => line.startsWith('data: '))
            ?.slice(6);
          if (!data) continue;
          const event = JSON.parse(data) as { type: string; jobId: string; jobType: string; status: string; progress: number; at: string };
          if (event.type === 'job-progress') events.push(event);
        }
      }
      return events;
    })();

    const directResponse = await fetch(`${api.base}/api/projects/project-1/actions/speaker.evaluation.run`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ input: { requestSecret: 'must-not-be-captured', progress: [0.7] } }),
    });
    assert.equal(directResponse.status, 200);
    const directJobId = directResponse.headers.get('x-codexia-job-id');
    assert.ok(directJobId);
    const directResult = (await directResponse.json()) as ActionResult;
    assert.deepEqual(directResult, { ok: true, snapshot: SNAPSHOT, data: expectedData });
    const directJobResponse = await fetch(`${api.base}/api/jobs/${directJobId}`, { headers: { Authorization: owner.Authorization } });
    assert.equal(directJobResponse.status, 200);
    const directJob = (await directJobResponse.json()) as { status: string; result: unknown };
    assert.equal(directJob.status, 'done');
    assert.deepEqual(directJob.result, expectedData);

    const nestedResponse = await fetch(`${api.base}/api/projects/project-1/modules/mcp/invoke`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ nested: true, progress: [0.4, 0.1] }),
    });
    assert.equal(nestedResponse.status, 200);
    const nestedJobId = nestedResponse.headers.get('x-codexia-job-id');
    assert.ok(nestedJobId);
    assert.notEqual(nestedJobId, directJobId);
    assert.deepEqual(await nestedResponse.json(), { ok: true, snapshot: SNAPSHOT, data: expectedData });
    const nestedJobResponse = await fetch(`${api.base}/api/jobs/${nestedJobId}`, { headers: { Authorization: owner.Authorization } });
    assert.deepEqual(((await nestedJobResponse.json()) as { result: unknown }).result, expectedData);

    const failedResponse = await fetch(`${api.base}/api/projects/project-1/actions/speaker.evaluation.run`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ input: { fail: true } }),
    });
    assert.equal(failedResponse.status, 200);
    const failedJobId = failedResponse.headers.get('x-codexia-job-id');
    assert.ok(failedJobId);
    const failedResult = (await failedResponse.json()) as Extract<ActionResult, { ok: false }>;
    const failedJobResponse = await fetch(`${api.base}/api/jobs/${failedJobId}`, { headers: { Authorization: owner.Authorization } });
    const failedJob = (await failedJobResponse.json()) as {
      status: string;
      result: unknown;
      error: string;
      errorCode?: string;
      retryable?: boolean;
    };
    assert.equal(failedJob.status, 'error');
    assert.equal(failedJob.result, null);
    assert.equal(failedJob.errorCode, failedResult.error.code);
    assert.equal(failedJob.retryable, true);

    const asyncResponsePromise = fetch(`${api.base}/api/projects/project-1/actions/speaker.evaluation.run`, {
      method: 'POST',
      headers: { ...ownerHeaders, Prefer: 'respond-async' },
      body: JSON.stringify({ input: { wait: true, progress: [0.05, 1.5] } }),
    });
    const asyncResponse = await asyncResponsePromise;
    assert.equal(asyncResponse.status, 202);
    assert.equal(asyncResponse.headers.get('preference-applied'), 'respond-async');
    const asyncJobId = asyncResponse.headers.get('x-codexia-job-id');
    assert.ok(asyncJobId);
    assert.equal(((await asyncResponse.json()) as { id: string }).id, asyncJobId);
    await domain.asyncStarted;
    const progressEvents = await progressEventsTask;
    assert.deepEqual(
      progressEvents.map(({ jobId, progress }) => [jobId, progress]),
      [
        [directJobId, 0.7],
        [nestedJobId, 0.4],
        [nestedJobId, 0.1],
        [asyncJobId, 0.05],
        [asyncJobId, 1],
      ],
      'SSE progress keeps source fractions, phase regressions, clamped values, and exact direct/nested job IDs',
    );
    assert.ok(
      progressEvents.every(
        ({ type, jobType, status, at }) =>
          type === 'job-progress' && jobType === 'speaker-eval' && status === 'running' && Date.parse(at) > 0,
      ),
    );
    progressAbort.abort();
    await progressReader.cancel().catch(() => undefined);
    const runningJobResponse = await fetch(`${api.base}/api/jobs/${asyncJobId}`, { headers: { Authorization: owner.Authorization } });
    assert.equal(runningJobResponse.status, 200);
    assert.equal(((await runningJobResponse.json()) as { status: string }).status, 'running');
    domain.releaseAsync();
    const completedAsync = await waitForJob(api.base, owner.Authorization, asyncJobId);
    assert.equal(completedAsync.status, 'done');
    assert.deepEqual(completedAsync.result, expectedData);

    const reopenedHistory = new JobHistoryStore(await testHostDatabase());
    const retained = await reopenedHistory.listJobs();
    assert.equal(retained.length, 4, 'direct, nested, failed, and async actions each register exactly one host job');
    assert.deepEqual(
      (await reopenedHistory.getJob(directJobId))?.result,
      expectedData,
      'the exact action result remains owner-readable after host-history reopen',
    );
    assert.deepEqual(
      (await reopenedHistory.getJob(nestedJobId))?.result,
      expectedData,
      'nested MCP results remain owner-readable after host-history reopen',
    );
    const inbox = await new JobHistoryStore(await testHostDatabase()).listInbox();
    assert.equal(inbox.items.length, 1, 'unread completion inbox items coalesce by job type and PostgreSQL project');
    assert.equal(inbox.items[0]?.jobId, asyncJobId);
    const historyBytes = await hostHistoryText();
    assert.equal(historyBytes.includes('must-not-be-captured'), false, 'action input is not retained as job history');
  });

  it('returns the retained domain job failure when the successful action result exceeds the retention limit', async t => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-api-domain-job-result-limit-'));
    tempDirs.push(root);
    const domain = sourceDomainJobRuntime(resolve(root, 'module-cache'));
    const api = await startCustomApi(makeSnapshotStore().store, root, {
      runtime: domain.runtime,
    });
    t.after(api.close);

    const owner = signedRequests.ownerHeaders();
    const response = await fetch(`${api.base}/api/projects/project-1/actions/speaker.evaluation.run`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, Origin: api.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { oversizedResult: true } }),
    });
    assert.equal(response.status, 200);
    const jobId = response.headers.get('x-codexia-job-id');
    assert.ok(jobId);
    const result = (await response.json()) as ActionResult;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'domain_job_result_not_retained');
    assert.equal(result.error.retryable, false);

    const jobResponse = await fetch(`${api.base}/api/jobs/${jobId}`, { headers: { Authorization: owner.Authorization } });
    assert.equal(jobResponse.status, 200);
    const retained = (await jobResponse.json()) as { status: string; result: unknown; errorCode?: string };
    assert.equal(retained.status, 'error');
    assert.equal(retained.result, null);
    assert.equal(retained.errorCode, result.error.code);
  });

  it("reads retained PostgreSQL jobs and persists the owner's inbox update without losing their history", async t => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-api-retained-jobs-'));
    tempDirs.push(root);
    const pool = await testHostDatabase();
    const now = '2026-10-16T00:01:00.000Z';
    const job = {
      id: 'retained-job',
      type: 'speaker-eval',
      status: 'done',
      progress: 1,
      result: { report: 'retained' },
      error: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: now,
    };
    const projectKey = 'a'.repeat(64);
    const item = {
      id: 'retained-inbox',
      kind: 'job-complete',
      jobId: job.id,
      jobType: job.type,
      title: 'Saved report',
      body: 'Evaluation complete',
      status: 'done',
      read: false,
      userId: 'owner',
      projectKey,
      createdAt: now,
    };
    await pool.query(
      `INSERT INTO codexia_job_history.job (id, kind, owner_key, project_key, type, status, progress, result, created_at, updated_at, finished_at, retained_bytes)
       VALUES ($1,'domain',$2,$3,$4,'done',1,$5::jsonb,$6,$6,$6,$7)`,
      [
        job.id,
        'b'.repeat(64),
        projectKey,
        job.type,
        JSON.stringify(job.result),
        now,
        Buffer.byteLength(JSON.stringify({ kind: 'domain', ownerKey: 'b'.repeat(64), projectKey, job }), 'utf8'),
      ],
    );
    await pool.query(
      `INSERT INTO codexia_job_history.inbox (id, position, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at)
       VALUES ($1,0,'job-complete',$2,$3,$4,$5,'done',false,'owner',$6,$7)`,
      [item.id, job.id, job.type, item.title, item.body, projectKey, now],
    );
    const api = await startCustomApi(makeStore(), resolve(root, 'app'));
    t.after(api.close);
    const headers = { Authorization: signedRequests.ownerHeaders().Authorization };
    const retained = await fetch(`${api.base}/api/jobs/${job.id}`, { headers });
    assert.equal(retained.status, 200);
    assert.deepEqual(await retained.json(), job);
    const write = { method: 'POST', headers: { ...headers, Origin: api.base } };
    const marked = await fetch(`${api.base}/api/inbox/${item.id}/read`, write);
    assert.equal(marked.status, 200);
    assert.deepEqual(await marked.json(), { item: { ...item, read: true } });
    const all = await fetch(`${api.base}/api/inbox/read-all`, write);
    assert.deepEqual(await all.json(), { marked: 0 });
    const stored = await pool.query('SELECT id, read FROM codexia_job_history.inbox');
    assert.deepEqual(stored.rows, [{ id: item.id, read: true }]);
    assert.equal((await pool.query('SELECT 1 FROM codexia_job_history.job WHERE id = $1', [job.id])).rowCount, 1);
  });

  it('publishes real supervised worker jobs through owner-only history routes and SSE', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-worker-history-app-'));
    const cacheDirectory = await mkdtemp(resolve(tmpdir(), 'codexia-api-worker-history-cache-'));
    tempDirs.push(staticDir, cacheDirectory);
    const runtime = jobHistoryRuntime(cacheDirectory);
    const apiServer = await startCustomApi(makeSnapshotStore().store, staticDir, { runtime });
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const streamAbort = new AbortController();
    const stream = await fetch(`${apiServer.base}/api/jobs/events`, {
      headers: { Authorization: owner.Authorization },
      signal: streamAbort.signal,
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/u);
    assert.ok(stream.body);
    const reader = stream.body.getReader();
    const eventRead = (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      const events: Array<{ type: string; jobId: string; status: string }> = [];
      const timeout = setTimeout(() => {
        void reader.cancel();
      }, 15_000);
      try {
        while (!events.some(event => event.jobId === 'real-worker-job' && (event.status === 'done' || event.status === 'error'))) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const data = frame
              .split('\n')
              .find(line => line.startsWith('data: '))
              ?.slice(6);
            if (data) events.push(JSON.parse(data) as { type: string; jobId: string; status: string });
          }
        }
      } finally {
        clearTimeout(timeout);
      }
      return events;
    })();
    const invocation = await fetch(`${apiServer.base}/api/projects/project-1/actions/speaker.test-worker`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { jobId: 'real-worker-job' } }),
    });
    assert.equal(invocation.status, 200);
    const response = (await invocation.json()) as ActionResult;
    assert.equal(response.ok, true);
    assert.equal(
      response.ok && (response.data as { ok?: boolean }).ok,
      true,
      `the actual supervised worker request must succeed: ${JSON.stringify(response)}`,
    );
    const events = await eventRead;
    streamAbort.abort();
    await reader.cancel().catch(() => undefined);
    assert.deepEqual(
      events.map(({ status }) => status),
      ['queued', 'running', 'done'],
    );
    const jobResponse = await fetch(`${apiServer.base}/api/jobs/real-worker-job`, { headers: { Authorization: owner.Authorization } });
    assert.equal(jobResponse.status, 200);
    const job = (await jobResponse.json()) as {
      id: string;
      type: string;
      status: string;
      progress: unknown;
      result: unknown;
      error: unknown;
      createdAt: string;
      updatedAt: string;
      finishedAt: string;
    };
    assert.deepEqual(
      { ...job, createdAt: '', updatedAt: '', finishedAt: '' },
      {
        id: 'real-worker-job',
        type: 'speaker.echo',
        status: 'done',
        progress: null,
        result: null,
        error: null,
        createdAt: '',
        updatedAt: '',
        finishedAt: '',
      },
    );
    for (const timestamp of [job.createdAt, job.updatedAt, job.finishedAt]) assert.ok(Date.parse(timestamp) > 0);
    const privateState = await hostHistoryText();
    assert.equal(privateState.includes('worker-input-must-not-enter-owner-history'), false);
    assert.equal(privateState.includes('worker-input'), false);
    assert.equal(
      (await fetch(`${apiServer.base}/api/jobs/real-worker-job`, { headers: { Authorization: signedRequests.mcpHeaders().Authorization } }))
        .status,
      403,
    );
    const inboxResponse = await fetch(`${apiServer.base}/api/inbox`, { headers: { Authorization: owner.Authorization } });
    assert.equal(((await inboxResponse.json()) as { unreadCount: number }).unreadCount, 1);
  });

  it('propagates a disconnected owner action to a real running worker and records cancellation', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-worker-cancel-app-'));
    const cacheDirectory = await mkdtemp(resolve(tmpdir(), 'codexia-api-worker-cancel-cache-'));
    tempDirs.push(staticDir, cacheDirectory);
    const apiServer = await startCustomApi(makeSnapshotStore().store, staticDir, {
      runtime: jobHistoryRuntime(cacheDirectory),
    });
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const streamAbort = new AbortController();
    const stream = await fetch(`${apiServer.base}/api/jobs/events`, {
      headers: { Authorization: owner.Authorization },
      signal: streamAbort.signal,
    });
    assert.equal(stream.status, 200);
    assert.ok(stream.body);
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    const events: Array<{ jobId: string; status: string; error?: string }> = [];
    let buffer = '';
    const nextEvent = async (): Promise<{ jobId: string; status: string; error?: string }> => {
      while (events.length === 0) {
        const { done, value } = await reader.read();
        if (done) throw new Error('The job event stream closed before publishing a worker event');
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const data = frame
            .split('\n')
            .find(line => line.startsWith('data: '))
            ?.slice(6);
          if (data) events.push(JSON.parse(data) as { jobId: string; status: string; error?: string });
        }
      }
      return present(events.shift());
    };
    const readNextEvent = async (): Promise<{ jobId: string; status: string; error?: string }> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          nextEvent(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Timed out waiting for a worker event')), 5_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const actionAbort = new AbortController();
    const request = fetch(`${apiServer.base}/api/projects/project-1/actions/speaker.test-worker`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { jobId: 'cancelled-worker-job', task: 'hold' } }),
      signal: actionAbort.signal,
    }).catch((error: unknown) => error);
    let event = await readNextEvent();
    while (!(event.jobId === 'cancelled-worker-job' && event.status === 'running')) event = await readNextEvent();
    actionAbort.abort();
    let terminal = await readNextEvent();
    while (!(terminal.jobId === 'cancelled-worker-job' && terminal.status === 'error')) terminal = await readNextEvent();
    assert.equal(terminal.error, 'job_cancelled');
    assert.ok((await request) instanceof Error, 'the client request should be cancelled while its worker is running');
    streamAbort.abort();
    await reader.cancel().catch(() => undefined);
    const statusResponse = await fetch(`${apiServer.base}/api/jobs/cancelled-worker-job`, {
      headers: { Authorization: owner.Authorization },
    });
    assert.equal(statusResponse.status, 200);
    const job = (await statusResponse.json()) as { status: string; error: string };
    assert.equal(job.status, 'error');
    assert.equal(job.error, 'job_cancelled');
  });

  it('keeps direct manuscript writes retired for the OAuth author', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-'));
    tempDirs.push(staticDir);
    let directSaveCalls = 0;
    const apiServer = await startCustomApi(
      makeStore(() => {
        directSaveCalls += 1;
      }),
      staticDir,
    );
    t.after(apiServer.close);
    const author = signedRequests.ownerHeaders();
    const projectCollection = await fetch(`${apiServer.base}/api/projects`, { headers: author });
    assert.equal(projectCollection.status, 200);
    assert.deepEqual(await projectCollection.json(), {
      projects: [TEST_PROJECT],
      nextCursor: null,
    });
    const scene = `${apiServer.base}/api/projects/project-1/scenes/scene-1`;
    const save = (revision: string, origin: string) =>
      fetch(scene, {
        method: 'PUT',
        headers: { ...author, Origin: origin },
        body: JSON.stringify({ text: 'new draft', revision }),
      });
    assert.equal((await save('revision-1', 'https://unlisted.example')).status, 403);
    assert.equal((await save('revision-1', apiServer.base)).status, 405);
    assert.equal(directSaveCalls, 0);
  });

  it('does not admit standalone Access assertions or legacy bearer credentials', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-retired-browser-identity-'));
    tempDirs.push(staticDir);
    const api = await startApi(staticDir, true);
    t.after(api.close);
    const retired: Record<string, string>[] = [
      { Cookie: '__Host-praetorium_access=retired-fixture-grant' },
      { 'CF-Access-Jwt-Assertion': 'retired-fixture-assertion', 'X-Forwarded-Proto': 'https' },
      { Cookie: 'scriptorium_session=retired-fixture-session' },
      { Authorization: `Bearer ${ACCESS_TOKEN}` },
    ];
    for (const headers of retired) {
      const response = await fetch(`${api.base}/api/session`, { headers });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('set-cookie'), null);
    }
    assert.equal((await fetch(`${api.base}/api/session`, { headers: signedRequests.ownerHeaders() })).status, 200);
  });

  it('[TEST-AUTH-001-001] authorizes standalone owner writes only with a verified API-audience OAuth access token', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-oauth-owner-'));
    tempDirs.push(staticDir);
    const issuer = 'https://identity.example.test/';
    const audience = 'https://api.codexia.example';
    const webOrigin = 'https://web.codexia.test';
    const now = Math.floor(Date.now() / 1000);
    const introspection = new Map<string, Record<string, unknown>>();
    const token = (overrides: Record<string, unknown> = {}, typ = 'at+jwt', kid = 'fixture-key') => {
      const opaque = `synthetic-owner-${randomUUID()}`;
      introspection.set(opaque, {
        active: true,
        iss: issuer,
        sub: 'owner-subject',
        aud: audience,
        client_id: 'codexia-ios',
        azp: 'codexia-ios',
        scope: 'codexia:api',
        token_type: typ === 'at+jwt' ? 'Bearer' : typ,
        exp: now + 300,
        ...overrides,
      });
      return kid === 'fixture-key' ? opaque : `unknown-${opaque}`;
    };
    const persistence = await nativePersistence(t);
    const store = new CoreStore({ persistence });
    const api = await startCustomApi(store, staticDir, {
      persistence,
      corsAllowedOrigins: [webOrigin],
      oauthOwner: {
        issuer,
        audience,
        ownerSubject: 'owner-subject',
        requiredScopes: ['codexia:api'],
        introspectAccessToken: async credential => introspection.get(credential) ?? { active: false },
      },
    });
    t.after(api.close);
    const headers = (credential: string) => ({ Authorization: `Bearer ${credential}` });
    const browserHeaders = (credential: string) => ({ ...headers(credential), Origin: webOrigin });
    const valid = token();
    const preflight = await fetch(`${api.base}/api/projects`, {
      method: 'OPTIONS',
      headers: {
        Origin: webOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), webOrigin);
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
    assert.deepEqual(preflight.headers.get('access-control-allow-headers'), 'Authorization, Content-Type');
    assert.equal(preflight.headers.has('access-control-allow-credentials'), false);
    const blockedOriginPreflight = await fetch(`${api.base}/api/projects`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://unlisted.example.test',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type',
      },
    });
    assert.equal(blockedOriginPreflight.status, 403);
    const blockedCookiePreflight = await fetch(`${api.base}/api/projects`, {
      method: 'OPTIONS',
      headers: {
        Origin: webOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, cookie',
      },
    });
    assert.equal(blockedCookiePreflight.status, 403);
    const session = await fetch(`${api.base}/api/session`, { headers: browserHeaders(valid) });
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), {
      authenticated: true,
      authorScope: 'owner',
      userId: 'owner-subject',
      principal: { role: 'owner' },
    });
    assert.equal(session.headers.get('access-control-allow-origin'), webOrigin);

    const write = await fetch(`${api.base}/api/projects`, {
      method: 'POST',
      headers: { ...browserHeaders(valid), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'OAuth owner project' }),
    });
    assert.equal(write.status, 201, await write.text());
    assert.equal(write.headers.get('access-control-allow-origin'), webOrigin);
    const list = await fetch(`${api.base}/api/projects`, { headers: browserHeaders(valid) });
    assert.equal(list.status, 200);
    const { projects } = (await list.json()) as { projects: Array<{ id: string; title: string; version: number }> };
    const project = projects.find(item => item.title === 'OAuth owner project');
    assert.ok(project);
    const projectId = project.id as import('@codexia/persistence-contracts').ProjectId;
    const projectVersion = project.version as number;
    const nodeId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeNodeId;
    const proposalInput = {
      projectVersion,
      idempotencyKey: `oauth-action-${randomUUID()}`,
      operations: [
        {
          type: 'knowledge.node.save',
          command: {
            projectId,
            id: nodeId,
            type: 'person',
            name: 'OAuth owner proposal',
            attributes: {},
            status: 'confirmed',
            expectedVersion: null,
          },
        },
      ],
    };
    const actionPath = `${api.base}/api/projects/${projectId}/actions/core.knowledge.propose`;
    const actionProposal = await fetch(actionPath, {
      method: 'POST',
      headers: { ...browserHeaders(valid), 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: proposalInput }),
    });
    const actionResult = (await actionProposal.json()) as ActionResult;
    assert.equal(actionProposal.status, 200, JSON.stringify(actionResult));
    assert.equal(actionResult.ok, true, JSON.stringify(actionResult));
    if (!actionResult.ok) throw new Error('OAuth action proposal was denied');
    const changeSet = (actionResult.data as { changeSet: import('@codexia/persistence-contracts').ChangeSet }).changeSet;
    assert.equal(changeSet.authorId, 'owner');
    assert.equal(await persistence.read(reader => reader.getKnowledgeNode(projectId, nodeId)), undefined);

    for (const invalid of [token({ sub: 'other-subject' }), token({ scope: 'profile' })]) {
      const denied = await fetch(actionPath, {
        method: 'POST',
        headers: { ...browserHeaders(invalid), 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: { ...proposalInput, idempotencyKey: `denied-${randomUUID()}` } }),
      });
      assert.equal(denied.status, 403);
    }

    const approvePath = `${api.base}/api/v1/persistence/projects/${projectId}/changesets/${changeSet.id}/approve`;
    const approval = await fetch(approvePath, {
      method: 'POST',
      headers: { ...browserHeaders(valid), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: changeSet.version }),
    });
    assert.equal(approval.status, 200, await approval.text());
    const apply = await fetch(`${api.base}/api/v1/persistence/projects/${projectId}/changesets/${changeSet.id}/apply`, {
      method: 'POST',
      headers: { ...browserHeaders(valid), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: changeSet.version + 1 }),
    });
    assert.equal(apply.status, 200, await apply.text());
    assert.ok(await persistence.read(reader => reader.getKnowledgeNode(projectId, nodeId)));

    const unknownRoute = await fetch(`${api.base}/api/non-allowlisted`, { headers: browserHeaders(valid) });
    assert.equal(unknownRoute.status, 404);
    const unlistedOrigin = await fetch(`${api.base}/api/session`, {
      headers: { ...headers(valid), Origin: 'https://unlisted.example.test' },
    });
    assert.equal(unlistedOrigin.status, 403);

    const wrongOwner = await fetch(`${api.base}/api/projects`, {
      method: 'POST',
      headers: { ...browserHeaders(token({ sub: 'other-subject' })), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Denied project' }),
    });
    assert.equal(wrongOwner.status, 403);
    const noScope = await fetch(`${api.base}/api/projects`, {
      method: 'POST',
      headers: { ...browserHeaders(token({ scope: 'profile' })), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Denied project' }),
    });
    assert.equal(noScope.status, 403);
    const invalidTokens = [
      'malformed-opaque-token',
      token({ iss: 'https://wrong.example.test/' }),
      token({ aud: 'https://other-api.example' }),
      token({ exp: now - 30 }),
      token({}, 'JWT'),
    ];
    for (const [index, invalid] of invalidTokens.entries()) {
      const denied = await fetch(`${api.base}/api/session`, { headers: browserHeaders(invalid) });
      assert.equal(denied.status, 401, `invalid OAuth token case ${index}`);
      assert.equal(denied.headers.get('www-authenticate'), 'Bearer realm="codexia", error="invalid_token"');
    }
    // RFC 9110 authentication schemes are case-insensitive.
    const lowercaseScheme = await fetch(`${api.base}/api/session`, {
      headers: { ...browserHeaders(valid), Authorization: `bearer ${valid}` },
    });
    assert.equal(lowercaseScheme.status, 200, 'the Bearer scheme name is case-insensitive');
    assert.equal(
      (await fetch(`${api.base}/api/session`, { headers: browserHeaders(token({}, 'at+jwt', 'unpublished-key')) })).status,
      401,
      'unknown signing keys fail closed',
    );
    const legacyBearerWrite = await fetch(`${api.base}/api/projects`, {
      method: 'POST',
      headers: { ...headers(ACCESS_TOKEN), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Legacy bearer cannot author' }),
    });
    assert.equal(legacyBearerWrite.status, 401);
    const bothCredentials = await fetch(`${api.base}/api/projects`, {
      headers: { ...browserHeaders(valid), Cookie: 'scriptorium_session=present' },
    });
    assert.equal(bothCredentials.status, 403, 'cross-origin cookies are denied by bearer-only CORS');
    const unavailableApi = await startCustomApi(store, staticDir, {
      oauthOwner: {
        issuer,
        audience,
        ownerSubject: 'owner-subject',
        requiredScopes: ['codexia:api'],
        introspectAccessToken: async () => {
          throw new Error('introspection unavailable');
        },
      },
    });
    t.after(unavailableApi.close);
    assert.equal(
      (await fetch(`${unavailableApi.base}/api/session`, { headers: headers(valid) })).status,
      503,
      'unavailable introspection fails closed without treating it as bad credentials',
    );
  });

  it('[TEST-MCPV-004-002] [TEST-AUTH-003-002] admits registered MCP OAuth clients by exact operation scope without owner rights', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-oauth-mcp-'));
    tempDirs.push(staticDir);
    const issuer = 'https://api.codexia.example/api/auth';
    const audience = 'https://api.codexia.example/api';
    const mcpResource = 'https://api.codexia.example/mcp';
    const now = Math.floor(Date.now() / 1000);
    const introspection = new Map<string, Record<string, unknown>>();
    const makeToken = (scope: string, overrides: Record<string, unknown> = {}, typ = 'at+jwt') => {
      const opaque = `synthetic-mcp-route-${randomUUID()}`;
      introspection.set(opaque, {
        active: true,
        iss: issuer,
        sub: 'owner-subject',
        aud: scope === 'codexia:api' ? audience : mcpResource,
        client_id: 'codexia-mcp-client',
        scope,
        token_type: typ === 'at+jwt' ? 'Bearer' : typ,
        exp: now + 300,
        ...overrides,
      });
      return opaque;
    };
    const firstAssignedId = '00000000-0000-4000-8000-000000000001';
    const missingAssignedId = '00000000-0000-4000-8000-000000000003';
    const unassignedId = '00000000-0000-4000-8000-000000000002';
    let onlineChecks = 0;
    const allAssigned = ['project-1', missingAssignedId, firstAssignedId];
    let currentAssignments = allAssigned;
    let revokeOnLinkedRead: 'before' | 'after' | undefined;
    let revokeOnList = false;
    let revokeOnQueue = false;
    let readsUntilWithdrawal: number | undefined;
    const oauthMcp = {
      issuer,
      audience: mcpResource,
      ownerSubject: 'owner-subject',
      ownerClientIds: ['codexia-ios'],
      delegationsFor: async clientId => {
        if (readsUntilWithdrawal !== undefined && --readsUntilWithdrawal === 0) {
          currentAssignments = ['project-1'];
          readsUntilWithdrawal = undefined;
        }
        const assigned = {
          'codexia-mcp-client': currentAssignments,
          'single-project-client': [firstAssignedId],
        }[clientId];
        return assigned && Object.fromEntries(assigned.map(id => [id, delegationPreset('propose')]));
      },
      introspectAccessToken: async token => {
        onlineChecks += 1;
        return introspection.get(token) ?? { active: false };
      },
    } satisfies Parameters<typeof createOAuthMcpAuthenticator>[0];
    const storeFixture = makeSnapshotStore();
    const assignedProject = { id: 'project-1', title: 'Assigned MCP project', version: 1 };
    const firstAssignedProject = { id: firstAssignedId, title: 'Previous MCP project', version: 1, updatedAt: '2026-10-17T00:00:00.000Z' };
    const unassignedProject = { id: unassignedId, title: 'Other disposable project', version: 1 };
    const persistence = admissionPersistence(storeFixture.store, [firstAssignedProject, unassignedProject, assignedProject]);
    storeFixture.store.reviewQueue = async () => {
      if (revokeOnQueue) currentAssignments = ['project-1'];
      return { items: [], unresolvedCount: 0 };
    };
    const fixtureReader = storeFixture.store.reader.bind(storeFixture.store);
    let linkedReaders = 0;
    storeFixture.store.reader = async (id, pinned) => {
      const reader = await fixtureReader(id, pinned);
      if (id === firstAssignedId) linkedReaders += 1;
      return { ...reader, snapshot: { ...reader.snapshot, projectId: id } };
    };
    // Simulate both assigned works falling outside the most recent global page.
    Object.assign(storeFixture.store, {
      listProjectsPage: async (limit = 100, after?: { updatedAt: string; id: string }, ids?: readonly string[]) => {
        if (!ids) {
          return {
            projects: Array.from({ length: 200 }, (_, index) => ({
              ...TEST_PROJECT,
              id: `00000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`,
            })),
            nextCursor: { updatedAt: TEST_PROJECT.updatedAt, id: '00000000-0000-4000-8000-000000000299' },
          };
        }
        // Like the persistence reader: restrict to the allowed ids first, then order and page by (updatedAt DESC, id ASC).
        const eligible = [firstAssignedProject, unassignedProject, assignedProject]
          .filter(item => ids.includes(item.id))
          .map(item => ({ ...TEST_PROJECT, ...item }))
          .filter(item => !after || item.updatedAt < after.updatedAt || (item.updatedAt === after.updatedAt && item.id > after.id))
          .sort((left, right) =>
            left.updatedAt === right.updatedAt ? (left.id < right.id ? -1 : 1) : left.updatedAt > right.updatedAt ? -1 : 1,
          );
        const projects = eligible.slice(0, limit);
        if (revokeOnList) currentAssignments = ['project-1'];
        const last = projects.at(-1);
        return { projects, nextCursor: eligible.length > limit && last ? { updatedAt: last.updatedAt, id: last.id } : null };
      },
    });
    const api = await startCustomApi(storeFixture.store, staticDir, {
      persistence,
      runtime: actionBoundaryRuntime(staticDir, stage => {
        if (stage === revokeOnLinkedRead) currentAssignments = ['project-1'];
      }),
      corsAllowedOrigins: ['https://mcp-client.example.test'],
      oauthOwner: {
        issuer,
        audience,
        ownerSubject: oauthMcp.ownerSubject,
        allowedClientIds: oauthMcp.ownerClientIds,
        requiredScopes: ['codexia:api'],
        introspectAccessToken: oauthMcp.introspectAccessToken,
      },
      oauthMcp,
    });
    t.after(api.close);
    const send = (path: string, tokenValue: string, init: RequestInit = {}) => {
      const headers = {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${tokenValue}`,
        ...init.headers,
      };
      return path.startsWith('/mcp') || path.endsWith('/modules/mcp/streamable')
        ? fetchWithHost(`${api.base}${path}`, { ...init, headers }, new URL(audience).host)
        : fetch(`${api.base}${path}`, { ...init, headers });
    };
    const protectedMetadata = await fetch(`${api.base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(protectedMetadata.status, 200);
    assert.equal(protectedMetadata.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await protectedMetadata.json(), {
      resource: mcpResource,
      authorization_servers: [issuer],
      scopes_supported: ['offline_access', 'mcp:read', 'mcp:compute', 'mcp:propose'],
      bearer_methods_supported: ['header'],
    });

    const readToken = makeToken('mcp:read');
    const computeToken = makeToken('mcp:compute');
    const proposeToken = makeToken('mcp:propose');
    const singleProjectToken = makeToken('mcp:read', { client_id: 'single-project-client', azp: 'single-project-client' });
    const ownerToken = makeToken('codexia:api', { client_id: 'codexia-ios', azp: 'codexia-ios' });

    const initialize = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    };
    const standaloneChallenge = await fetchWithHost(`${api.base}/mcp`, initialize, new URL(audience).host);
    assert.equal(standaloneChallenge.status, 401);
    assert.equal(
      standaloneChallenge.headers.get('www-authenticate'),
      'Bearer resource_metadata="https://api.codexia.example/.well-known/oauth-protected-resource/mcp", scope="offline_access mcp:read mcp:compute mcp:propose"',
    );
    const preflight = await fetchWithHost(
      `${api.base}/mcp`,
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://mcp-client.example.test',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization, mcp-protocol-version, mcp-method, mcp-name',
        },
      },
      new URL(audience).host,
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name');
    const corsChallenge = await fetchWithHost(
      `${api.base}/mcp`,
      {
        ...initialize,
        headers: { ...initialize.headers, Origin: 'https://mcp-client.example.test' },
      },
      new URL(audience).host,
    );
    assert.equal(corsChallenge.status, 401);
    assert.equal(corsChallenge.headers.get('access-control-expose-headers'), 'MCP-Protocol-Version, WWW-Authenticate');
    const spoofedHost = await fetchWithHost(`${api.base}/mcp`, initialize, 'attacker.example');
    assert.equal(spoofedHost.status, 403, 'DNS-rebinding requests with an unconfigured Host are denied');
    assert.equal(((await spoofedHost.json()) as { code: string }).code, 'MCP_HOST_DENIED');
    const mismatchedOrigin = await fetchWithHost(
      `${api.base}/mcp`,
      { ...initialize, headers: { ...initialize.headers, Origin: 'https://attacker.example' } },
      new URL(audience).host,
    );
    assert.equal(mismatchedOrigin.status, 403);
    assert.equal((await send('/mcp', ACCESS_TOKEN, initialize)).status, 401);
    const cookie = 'scriptorium_session=retired-fixture-value';
    assert.equal(
      (
        await fetchWithHost(
          `${api.base}/mcp`,
          { ...initialize, headers: { ...initialize.headers, Cookie: cookie } },
          new URL(audience).host,
        )
      ).status,
      401,
    );
    assert.equal((await send('/api/session', ownerToken)).status, 200);
    assert.equal((await send('/mcp', ownerToken, initialize)).status, 401);
    assert.equal((await send('/api/projects/project-1/modules/mcp/streamable', ownerToken)).status, 401);
    const selectProject = await send('/mcp', readToken);
    assert.equal(selectProject.status, 200, 'unselected transport discovery is admitted');
    await selectProject.body?.cancel();
    assert.equal((await send('/mcp?projectId=project-1&projectId=project-1', readToken)).status, 400);
    assert.equal((await send(`/mcp?projectId=${unassignedId}`, readToken)).status, 404);
    assert.equal((await send(`/mcp?projectId=${missingAssignedId}`, readToken)).status, 404);
    const selectedProject = async (path: string, token: string): Promise<string> => {
      const response = await send(path, token);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-test-mcp-project'), firstAssignedId);
      assert.equal(response.headers.get('x-test-mcp-identity'), null);
      await response.body?.cancel();
      return present(response.headers.get('x-test-mcp-project'));
    };
    const explicitProject = `/mcp?projectId=${firstAssignedId}`;
    const selectedMultiProject = await selectedProject(explicitProject, readToken);
    assert.equal(await selectedProject(explicitProject, makeToken('mcp:read')), selectedMultiProject);
    assert.equal(await selectedProject('/mcp', singleProjectToken), firstAssignedId);

    const projects = await send('/api/projects', readToken);
    assert.equal(projects.status, 200);
    const firstPage = (await projects.json()) as { projects: Array<{ id: string }>; nextCursor: unknown };
    assert.deepEqual(
      firstPage.projects.map(({ id }) => id),
      [firstAssignedId, 'project-1'],
      'MCP project enumeration returns only existing assigned resources in canonical order',
    );
    assert.equal(firstPage.nextCursor, null);

    const pagedProjects = await send('/api/projects?limit=1', readToken);
    assert.equal(pagedProjects.status, 200);
    const page = (await pagedProjects.json()) as { projects: Array<{ id: string }>; nextCursor: unknown };
    assert.deepEqual(
      page.projects.map(({ id }) => id),
      [firstAssignedId],
    );
    assert.ok(typeof page.nextCursor === 'string' && page.nextCursor, 'scoped projects use the same opaque cursor as owner projects');
    const tail = await send(`/api/projects?limit=1&cursor=${encodeURIComponent(page.nextCursor)}`, readToken);
    assert.equal(tail.status, 200);
    const lastPage = (await tail.json()) as { projects: Array<{ id: string }>; nextCursor: unknown };
    assert.deepEqual(
      lastPage.projects.map(({ id }) => id),
      ['project-1'],
    );
    assert.equal(lastPage.nextCursor, null, 'a later unassigned project must not produce another page');

    const nestedProjectList = await send('/api/projects/project-1/actions/core.projects.list', readToken, {
      method: 'POST',
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(nestedProjectList.status, 200);
    const nestedProjectListResult = (await nestedProjectList.json()) as ActionResult;
    assert.equal(nestedProjectListResult.ok, true);
    if (nestedProjectListResult.ok) {
      assert.deepEqual(
        (nestedProjectListResult.data as { projects: Array<{ id: string }> }).projects.map(({ id }) => id),
        [firstAssignedId, 'project-1'],
        'nested core project enumeration observes the same client assignment',
      );
    }
    revokeOnList = true;
    const revokedNestedList = await send('/api/projects/project-1/actions/core.projects.list', readToken, {
      method: 'POST',
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(revokedNestedList.status, 404, 'revocation while listing must not disclose an old assignment');
    currentAssignments = allAssigned;
    const revokedDirectList = await send('/api/projects', readToken);
    assert.equal(revokedDirectList.status, 403, 'direct enumeration must not disclose an old assignment');
    revokeOnList = false;
    currentAssignments = allAssigned;
    revokeOnQueue = true;
    const revokedQueue = await send('/api/review-queue', readToken);
    assert.equal(revokedQueue.status, 403, 'a count derived from a revoked assignment must not be returned');
    revokeOnQueue = false;
    for (const path of ['/api/projects', '/api/review-queue']) {
      currentAssignments = allAssigned;
      // Initial admission and the handler's explicit check pass; removal occurs at the final delivery check.
      readsUntilWithdrawal = 3;
      const withdrawn = await send(path, readToken);
      assert.equal(readsUntilWithdrawal, undefined);
      assert.equal(withdrawn.status, 403);
      assert.equal((await withdrawn.text()).includes(firstAssignedId), false);
    }
    currentAssignments = allAssigned;
    const readScene = storeFixture.store.readSceneSnapshot.bind(storeFixture.store);
    storeFixture.store.readSceneSnapshot = async (...args) => {
      const result = await readScene(...args);
      currentAssignments = [firstAssignedId];
      return result;
    };
    const revokedScene = await send('/api/projects/project-1/scenes/scene-one', readToken);
    assert.equal(revokedScene.status, 404);
    assert.equal((await revokedScene.text()).includes('A harbor at night.'), false);
    storeFixture.store.readSceneSnapshot = readScene;
    currentAssignments = allAssigned;
    for (const modern of [false, true]) {
      currentAssignments = allAssigned;
      revokeOnList = true;
      const response = await send('/mcp?projectId=project-1', readToken, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          ...(modern ? { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'list_projects' } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'list_projects',
            arguments: {},
            ...(modern
              ? {
                  _meta: {
                    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                    'io.modelcontextprotocol/clientInfo': { name: 'assignment-test', version: '1.0.0' },
                    'io.modelcontextprotocol/clientCapabilities': {},
                  },
                }
              : {}),
          },
        }),
      });
      assert.equal(response.status, 200);
      const body = await response.text();
      const frame = body.split('\n').find(line => line.startsWith('data: '));
      const payload = JSON.parse(frame ? frame.slice(6) : body) as { result?: { isError?: boolean } };
      assert.equal(payload.result?.isError, true, 'the completed SDK tool result must reject the revoked assignment');
      assert.equal(body.includes(firstAssignedId), false, 'SSE or JSON must not contain the revoked project');
    }
    revokeOnList = false;
    currentAssignments = allAssigned;
    const unassignedProjectRead = await send(`/api/projects/${unassignedId}/snapshot?projection=editor`, readToken);
    assert.equal(unassignedProjectRead.status, 404);
    assert.equal(((await unassignedProjectRead.json()) as { code: string }).code, 'PROJECT_NOT_FOUND');
    for (const path of [
      '/api/v1/persistence/projects',
      '/api/v1/persistence/projects?limit=1',
      '/api/v1/persistence/projects/project-1/archive',
      '/api/v1/persistence/projects/project-2/archive',
    ]) {
      const directPersistence = await send(path, readToken);
      assert.equal(directPersistence.status, 403, `MCP direct persistence route ${path} is closed`);
      assert.equal(((await directPersistence.json()) as { code: string }).code, 'OAUTH_MCP_PERSISTENCE_DENIED');
    }

    const metadataChallenge = await fetchWithHost(`${api.base}/api/projects/project-1/modules/mcp/streamable`, {}, new URL(audience).host);
    assert.equal(metadataChallenge.status, 401);
    assert.equal(
      metadataChallenge.headers.get('www-authenticate'),
      'Bearer resource_metadata="https://api.codexia.example/.well-known/oauth-protected-resource/mcp", scope="offline_access mcp:read mcp:compute mcp:propose"',
    );

    const limitedSession = await send('/api/session', readToken);
    assert.equal(limitedSession.status, 403, 'the owner session probe is unavailable to MCP credentials');
    assert.equal(((await limitedSession.json()) as { code: string }).code, 'AUTHOR_SESSION_REQUIRED');

    const actionList = await send('/api/projects/project-1/actions', readToken);
    assert.equal(actionList.status, 200);
    const actions = ((await actionList.json()) as { actions: Array<{ id: string; effect: string }> }).actions;
    assert.ok(actions.some(action => action.effect === 'read'));
    assert.equal(
      actions.some(action => action.id === 'mcp.propose' || action.id === 'nlp.analyze'),
      false,
      'read scope must not disclose compute or proposal action capabilities',
    );
    assert.equal(
      actions.some(action => action.id === 'core.hierarchy.reorder'),
      false,
    );
    const reorderWithoutProposalScope = await send('/api/projects/project-1/actions/core.hierarchy.reorder', readToken, {
      method: 'POST',
      body: JSON.stringify({ input: { kind: 'volume', orderedIds: ['one'], idempotencyKey: 'read-only' } }),
    });
    assert.equal(reorderWithoutProposalScope.status, 403);
    assert.equal(((await reorderWithoutProposalScope.json()) as { code: string }).code, 'OAUTH_MCP_SCOPE_REQUIRED');

    const computeTokenCannotRead = await send('/api/projects/project-1/snapshot?projection=editor', computeToken);
    assert.equal(computeTokenCannotRead.status, 403);
    assert.equal(((await computeTokenCannotRead.json()) as { code: string }).code, 'OAUTH_MCP_SCOPE_REQUIRED');
    assert.equal(
      computeTokenCannotRead.headers.get('www-authenticate'),
      'Bearer error="insufficient_scope", resource_metadata="https://api.codexia.example/.well-known/oauth-protected-resource/mcp", scope="mcp:read"',
    );

    const computeAction = await send('/api/projects/project-1/actions/nlp.analyze', computeToken, {
      method: 'POST',
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(computeAction.status, 200);
    const computeResult = (await computeAction.json()) as ActionResult;
    const unknownAction = await send('/api/projects/project-1/actions/nlp.does-not-exist', computeToken, {
      method: 'POST',
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(unknownAction.status, 404);
    assert.equal(((await unknownAction.json()) as { code: string }).code, 'ACTION_NOT_FOUND');
    const operation: ChangeOperation = {
      id: 'mcp-scope-proposal',
      generation: 0,
      projectId: 'project-1',
      baseProjectVersion: 11,
      effect: 'metadata',
      reads: [],
      writes: [],
      message: 'MCP proposed a bounded change',
    };
    assert.equal(computeResult.ok, true);
    if (computeResult.ok)
      assert.equal(
        (computeResult.data as { nested: ActionResult }).nested.ok,
        false,
        'compute scope cannot transitively invoke a proposal effect',
      );

    const computeModuleRoute = await send('/api/projects/project-1/modules/mcp/compute', computeToken, {
      method: 'POST',
      body: JSON.stringify({ operation, linkedProjectId: 'project-2' }),
    });
    assert.equal(computeModuleRoute.status, 200, 'the limited principal can reach an admitted MCP compute route');
    const computeModuleResult = (await computeModuleRoute.json()) as { proposalCode: string; linkedProjectError: string | null };
    assert.equal(
      computeModuleResult.proposalCode,
      'action_effect_denied',
      'compute scope cannot use a mixed module host to propose changes',
    );
    assert.equal(
      computeModuleResult.linkedProjectError,
      'PROJECT_NOT_FOUND',
      "nested linked readers remain bound to this MCP client's parent project assignment",
    );
    for (const stage of ['before', 'after'] as const) {
      currentAssignments = allAssigned;
      revokeOnLinkedRead = stage;
      const previousReads = linkedReaders;
      const revoked = await send('/api/projects/project-1/modules/mcp/compute', computeToken, {
        method: 'POST',
        body: JSON.stringify({ operation, linkedProjectId: firstAssignedId }),
      });
      if (stage === 'before') {
        assert.equal(revoked.status, 200);
        assert.equal(((await revoked.json()) as { linkedProjectError: string }).linkedProjectError, 'PROJECT_NOT_FOUND');
        assert.equal(linkedReaders, previousReads, 'revocation before linked access must prevent the read');
      } else {
        assert.equal(linkedReaders, previousReads + 1);
        assert.equal(revoked.status, 404, 'revocation after linked access must reject the result');
      }
    }
    revokeOnLinkedRead = undefined;
    const stillAssigned = await send('/api/projects/project-1/actions/core.projects.list', readToken, {
      method: 'POST',
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(stillAssigned.status, 200);
    const stillAssignedResult = (await stillAssigned.json()) as ActionResult;
    assert.equal(stillAssignedResult.ok, true);
    if (stillAssignedResult.ok)
      assert.deepEqual(
        (stillAssignedResult.data as { projects: Array<{ id: string }> }).projects.map(({ id }) => id),
        ['project-1'],
      );
    currentAssignments = allAssigned;
    const readCannotUseComputeModuleRoute = await send('/api/projects/project-1/modules/mcp/compute', readToken, {
      method: 'POST',
      body: JSON.stringify({ operation }),
    });
    assert.equal(readCannotUseComputeModuleRoute.status, 403);
    assert.equal(((await readCannotUseComputeModuleRoute.json()) as { code: string }).code, 'OAUTH_MCP_SCOPE_REQUIRED');

    const readCannotCompute = await send('/api/projects/project-1/actions/nlp.analyze', readToken, {
      method: 'POST',
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(readCannotCompute.status, 403);
    assert.equal(((await readCannotCompute.json()) as { code: string }).code, 'OAUTH_MCP_SCOPE_REQUIRED');

    const readCannotPropose = await send('/api/projects/project-1/proposals', readToken, {
      method: 'POST',
      body: JSON.stringify({ snapshot: SNAPSHOT, operations: [operation] }),
    });
    assert.equal(readCannotPropose.status, 403);
    assert.equal(((await readCannotPropose.json()) as { code: string }).code, 'OAUTH_MCP_SCOPE_REQUIRED');
    assert.ok(storeFixture.store.getProposal);
    const getProposal = storeFixture.store.getProposal.bind(storeFixture.store);
    const proposedBefore = storeFixture.proposed.length;
    storeFixture.store.getProposal = async (...args) => {
      const existing = await getProposal(...args);
      currentAssignments = [firstAssignedId];
      return existing;
    };
    const revokedProposal = await send('/api/projects/project-1/proposals', proposeToken, {
      method: 'POST',
      body: JSON.stringify({ id: 'revoked-proposal', snapshot: SNAPSHOT, operations: [operation] }),
    });
    assert.equal(revokedProposal.status, 404);
    assert.equal(storeFixture.proposed.length, proposedBefore);
    storeFixture.store.getProposal = getProposal;
    currentAssignments = allAssigned;
    const proposal = await send('/api/projects/project-1/proposals', proposeToken, {
      method: 'POST',
      body: JSON.stringify({ snapshot: SNAPSHOT, operations: [operation] }),
    });
    assert.equal(proposal.status, 201);
    assert.equal(((await proposal.json()) as ChangeProposal).source, 'mcp');
    assert.equal(storeFixture.proposed.at(-1)?.source, 'mcp');

    const mcpCannotApprove = await send('/api/projects/project-1/approvals', proposeToken, {
      method: 'POST',
      body: JSON.stringify({ proposalId: 'mcp-scope-proposal', operationIds: [operation.id] }),
    });
    assert.equal(mcpCannotApprove.status, 403);
    const mcpCannotApply = await send('/api/projects/project-1/apply', proposeToken, {
      method: 'POST',
      body: JSON.stringify(operation),
    });
    assert.equal(mcpCannotApply.status, 403);

    const foreignProject = await send('/api/projects/not-a-project', readToken);
    assert.equal(foreignProject.status, 404, 'MCP audience does not bypass existing project identity checks');
    const ownerClient = await send('/api/projects', makeToken('mcp:read', { client_id: 'codexia-ios', azp: 'codexia-ios' }));
    assert.equal(ownerClient.status, 403, 'the owner client cannot be reclassified as MCP by scope alone');
    const audienceMismatch = await send('/api/projects', makeToken('mcp:read', { aud: 'https://other.example/api' }));
    assert.equal(audienceMismatch.status, 401);
    const typeConfusion = await send('/api/projects', makeToken('mcp:read', {}, 'JWT'));
    assert.equal(typeConfusion.status, 401);
    assert.ok(onlineChecks >= 6, 'every admitted or scope-bearing MCP API request checks online token activity');
  });

  it('rejects invalid browser CORS origins before opening a listener', () => {
    const store = makeStore();
    const persistence = admissionPersistence(store);
    for (const origins of [
      ['http://web.example.test'],
      ['https://*.example.test'],
      ['https://web.example.test/path'],
      ['https://web.example.test', 'https://web.example.test'],
    ]) {
      assert.throws(
        () =>
          createServer({
            store,
            persistence,
            corsAllowedOrigins: origins,
            ...testClientSettings('project-1', signedRequests.introspectAccessToken),
          }),
        origins.join(', '),
      );
    }
  });

  it('reports unavailable persistence for health checks and admitted operations', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-postgres-ready-'));
    tempDirs.push(staticDir);
    const persistence = createPostgresPersistence({ host: staticDir });
    t.after(() => persistence.close());
    const apiServer = await startCustomApi(new CoreStore({ persistence }), staticDir, { persistence });
    t.after(apiServer.close);

    const readiness = await fetch(`${apiServer.base}/health/ready`);
    assert.equal(readiness.status, 503);
    assert.equal(((await readiness.json()) as { ok: boolean }).ok, false);

    const status = await fetch(`${apiServer.base}/api/v1/persistence/status`, {
      headers: { Authorization: signedRequests.ownerHeaders().Authorization },
    });
    assert.equal(status.status, 503);
    assert.equal(((await status.json()) as { code: string }).code, 'PERSISTENCE_UNAVAILABLE');

    const headers = signedRequests.ownerHeaders();
    const path = `${apiServer.base}/api/v1/persistence/projects`;
    const read = await fetch(path, { headers });
    assert.equal(read.status, 503);
    assert.equal(((await read.json()) as { code: string }).code, 'PERSISTENCE_UNAVAILABLE');
    const write = await fetch(path, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Unavailable storage fixture' }),
    });
    assert.equal(write.status, 503);
    assert.equal(((await write.json()) as { code: string }).code, 'PERSISTENCE_UNAVAILABLE');

    const projectPath = `${path}/00000000-0000-4000-8000-000000000000`;
    const projectRead = await fetch(projectPath, { headers });
    assert.equal(projectRead.status, 503);
    const documentWrite = await fetch(`${projectPath}/documents`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'unavailable-document' },
      body: JSON.stringify({ kind: 'scene', title: 'Unavailable storage fixture', markdown: '' }),
    });
    assert.equal(documentWrite.status, 503);

    // Every persistence operation reaches PostgreSQL, so the generated contract must declare the response observed above.
    const undeclared = httpContract.routes.filter(
      route => route.operationId.startsWith('persistence_') && !(route.schema.response as Record<string, unknown>)['503'],
    );
    assert.deepEqual(
      undeclared.map(route => route.operationId),
      [],
    );

    const coreRead = await fetch(`${apiServer.base}/api/projects`, { headers });
    assert.equal(coreRead.status, 503);
    assert.equal(((await coreRead.json()) as { code: string }).code, 'PERSISTENCE_UNAVAILABLE');
  });

  it('exposes the source Core read surface through pinned routes and composed host actions', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-core-'));
    tempDirs.push(staticDir);
    const fixture = makeSnapshotStore();
    const apiServer = await startCustomApi(fixture.store, staticDir);
    t.after(apiServer.close);
    const auth = { Authorization: signedRequests.ownerHeaders().Authorization };

    const projects = await fetch(`${apiServer.base}/api/projects`, { headers: auth });
    assert.deepEqual(await projects.json(), { projects: [TEST_PROJECT], nextCursor: null });
    const detail = await fetch(`${apiServer.base}/api/projects/project-1`, { headers: auth });
    const detailBody = (await detail.json()) as {
      project: { id: string; title: string; version: number };
      observation: { snapshot: SnapshotId; state: string };
    };
    assert.equal(detail.status, 200);
    assert.deepEqual(detailBody.project, {
      id: 'project-1',
      title: 'A Work',
      version: 1,
      settings: {},
      createdAt: '2026-10-17T00:00:00.000Z',
      updatedAt: '2026-10-17T00:00:00.000Z',
    });
    assert.equal(detailBody.observation.snapshot.projectVersion, SNAPSHOT.projectVersion);
    assert.equal(detailBody.observation.state, 'fresh', 'project opening observes the assigned PostgreSQL project');
    const missingProject = await fetch(`${apiServer.base}/api/projects/missing`, { headers: auth });
    assert.equal(missingProject.status, 404);
    assert.equal(((await missingProject.json()) as { code: string }).code, 'PROJECT_NOT_FOUND');
    assert.equal((await fetch(`${apiServer.base}/api/projects/project-1/manuscripts`, { headers: auth })).status, 404);
    const defaultTree = await fetch(`${apiServer.base}/api/projects/project-1/tree`, { headers: auth });
    assert.equal(((await defaultTree.json()) as { snapshot: SnapshotId }).snapshot.projectVersion, SNAPSHOT.projectVersion);
    assert.deepEqual(fixture.snapshotReads.at(-1), { kind: 'tree', pinned: undefined });
    const defaultScene = await fetch(`${apiServer.base}/api/projects/project-1/scenes/scene-one`, { headers: auth });
    assert.equal(((await defaultScene.json()) as { snapshot: SnapshotId }).snapshot.projectVersion, SNAPSHOT.projectVersion);
    assert.deepEqual(fixture.snapshotReads.at(-1), { kind: 'scene', pinned: undefined });
    const pinnedTree = await fetch(`${apiServer.base}/api/projects/project-1/tree?projectVersion=${SNAPSHOT.projectVersion}`, {
      headers: auth,
    });
    assert.equal(((await pinnedTree.json()) as { snapshot: SnapshotId }).snapshot.projectVersion, SNAPSHOT.projectVersion);
    assert.deepEqual(fixture.snapshotReads.at(-1), { kind: 'tree', pinned: SNAPSHOT });
    const legacyGitView = await fetch(`${apiServer.base}/api/projects/project-1/tree?view=checkpoint&snapshot=${'c'.repeat(40)}`, {
      headers: auth,
    });
    assert.equal(
      legacyGitView.status,
      400,
      'Git view and commit selectors are rejected instead of falling back to the current PostgreSQL snapshot',
    );
    assert.equal(((await legacyGitView.json()) as { code: string }).code, 'INVALID_SNAPSHOT');
    const retiredSceneViews = await fetch(`${apiServer.base}/api/projects/project-1/scenes/scene-one/views?projectVersion=1`, {
      headers: auth,
    });
    assert.equal(retiredSceneViews.status, 404, 'the two-view Git reader route has been retired');
    const modules = await fetch(`${apiServer.base}/api/projects/project-1/modules`, { headers: auth });
    assert.equal(modules.status, 200);
    assert.ok(
      ((await modules.json()) as Array<{ id: string; availability: string }>).some(
        ({ id, availability }) => id === 'mcp' && availability === 'not-included',
      ),
    );
    const contributions = await fetch(`${apiServer.base}/api/projects/project-1/contributions`, { headers: auth });
    assert.deepEqual(await contributions.json(), []);

    const descriptorsResponse = await fetch(`${apiServer.base}/api/projects/project-1/actions`, { headers: auth });
    const descriptors = (await descriptorsResponse.json()) as
      | Array<{ id: string; module: string; effect: string }>
      | { actions: Array<{ id: string; module: string; effect: string }> };
    const actions = Array.isArray(descriptors) ? descriptors : descriptors.actions;
    assert.ok(actions.some(action => action.id === 'core.status' && action.module === 'core' && action.effect === 'read'));
    assert.ok(actions.some(action => action.id === 'core.search'));
    assert.ok(actions.some(action => action.id === 'core.writing-stats'));
    assert.ok(actions.some(action => action.id === 'core.manuscript-snapshots'));
    for (const id of [
      'core.knowledge.nodes.list',
      'core.knowledge.node.get',
      'core.knowledge.aliases.list',
      'core.knowledge.relations.list',
      'core.evidence.anchor.get',
      'core.evidence.document.list',
      'core.evidence.node.list',
      'core.evidence.assertion.get',
      'core.evidence.assertion.list',
      'core.knowledge.propose',
      'core.changesets.list',
      'core.changeset.get',
    ])
      assert.ok(
        actions.some(action => action.id === id && action.module === 'core'),
        `${id} is registered by the host Core catalog`,
      );
    assert.equal(
      actions.some(action => action.module === 'mcp'),
      false,
    );

    const actionResponse = await fetch(`${apiServer.base}/api/projects/project-1/actions/core.search`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { query: 'harbor', limit: 5 } }),
    });
    assert.deepEqual(await actionResponse.json(), {
      ok: true,
      snapshot: SNAPSHOT,
      data: {
        query: 'harbor',
        results: [
          {
            id: 'scene-one',
            type: 'scene',
            name: 'Opening',
            snippet: 'A harbor at night.',
            filePath: 'manuscript/ms-one/scene-one.md',
            score: 1,
            field: 'body',
            offset: 2,
            length: 6,
          },
        ],
      },
    });
    assert.ok(fixture.pinnedReads.includes(SNAPSHOT.projectVersion));
    const mismatchedNativeRead = await fetch(`${apiServer.base}/api/projects/project-1/actions/core.knowledge.nodes.list`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { projectVersion: 2 } }),
    });
    assert.equal(((await mismatchedNativeRead.json()) as { error: { code: string } }).error.code, 'snapshot_unavailable');
    const forgedNativeActor = await fetch(`${apiServer.base}/api/projects/project-1/actions/core.knowledge.propose`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { projectVersion: 1, idempotencyKey: 'k', operations: [], actorId: 'forged' } }),
    });
    assert.equal(((await forgedNativeActor.json()) as { error: { code: string } }).error.code, 'invalid_action_input');
    const invalidAction = await fetch(`${apiServer.base}/api/projects/project-1/actions/core.search`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { query: '' } }),
    });
    assert.equal(((await invalidAction.json()) as { error: { code: string } }).error.code, 'invalid_action_input');

    const overlay = SNAPSHOT;
    const resolveResponse = await fetch(`${apiServer.base}/api/projects/project-1/actions/core.document.resolve`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { path: 'manuscript/ms-one/scene-one.md' }, snapshot: overlay }),
    });
    assert.deepEqual(await resolveResponse.json(), {
      ok: true,
      snapshot: overlay,
      data: { documentId: '74182b28-459c-4bf1-b9bd-0ec48917ad4e' },
    });
    const unsafeResolve = await fetch(`${apiServer.base}/api/projects/project-1/actions/core.document.resolve`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { path: '../secret' }, snapshot: overlay }),
    });
    assert.equal(((await unsafeResolve.json()) as { error: { code: string } }).error.code, 'invalid_action_input');
    const invalidSnapshot = await fetch(`${apiServer.base}/api/projects/project-1/actions/core.document.resolve`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { path: 'manuscript/x.md' }, snapshot: { projectId: 'project-1', projectVersion: 'invalid' } }),
    });
    assert.equal(invalidSnapshot.status, 400);
    const pinned = SNAPSHOT.projectVersion;
    const snapshots = await fetch(
      `${apiServer.base}/api/projects/project-1/manuscripts/ms-one/snapshots?sceneId=scene-one&projectVersion=${pinned}`,
      { headers: auth },
    );
    const listed = (await snapshots.json()) as { snapshot: SnapshotId; snapshots: Array<{ id: string }> };
    assert.equal(listed.snapshot.projectVersion, pinned);
    assert.equal(listed.snapshots[0]?.id, '11111111-1111-4111-8111-111111111111');
    const historical = await fetch(
      `${apiServer.base}/api/projects/project-1/manuscripts/ms-one/snapshots/11111111-1111-4111-8111-111111111111?projectVersion=${pinned}`,
      { headers: auth },
    );
    assert.equal(historical.status, 200);
    assert.equal(
      ((await historical.json()) as { manuscriptSnapshot: { document: { path: string } } }).manuscriptSnapshot.document.path,
      'manuscript/ms-one/scene-one.md',
    );
    const malformedRevision = await fetch(
      `${apiServer.base}/api/projects/project-1/manuscripts/ms-one/snapshots/not-a-revision?projectVersion=${pinned}`,
      { headers: auth },
    );
    assert.equal(malformedRevision.status, 400);

    const stats = await fetch(`${apiServer.base}/api/projects/project-1/writing-stats?projectVersion=${pinned}`, { headers: auth });
    const statsBody = (await stats.json()) as { snapshot: SnapshotId; stats: { totalPages400: number } };
    assert.equal(statsBody.snapshot.projectVersion, pinned);
    assert.equal(statsBody.stats.totalPages400, 1);
  });

  it('assigns proposal source at the host and keeps approval exclusive to the verified OAuth owner', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-proposals-'));
    tempDirs.push(staticDir);
    const fixture = makeSnapshotStore();
    const apiServer = await startCustomApi(fixture.store, staticDir);
    t.after(apiServer.close);
    const operation: ChangeOperation = {
      id: 'operation-1',
      generation: 0,
      projectId: SNAPSHOT.projectId,
      baseProjectVersion: SNAPSHOT.projectVersion,
      effect: 'metadata',
      reads: [],
      writes: [],
      message: 'propose a bounded metadata update',
    };
    const proposal = await fetch(`${apiServer.base}/api/projects/project-1/proposals`, {
      method: 'POST',
      headers: { Authorization: signedRequests.mcpHeaders().Authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'mcp-batch-1', source: 'author', snapshot: SNAPSHOT, operations: [operation] }),
    });
    assert.equal(proposal.status, 201);
    assert.equal(((await proposal.json()) as ChangeProposal).source, 'mcp');
    assert.equal(fixture.proposed[0]?.id, 'mcp-batch-1');
    assert.equal(fixture.proposed[0]?.source, 'mcp');

    const mcpApproval = await fetch(`${apiServer.base}/api/projects/project-1/approvals`, {
      method: 'POST',
      headers: { Authorization: signedRequests.mcpHeaders().Authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ proposalId: 'mcp-batch-1', operationIds: [operation.id], authorScope: 'forged' }),
    });
    assert.equal(mcpApproval.status, 403);
    assert.deepEqual(fixture.approvals, []);

    const owner = signedRequests.ownerHeaders();
    const authorApproval = await fetch(`${apiServer.base}/api/projects/project-1/approvals`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
      body: JSON.stringify({ proposalId: 'mcp-batch-1', operationIds: [operation.id], authorScope: 'forged' }),
    });
    assert.equal(authorApproval.status, 204);
    assert.deepEqual(fixture.approvals, [{ proposalId: 'mcp-batch-1', operationIds: [operation.id], authorScope: 'owner' }]);
    const invalidApproval = await fetch(`${apiServer.base}/api/projects/project-1/approvals`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
      body: JSON.stringify({ operationIds: [operation.id] }),
    });
    assert.equal(invalidApproval.status, 400);
    assert.equal(((await invalidApproval.json()) as { code: string }).code, 'INVALID_APPROVAL');
    assert.equal(fixture.approvals.length, 1);
  });

  it('keeps a strict Core proposal after an owner request is aborted following its durable write', async t => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-native-core-api-'));
    const persistence = await nativePersistence(t);
    tempDirs.push(root);
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-aborted-proposal-'));
    tempDirs.push(staticDir);
    const store = new CoreStore({ persistence });
    const apiServer = await startCustomApi(store, staticDir, { persistence });
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const headers = { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' };
    const registration = await fetch(`${apiServer.base}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Native API test project' }),
    });
    assert.equal(registration.status, 201);
    const project = (await registration.json()) as { id: string };
    const snapshot = (await store.observe(project.id)).snapshot;
    const operation: ChangeOperation = {
      id: 'aborted_response_operation',
      generation: 1,
      projectId: snapshot.projectId,
      baseProjectVersion: snapshot.projectVersion,
      effect: 'metadata',
      reads: [],
      writes: [{ path: 'meta/scriptorium/modules/publishing/aborted-response.md', revision: null, content: 'Pending author decision.\n' }],
      message: 'proposal retained across lost response',
    };
    const proposal: ChangeProposal = {
      id: 'aborted_response_proposal',
      snapshot,
      operations: [operation],
      source: 'author',
    };

    let acknowledgeStored!: () => void;
    const stored = new Promise<void>(resolve => {
      acknowledgeStored = resolve;
    });
    let releaseResponse!: () => void;
    const resume = new Promise<void>(resolve => {
      releaseResponse = resolve;
    });
    const originalPropose = store.propose.bind(store);
    store.propose = async (projectId, input) => {
      const durableProposal = await originalPropose(projectId, input);
      acknowledgeStored();
      await resume; // Simulate a lost response after the disk write, not an unprocessed request.
      return durableProposal;
    };
    const abort = new AbortController();
    const pending = fetch(`${apiServer.base}/api/projects/${project.id}/proposals`, {
      method: 'POST',
      headers,
      body: JSON.stringify(proposal),
      signal: abort.signal,
    });
    try {
      await stored;
      abort.abort();
      await assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');
    } finally {
      releaseResponse();
    }

    const recovered = await store.getProposal(project.id, proposal.id);
    assert.deepEqual(recovered?.proposal, proposal);
    const reopened = new CoreStore({ persistence });
    assert.deepEqual(
      (await reopened.getProposal(project.id, proposal.id))?.proposal,
      proposal,
      'PostgreSQL retains an unacknowledged proposal across Core reconstruction',
    );
  });

  it('retains a partially applied MCP proposal through exact owner retry after Core reconstruction', async t => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-native-core-api-'));
    const persistence = await nativePersistence(t);
    tempDirs.push(root);
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-proposal-recovery-'));
    tempDirs.push(staticDir);
    let store = new CoreStore({ persistence });
    let apiServer: Awaited<ReturnType<typeof startCustomApi>> | undefined;
    t.after(async () => {
      if (apiServer) await apiServer.close();
    });

    const project = await store.createProject({ title: 'Native API test project' });
    const settings = testClientSettings(project.id, signedRequests.introspectAccessToken);
    apiServer = await startCustomApi(store, staticDir, { persistence, ...settings });
    let owner = signedRequests.ownerHeaders();
    const ownerHeaders = () => ({ ...owner, Origin: present(apiServer).base });
    const snapshot = (await store.observe(project.id)).snapshot;
    const operation = (id: string, path: string, content: string): ChangeOperation => ({
      id,
      generation: 1,
      projectId: snapshot.projectId,
      baseProjectVersion: snapshot.projectVersion,
      effect: 'metadata',
      reads: [{ path, revision: null }],
      writes: [{ path, revision: null, content }],
      message: `Write ${path}`,
    });
    const selected = operation('recovery_selected_op', 'meta/recovery/selected.md', 'Selected and published.\n');
    const unselected = operation('recovery_unselected_op', 'meta/recovery/unselected.md', 'Still pending after recovery.\n');
    const staleOperation = operation('stale_mcp_op', 'meta/recovery/stale.md', 'Generated before the version change.\n');
    const staleProposal = { id: 'stale_mcp_proposal', snapshot, operations: [staleOperation] };
    const proposal: ChangeProposal = {
      id: 'recovery_mcp_batch',
      snapshot,
      operations: [selected, unselected],
      source: 'mcp',
      evidence: [
        {
          id: 'recovery_mcp_evidence',
          snapshot,
          module: 'mcp',
          kind: 'source_change_set_mapping',
          paths: [],
          details: { sourceChangeSetId: 'source-change-set-recovery' },
        },
      ],
    };

    const legacyId = await fetch(`${apiServer.base}/api/projects/${project.id}/proposals`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ proposalId: proposal.id, snapshot, operations: [selected] }),
    });
    assert.equal(legacyId.status, 400);
    assert.equal(((await legacyId.json()) as { code: string }).code, 'INVALID_PROPOSAL');
    assert.equal(await store.getProposal(project.id, proposal.id), null);

    const initial = await fetch(`${apiServer.base}/api/projects/${project.id}/proposals`, {
      method: 'POST',
      headers: { Authorization: signedRequests.mcpHeaders().Authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...proposal, source: 'author' }),
    });
    assert.equal(initial.status, 201);
    assert.deepEqual(await initial.json(), proposal, 'new bearer submissions are attributed to MCP regardless of request source');

    const authorOperation = operation('oauth_author_source_op', 'meta/recovery/oauth-author.md', 'Created by the owner session.\n');
    const authorCreated = await fetch(`${apiServer.base}/api/projects/${project.id}/proposals`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ id: 'oauth_author_source', snapshot, operations: [authorOperation], source: 'mcp' }),
    });
    assert.equal(authorCreated.status, 201);
    assert.equal(
      ((await authorCreated.json()) as ChangeProposal).source,
      'author',
      'new OAuth author submissions cannot claim MCP provenance',
    );

    const approval = await fetch(`${apiServer.base}/api/projects/${project.id}/approvals`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ proposalId: proposal.id, operationIds: [selected.id] }),
    });
    assert.equal(approval.status, 204);
    const applyResponse = await fetch(`${apiServer.base}/api/projects/${project.id}/apply`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify(selected),
    });
    assert.equal(applyResponse.status, 201);
    const receipt = (await applyResponse.json()) as { projectVersion: number; operationId: string };
    assert.equal(receipt.operationId, selected.id);
    assert.ok(receipt.projectVersion > snapshot.projectVersion);

    // A new proposal generated before the applied change must retain its original version and fail closed.
    const mcpHeaders = { Authorization: signedRequests.mcpHeaders().Authorization, 'Content-Type': 'application/json' };
    const submit = (body: unknown) =>
      fetch(`${present(apiServer).base}/api/projects/${project.id}/proposals`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify(body),
      });
    const staleResponse = await submit(staleProposal);
    assert.equal(staleResponse.status, 409);
    const staleError = (await staleResponse.json()) as { code: string; error: string };
    assert.equal(staleError.code, 'project_version_conflict');
    assert.equal(await store.getProposal(project.id, staleProposal.id), null);

    const current = (await store.observe(project.id)).snapshot;
    const invalidBinding = await submit({ ...staleProposal, snapshot: current });
    assert.equal(invalidBinding.status, 400);
    assert.equal(((await invalidBinding.json()) as { code: string }).code, 'invalid_proposal');

    const regenerated = { ...staleOperation, baseProjectVersion: current.projectVersion };
    const freshResponse = await submit({ ...staleProposal, snapshot: current, operations: [regenerated] });
    assert.equal(freshResponse.status, 201);
    assert.deepEqual(((await freshResponse.json()) as ChangeProposal).snapshot, current);
    await apiServer.close();
    apiServer = undefined;
    store = new CoreStore({ persistence });
    apiServer = await startCustomApi(store, staticDir, { persistence, ...settings });
    owner = signedRequests.ownerHeaders();
    const recoveredProject = present((await store.listProjectsPage()).projects.find(item => item.id === project.id));
    assert.equal(recoveredProject.id, project.id, 'PostgreSQL project identity survives host replacement');

    const statusPath = `${apiServer.base}/api/projects/${recoveredProject.id}/proposals/${proposal.id}`;
    const partialResponse = await fetch(statusPath, { headers: { Authorization: owner.Authorization } });
    assert.equal(partialResponse.status, 200);
    const partial = (await partialResponse.json()) as ProposalStatus;
    assert.equal(partial.proposal.source, 'mcp');
    assert.deepEqual(
      partial.proposal.operations.map(({ id }) => id),
      [selected.id, unselected.id],
    );
    assert.deepEqual(partial.proposal, proposal, 'PostgreSQL retains the complete private proposal and evidence');
    assert.deepEqual(partial.approvedOperationIds, [selected.id]);
    assert.deepEqual(partial.appliedOperationIds, [selected.id]);

    const retry = await fetch(`${apiServer.base}/api/projects/${recoveredProject.id}/proposals`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify(proposal),
    });
    assert.equal(retry.status, 201);
    assert.deepEqual(await retry.json(), proposal, 'the owner retry restores the exact original MCP payload and source');
    const restoredResponse = await fetch(statusPath, { headers: { Authorization: owner.Authorization } });
    const restored = (await restoredResponse.json()) as ProposalStatus;
    assert.deepEqual(restored.proposal, proposal);
    assert.deepEqual(
      restored.proposal.operations.map(({ id }) => id),
      [selected.id, unselected.id],
    );
    assert.deepEqual(restored.approvedOperationIds, [selected.id], 'restoring payload must not approve the remaining operation');
    assert.deepEqual(restored.appliedOperationIds, [selected.id]);

    const changed = {
      ...proposal,
      operations: proposal.operations.map(item =>
        item.id === unselected.id ? { ...item, writes: [{ ...present(item.writes[0]), content: 'Changed recovered payload.\n' }] } : item,
      ),
    };
    const changedRetry = await fetch(`${apiServer.base}/api/projects/${recoveredProject.id}/proposals`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify(changed),
    });
    assert.equal(changedRetry.status, 409);
    assert.equal(
      ((await changedRetry.json()) as { code: string }).code,
      'proposal_identity_conflict',
      'Core must keep enforcing the original full-payload digest',
    );

    const unapprovedApply = await fetch(`${apiServer.base}/api/projects/${recoveredProject.id}/apply`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify(unselected),
    });
    assert.equal(unapprovedApply.status, 403);
    assert.equal(((await unapprovedApply.json()) as { code: string }).code, 'operation_not_approved');

    const currentSnapshot = (await store.observe(recoveredProject.id)).snapshot;
    const newAuthorOperation = {
      ...authorOperation,
      projectId: currentSnapshot.projectId,
      baseProjectVersion: currentSnapshot.projectVersion,
    };
    const newAuthorProposal = await fetch(`${apiServer.base}/api/projects/${recoveredProject.id}/proposals`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ id: 'new_oauth_after_recovery', snapshot: currentSnapshot, operations: [newAuthorOperation], source: 'mcp' }),
    });
    assert.equal(newAuthorProposal.status, 201);
    assert.equal(
      ((await newAuthorProposal.json()) as ChangeProposal).source,
      'author',
      'transport attribution still applies to new OAuth author proposals after recovery',
    );
    // Reachable Core error responses declared by the HTTP contract, observed through the real owner wire.
    const pid = recoveredProject.id;
    const ghost = '11111111-2222-4333-8444-555555555555';
    const expectError = async (path: string, init: RequestInit | undefined, status: number, code: string) => {
      const response = await fetch(`${present(apiServer).base}${path}`, { headers: ownerHeaders(), ...init });
      assert.equal(response.status, status, `${init?.method ?? 'GET'} ${path}`);
      assert.equal(((await response.json()) as { code: string }).code, code);
    };
    const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
    await expectError(`/api/projects/${ghost}/history`, undefined, 404, 'project_not_found');
    await expectError(`/api/projects/${pid}/history?snapshot=x`, undefined, 400, 'INVALID_SNAPSHOT');
    await expectError(`/api/projects/${pid}/history?projectVersion=999`, undefined, 409, 'snapshot_unavailable');
    await expectError(
      `/api/projects/${ghost}/proposals`,
      post({
        id: 'ghost',
        snapshot: { projectId: ghost, projectVersion: 1 },
        operations: [{ ...selected, projectId: ghost, baseProjectVersion: 1 }],
      }),
      404,
      'project_not_found',
    );
    await expectError(`/api/projects/${ghost}/scratch`, post({ text: 'x' }), 404, 'project_not_found');
    await expectError(`/api/projects/${pid}/apply`, post({}), 400, 'invalid_operation');
    await expectError(`/api/projects/${pid}/apply`, post({ ...selected, projectId: ghost }), 409, 'operation_scope_mismatch');
    await expectError(`/api/projects/${ghost}/apply`, post({ ...selected, projectId: ghost }), 404, 'project_not_found');
    await expectError(
      `/api/projects/${pid}/approvals`,
      post({ proposalId: 'missing', operationIds: [selected.id] }),
      404,
      'proposal_not_found',
    );
    await expectError(
      `/api/projects/${pid}/approvals`,
      post({ proposalId: proposal.id, operationIds: ['outside'] }),
      400,
      'invalid_approval',
    );
    await expectError(
      `/api/projects/${pid}/actions/core.projects.list`,
      post({ input: {}, snapshot: { projectId: pid, projectVersion: 999 } }),
      409,
      'snapshot_unavailable',
    );
  });

  it('opens an existing PostgreSQL project outside the bounded project listing', async t => {
    const native = await nativeProject(t, 'Outside project page');
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-project-page-'));
    tempDirs.push(staticDir);
    native.store.listProjectsPage = async () => ({ projects: [], nextCursor: null });
    const apiServer = await startCustomApi(native.store, staticDir, { persistence: native.persistence });
    t.after(apiServer.close);
    const auth = { Authorization: signedRequests.ownerHeaders().Authorization };
    assert.deepEqual(await (await fetch(`${apiServer.base}/api/projects`, { headers: auth })).json(), { projects: [], nextCursor: null });
    const detail = await fetch(`${apiServer.base}/api/projects/${native.project.id}`, { headers: auth });
    assert.equal(detail.status, 200);
    assert.equal(((await detail.json()) as { project: { id: string } }).project.id, native.project.id);
    assert.equal((await fetch(`${apiServer.base}/api/projects/missing`, { headers: auth })).status, 404);
  });

  it('[TEST-CORE-003-001] serves only the selected editor document revision from the current or pinned snapshot', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-editor-snapshot-'));
    tempDirs.push(staticDir);
    const { persistence, store, project } = await nativeProject(t, 'Editor snapshot');
    const created = await persistence.transaction(tx =>
      tx.createDocument({
        projectId: project.id,
        kind: 'scene',
        title: 'Opening',
        orderKey: '0001',
        markdown: 'First revision',
        authorId: 'owner',
        idempotencyKey: randomUUID(),
      }),
    );
    const missingDocumentId = randomUUID();
    const missingPath = `documents/${missingDocumentId}.md`;
    const nestedAssetPath = `${missingPath}/preview.txt`;
    await persistence.transaction(tx =>
      tx.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.artifacts',
        key: nestedAssetPath,
        value: { content: 'An asset under the same prefix is not the requested document.' },
        expectedVersion: null,
      }),
    );
    const openSnapshot = store.reader.bind(store);
    store.reader = async (...args) => {
      const reader = await openSnapshot(...args);
      const listRevisions = reader.listRevisions?.bind(reader);
      assert.ok(listRevisions, 'the PostgreSQL reader exposes revision-only lookup');
      return {
        ...reader,
        read: async () => assert.fail('Editor snapshots must avoid fetching document contents'),
        list: async () => assert.fail('Editor snapshots must avoid project-wide file enumeration'),
        listRevisions: async prefix => {
          assert.ok([`documents/${created.document.id}.md`, missingPath].includes(prefix));
          const revisions = await listRevisions(prefix);
          if (prefix === missingPath)
            assert.deepEqual(
              revisions.map(({ path }) => path),
              [nestedAssetPath],
            );
          return revisions;
        },
      };
    };
    const apiServer = await startCustomApi(store, staticDir, { persistence });
    t.after(apiServer.close);
    const endpoint = `${apiServer.base}/api/projects/${project.id}/snapshot`;
    const selector = `projection=editor&documentId=${created.document.id}`;
    const auth = { headers: { Authorization: signedRequests.ownerHeaders().Authorization } };
    assert.equal((await fetch(`${endpoint}?${selector}`)).status, 401);
    for (const query of ['', '?projection=bulk', '?projection=editor&projection=bulk']) {
      const invalid = await fetch(endpoint + query, auth);
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).code, 'INVALID_PROJECTION');
    }
    const malformed = await fetch(`${endpoint}?projection=editor&documentId=../meta/project.yaml`, auth);
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).code, 'INVALID_ID');

    const snapshot = (await store.observe(project.id)).snapshot;
    const path = `documents/${created.document.id}.md`;
    const first = await fetch(`${endpoint}?${selector}`, auth);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { snapshot, document: { path, revision: created.revision.sha256 } });
    const noDocument = await fetch(`${endpoint}?projection=editor`, auth);
    assert.equal(noDocument.status, 200);
    assert.deepEqual(await noDocument.json(), { snapshot, document: null });
    const missing = await fetch(`${endpoint}?projection=editor&documentId=${missingDocumentId}`, auth);
    assert.equal(missing.status, 200);
    assert.deepEqual(await missing.json(), { snapshot, document: null });

    const resultingSha256 = createHash('sha256').update('Second revision').digest('hex');
    await persistence.transaction(tx =>
      tx.saveDocument({
        projectId: project.id,
        documentId: created.document.id,
        baseRevisionId: created.revision.id,
        changes: [{ fromUtf16: 0, toUtf16: 5, insert: 'Second' }],
        resultingSha256,
        authorId: 'owner',
        clientId: 'test',
        idempotencyKey: randomUUID(),
      }),
    );
    const latest = await fetch(`${endpoint}?${selector}`, auth);
    assert.equal(latest.status, 200);
    assert.deepEqual(await latest.json(), {
      snapshot: { projectId: project.id, projectVersion: snapshot.projectVersion + 1 },
      document: { path, revision: resultingSha256 },
    });
    const pinned = await fetch(`${endpoint}?${selector}&projectVersion=${snapshot.projectVersion}`, auth);
    assert.equal(pinned.status, 200);
    assert.deepEqual(await pinned.json(), { snapshot, document: { path, revision: created.revision.sha256 } });
  });

  it('keeps review-queue projectVersion and stale status on one PostgreSQL snapshot', async t => {
    const native = await nativeProject(t, 'Review queue snapshot');
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-review-snapshot-'));
    tempDirs.push(staticDir);
    const apiServer = await startCustomApi(native.store, staticDir, { persistence: native.persistence });
    t.after(apiServer.close);

    const snapshot = (await native.store.observe(native.project.id)).snapshot;
    const operation: ChangeOperation = {
      id: randomUUID(),
      generation: 0,
      projectId: native.project.id,
      baseProjectVersion: snapshot.projectVersion,
      effect: 'metadata',
      reads: [],
      writes: [{ path: 'meta/pending-review.md', revision: null, content: 'Pending review\n' }],
      message: 'Pending review fixture',
    };
    const proposal: ChangeProposal = {
      id: randomUUID(),
      snapshot,
      operations: [operation],
      source: 'author',
    };
    await native.store.propose(native.project.id, proposal);

    let readCompleted!: () => void;
    const completedRead = new Promise<void>(resolveRead => {
      readCompleted = resolveRead;
    });
    let releaseRead!: () => void;
    const heldRead = new Promise<void>(resolveRead => {
      releaseRead = resolveRead;
    });
    const listProposalsSnapshot = native.store.listProposalsSnapshot.bind(native.store);
    native.store.listProposalsSnapshot = async projectId => {
      const result = await listProposalsSnapshot(projectId);
      readCompleted();
      await heldRead;
      return result;
    };

    const responsePromise = fetch(`${apiServer.base}/api/projects/${native.project.id}/review-queue`, {
      headers: { Authorization: signedRequests.ownerHeaders().Authorization },
    });
    try {
      const responseBeforeRead = await Promise.race([completedRead.then(() => false), responsePromise.then(() => true)]);
      assert.equal(responseBeforeRead, false, 'HTTP response completed before the review-list read hook');
      await completedRead;
      await native.persistence.transaction(tx =>
        tx.createDocument({
          projectId: native.project.id,
          kind: 'volume',
          title: 'Concurrent edit',
          orderKey: '0001',
          markdown: '',
          authorId: 'owner',
          idempotencyKey: randomUUID(),
        }),
      );
    } finally {
      releaseRead();
    }

    const response = await responsePromise;
    assert.equal(response.status, 200);
    const body = (await response.json()) as { snapshot: SnapshotId; proposals: ProposalStatus[] };
    assert.deepEqual(body.snapshot, snapshot);
    assert.equal(body.proposals.find(item => item.proposal.id === proposal.id)?.stale, false);
    assert.equal((await native.store.observe(native.project.id)).snapshot.projectVersion, snapshot.projectVersion + 1);
  });

  it('review queue delegates once with the admitted project inventory and preserves the exact count', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-review-queue-'));
    tempDirs.push(staticDir);
    const calls: Array<readonly string[] | null> = [];
    const store = Object.assign(makeStore(), {
      async reviewQueue(projectIds: readonly string[] | null) {
        calls.push(projectIds);
        return { unresolvedCount: 1234, items: [] };
      },
      async listProposals() {
        throw Error('global queue must not expand per-project proposals');
      },
    });
    const apiServer = await startCustomApi(store, staticDir);
    t.after(() => apiServer.close());
    assert.equal((await fetch(`${apiServer.base}/api/review-queue`)).status, 401);
    const owner = signedRequests.ownerHeaders();
    const response = await fetch(`${apiServer.base}/api/review-queue`, { headers: { Authorization: owner.Authorization } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { unresolvedCount: 1234, items: [] });
    assert.deepEqual(calls, [null]);
  });

  it('keeps owner event streams scoped, rejects retired synchronization, and closes streams on shutdown', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-project-events-'));
    tempDirs.push(staticDir);
    let forbiddenCalls = 0;
    const store = Object.assign(makeSnapshotStore().store, {
      async sync() {
        forbiddenCalls++;
        throw Error('Git sync must never be reached');
      },
    });
    const apiServer = await startCustomApi(store, staticDir);
    let closed = false;
    t.after(async () => {
      if (!closed) await apiServer.close();
    });
    const owner = signedRequests.ownerHeaders();
    const stream = await fetch(`${apiServer.base}/api/projects/events`, { headers: { Authorization: owner.Authorization } });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/u);
    assert.equal((await fetch(`${apiServer.base}/api/projects/events`)).status, 401);
    const created = await fetch(`${apiServer.base}/api/projects`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Event update project' }),
    });
    assert.equal(created.status, 201);
    const reader = present(stream.body).getReader();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const update = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('project event was not published')), 5_000);
      }),
    ]).finally(() => clearTimeout(timeout));
    assert.equal(update.done, false);
    assert.match(new TextDecoder().decode(update.value), /event: project-changed\ndata: \{\}\n\n/u);
    for (const suffix of ['sync', 'reconcile', 'publish', 'checkpoints']) {
      const response = await fetch(`${apiServer.base}/api/projects/project-1/${suffix}`, {
        method: 'POST',
        headers: { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(response.status, 404, `${suffix} must not retain a Git fallback`);
    }
    assert.equal(forbiddenCalls, 0);
    const shutdownAt = Date.now();
    await apiServer.close();
    closed = true;
    assert.equal((await reader.read()).done, true, 'shutdown closes the admitted event stream');
    assert.ok(Date.now() - shutdownAt < 5_000, 'shutdown closes owner streams without an indefinite wait');
  });

  it('rejects repository reconstruction and detachment without calling retired Core ports', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-project-management-'));
    tempDirs.push(staticDir);
    let retiredCalls = 0;
    const store = Object.assign(makeSnapshotStore().store, {
      async reconstructProject() {
        retiredCalls++;
      },
      async detachProject() {
        retiredCalls++;
      },
    });
    const apiServer = await startCustomApi(store, staticDir);
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const routeAuthHeaders: Record<string, string>[] = [
      { Authorization: signedRequests.mcpHeaders().Authorization },
      { Authorization: owner.Authorization, Origin: apiServer.base },
    ];
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      for (const auth of routeAuthHeaders) {
        const response = await fetch(`${apiServer.base}/api/projects/project-1`, {
          method,
          headers: { ...auth, ...(method === 'DELETE' ? {} : { 'Content-Type': 'application/json' }) },
          ...(method !== 'DELETE'
            ? { body: JSON.stringify({ url: 'https://github.com/other/repo.git', token: 'must-not-echo', autoMerge: true }) }
            : {}),
        });
        const responseText = await response.text();
        assert.equal(response.status, 405, `${method} /api/projects/project-1 returned ${response.status}: ${responseText}`);
        assert.equal(responseText.includes('must-not-echo'), false);
      }
    }
    const legacyRegistration = await fetch(`${apiServer.base}/api/projects`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/other/repo.git', token: 'must-not-echo' }),
    });
    assert.equal(legacyRegistration.status, 400);
    assert.equal((await legacyRegistration.text()).includes('must-not-echo'), false);
    assert.equal(retiredCalls, 0);
  });

  it('keeps native PostgreSQL revisions intact when retired Git management requests are attempted', async t => {
    const persistence = await nativePersistence(t);
    const store = new CoreStore({ persistence });
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-native-project-'));
    tempDirs.push(staticDir);
    const apiServer = await startCustomApi(store, staticDir, { persistence });
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const headers = { Authorization: owner.Authorization, Origin: apiServer.base };
    const registration = await fetch(`${apiServer.base}/api/projects`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Native project' }),
    });
    assert.equal(registration.status, 201);
    const project = (await registration.json()) as { id: string };
    const snapshot = (await store.observe(project.id)).snapshot;
    const operation: ChangeOperation = {
      id: 'retained-native-file',
      generation: 1,
      projectId: project.id,
      baseProjectVersion: snapshot.projectVersion,
      effect: 'metadata',
      reads: [],
      writes: [{ path: 'meta/retained.md', revision: null, content: 'Durable native content\n' }],
      message: 'Native durability',
    };
    const proposal = { id: 'native-durability-proposal', snapshot, operations: [operation], source: 'author' as const };
    await store.propose(project.id, proposal);
    await store.approve(project.id, { proposalId: proposal.id, operationIds: [operation.id], authorScope: 'owner' });
    const applied = await store.apply(project.id, operation);
    for (const [method, suffix] of [
      ['PUT', ''],
      ['DELETE', ''],
      ['POST', '/sync'],
      ['POST', '/publish'],
    ]) {
      const response = await fetch(`${apiServer.base}/api/projects/${project.id}${suffix}`, {
        method,
        headers: { ...headers, ...(method === 'DELETE' ? {} : { 'Content-Type': 'application/json' }) },
        ...(method !== 'DELETE' ? { body: JSON.stringify({ url: '/tmp/forbidden.git' }) } : {}),
      });
      assert.equal(
        response.status,
        suffix ? 404 : 405,
        `${method} /api/projects/${project.id}${suffix} returned ${response.status}: ${await response.clone().text()}`,
      );
    }
    const reopened = new CoreStore({ persistence });
    assert.equal((await reopened.observe(project.id)).snapshot.projectVersion, applied.projectVersion);
    assert.equal((await (await reopened.reader(project.id)).read('meta/retained.md'))?.content, 'Durable native content\n');
    assert.deepEqual(await reopened.apply(project.id, operation), applied, 'retry retains operation identity and does not apply twice');
  });

  it('allows bearer compute under runtime effect limits and host-assigns MCP proposal source', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-effects-'));
    const cacheDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-effects-cache-'));
    tempDirs.push(staticDir, cacheDir);
    const fixture = makeSnapshotStore();
    const apiServer = await startCustomApi(fixture.store, staticDir, { runtime: actionBoundaryRuntime(cacheDir) });
    t.after(apiServer.close);
    const bearer = { Authorization: signedRequests.mcpHeaders().Authorization, 'Content-Type': 'application/json' };

    const version = await fetch(`${apiServer.base}/api/version`);
    assert.deepEqual(((await version.json()) as { auth: string[] }).auth, ['oauth-owner', 'oauth-mcp']);
    const computed = await fetch(`${apiServer.base}/api/projects/project-1/actions/nlp.analyze`, {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({ input: {} }),
    });
    const computeResult = (await computed.json()) as ActionResult<{ nested: ActionResult }>;
    assert.equal(computeResult.ok, true);
    assert.equal(computeResult.ok && computeResult.data.nested.ok, false);
    assert.equal(computeResult.ok && !computeResult.data.nested.ok && computeResult.data.nested.error.code, 'action_effect_denied');
    assert.equal(fixture.proposed.length, 0, 'compute must not reach a host proposal port');

    const httpCompute = await fetch(`${apiServer.base}/api/projects/project-1/modules/mcp/compute`, {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({ operation: { id: 'must-not-propose' } }),
    });
    assert.equal(httpCompute.status, 200);
    const httpComputeResult = (await httpCompute.json()) as {
      document: string | null;
      nested: ActionResult<{ nested: ActionResult }>;
      proposalCode: string | null;
    };
    assert.equal(
      httpComputeResult.document,
      '---\nid: scene-one\n---\n\nA harbor at night.\n',
      'bearer compute contributions receive the selected snapshot reader',
    );
    assert.equal(httpComputeResult.nested.ok, true);
    assert.equal(httpComputeResult.nested.ok && httpComputeResult.nested.data.nested.ok, false);
    assert.equal(
      httpComputeResult.nested.ok && !httpComputeResult.nested.data.nested.ok && httpComputeResult.nested.data.nested.error.code,
      'action_effect_denied',
    );
    assert.equal(httpComputeResult.proposalCode, 'action_effect_denied', 'HTTP compute may not use the host proposal capability');
    assert.equal(fixture.proposed.length, 0, 'bearer HTTP compute must not reach the proposal coordinator');

    const operation: ChangeOperation = {
      id: 'mcp-owner-operation',
      generation: 0,
      projectId: SNAPSHOT.projectId,
      baseProjectVersion: SNAPSHOT.projectVersion,
      effect: 'metadata',
      reads: [],
      writes: [],
      message: 'MCP contribution proposal',
    };
    const owner = signedRequests.ownerHeaders();
    const actionProposal = await fetch(`${apiServer.base}/api/projects/project-1/actions/mcp.propose`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
      body: JSON.stringify({ input: operation }),
    });
    assert.equal(actionProposal.status, 200);
    assert.equal(((await actionProposal.json()) as ActionResult<{ proposal: ChangeProposal }>).ok, true);
    assert.equal(fixture.proposed[0]?.source, 'mcp');

    const httpProposal = await fetch(`${apiServer.base}/api/projects/project-1/modules/mcp/propose`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
      body: JSON.stringify(operation),
    });
    assert.equal(httpProposal.status, 200);
    assert.deepEqual(await httpProposal.json(), { source: 'mcp' });
    assert.equal(fixture.proposed[1]?.source, 'mcp');
  });

  it('passes public module requests through the registered relative route with a fresh remote reader', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-module-'));
    const cacheDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-module-cache-'));
    tempDirs.push(staticDir, cacheDir);
    const observed: PublishingObservations = { paths: [] };
    const runtime = publishingRuntime(cacheDir, observed);
    const apiServer = await startCustomApi(makeSnapshotStore().store, staticDir, { runtime });
    t.after(apiServer.close);

    const descriptors = await fetch(`${apiServer.base}/api/projects/project-1/actions`, {
      headers: { Authorization: signedRequests.mcpHeaders().Authorization },
    });
    const actions = ((await descriptors.json()) as { actions: Array<{ id: string }> }).actions;
    assert.ok(actions.some(({ id }) => id === 'publishing.read-core'));
    const invoked = await fetch(`${apiServer.base}/api/projects/project-1/actions/publishing.read-core`, {
      method: 'POST',
      headers: { Authorization: signedRequests.mcpHeaders().Authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    });
    const invokedBody = (await invoked.json()) as { ok: boolean; data: unknown };
    assert.equal(invokedBody.ok, true, JSON.stringify(invokedBody));

    const ownerRoute = await fetch(`${apiServer.base}/api/projects/project-1/modules/publishing/share/secret`);
    assert.equal(ownerRoute.status, 404);
    const publicResponse = await fetch(`${apiServer.base}/api/public/projects/project-1/modules/publishing/share/secret?lang=en`, {
      headers: {
        Authorization: signedRequests.mcpHeaders().Authorization,
        Cookie: 'ambient-browser-cookie=fixture-value',
        'Proxy-Authorization': 'Basic ambient-proxy-secret',
      },
    });
    assert.equal(publicResponse.status, 200);
    const publicBody = (await publicResponse.json()) as { path: string; access: string; snapshot: string };
    assert.equal(publicBody.path, '/share/secret');
    assert.equal(publicBody.access, 'project-1');
    assert.equal(publicBody.snapshot, SNAPSHOT.projectVersion);
    assert.deepEqual(observed.paths, ['/share/secret']);
    assert.equal(publicResponse.headers.get('cache-control'), 'no-store');
    assert.equal(publicResponse.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(publicResponse.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.deepEqual(observed.forwardedHeaders, {
      authorization: null,
      cookie: null,
      proxyAuthorization: null,
    });
    assert.equal(observed.publicCoreActions?.ok, false);
    assert.equal(observed.publicCoreActions?.ok === false && observed.publicCoreActions.error.code, 'public_action_unavailable');
    assert.equal(
      observed.publicActionIds?.some(id => id.startsWith('core.')),
      false,
    );
    assert.equal(observed.linkedReaderError, 'public_access_restricted');
  });

  it('bounds shutdown when an in-flight module handler ignores cancellation', { timeout: 15_000 }, async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-drain-'));
    const cacheDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-drain-cache-'));
    tempDirs.push(staticDir, cacheDir);
    const manifest: ModuleManifest = {
      id: 'mcp',
      version: '0.1.0',
      contractVersion: 1,
      dependencies: [],
      provides: [],
      requires: [],
      statePaths: [],
      locality: 'local',
    };
    let markEntered!: () => void;
    const entered = new Promise<void>(resolveEntered => {
      markEntered = resolveEntered;
    });
    const definition: ModuleDefinition = {
      manifest,
      actions: [],
      ui: [],
      http: [
        {
          id: 'hang',
          path: 'hang',
          methods: ['GET'],
          access: 'owner',
          effect: 'read',
          async handle() {
            markEntered();
            return await new Promise<Response>(() => undefined);
          },
        },
      ],
      async dispose() {},
    };
    const runtime = new ModuleRuntime({
      manifests: [withHttpDescriptors(manifest, definition)],
      enabled: ['mcp'],
      cacheDirectory: cacheDir,
      moduleDrainTimeoutMs: 50,
      loaders: { mcp: async () => definition },
    });
    const apiServer = await startCustomApi(makeSnapshotStore().store, staticDir, { runtime });
    let closeCalled = false;
    t.after(async () => {
      if (!closeCalled) await apiServer.close().catch(() => undefined);
    });
    const request = fetch(`${apiServer.base}/api/projects/project-1/modules/mcp/hang`, {
      headers: { Authorization: signedRequests.mcpHeaders().Authorization },
    }).catch((error: unknown) => error);
    await Promise.race([
      entered,
      request.then(result => {
        assert.fail(`Module handler was not entered: ${result instanceof Response ? `HTTP ${result.status}` : String(result)}`);
      }),
    ]);
    const startedAt = Date.now();
    closeCalled = true;
    const closeError = await apiServer.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(Date.now() - startedAt < 7_000, 'server.close must finish after the bounded drain deadline');
    assert.equal((closeError as { code?: string } | undefined)?.code, 'module_drain_timeout');
    assert.ok((await request) instanceof Error, 'the forcibly closed in-flight request must terminate');
  });

  for (const phase of ['body upload', 'module execution'] as const) {
    it(`answers 499 when shutdown cancels a module request during ${phase}`, { timeout: 15_000 }, async t => {
      const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-cancel-'));
      const cacheDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-cancel-cache-'));
      tempDirs.push(staticDir, cacheDir);
      const manifest: ModuleManifest = {
        id: 'mcp',
        version: '0.1.0',
        contractVersion: 1,
        dependencies: [],
        provides: [],
        requires: [],
        statePaths: [],
        locality: 'local',
      };
      let markEntered!: () => void;
      const entered = new Promise<void>(done => {
        markEntered = done;
      });
      let release!: () => void;
      const released = new Promise<void>(done => {
        release = done;
      });
      const definition: ModuleDefinition = {
        manifest,
        actions: [],
        ui: [],
        http: [
          {
            id: 'echo',
            path: 'echo',
            methods: ['POST'],
            access: 'owner',
            effect: 'read',
            async handle() {
              assert.equal(phase, 'module execution', 'a request cancelled during upload must not reach the module');
              markEntered();
              await released;
              return new Response('{}');
            },
          },
        ],
        async dispose() {},
      };
      const runtime = new ModuleRuntime({
        manifests: [withHttpDescriptors(manifest, definition)],
        enabled: ['mcp'],
        cacheDirectory: cacheDir,
        loaders: { mcp: async () => definition },
      });
      const { store } = makeSnapshotStore();
      let markAdmitted!: () => void;
      const admitted = new Promise<void>(done => {
        markAdmitted = done;
      });
      const listProjectsPage = store.listProjectsPage.bind(store);
      store.listProjectsPage = async (...args) => {
        const page = await listProjectsPage(...args);
        setImmediate(markAdmitted);
        return page;
      };
      const apiServer = await startCustomApi(store, staticDir, { runtime });
      let closing: Promise<void> | undefined;
      t.after(async () => {
        await (closing ?? apiServer.close()).catch(() => undefined);
      });
      const request = httpRequest(`${apiServer.base}/api/projects/project-1/modules/mcp/echo`, {
        agent: false,
        method: 'POST',
        headers: { Authorization: signedRequests.mcpHeaders().Authorization, 'Content-Type': 'application/json' },
      });
      const status = new Promise<number | undefined>((done, reject) => {
        request.once('response', response => {
          response.resume();
          done(response.statusCode);
        });
        request.once('error', reject);
      });
      if (phase === 'body upload') {
        request.write('{');
        await admitted;
        closing = apiServer.close();
        request.end('}');
      } else {
        request.end('{}');
        await entered;
        closing = apiServer.close();
        release();
      }
      assert.equal(await status, 499);
      await closing;
    });
  }

  it('stores scratch text and bounded attachments only through Core proposal/checkpoint operations', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-scratch-'));
    tempDirs.push(staticDir);
    const fixture = makeSnapshotStore();
    const apiServer = await startCustomApi(fixture.store, staticDir);
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const raw = Buffer.from([0, 1, 2, 250]);
    const response = await fetch(`${apiServer.base}/api/projects/project-1/scratch`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
      body: JSON.stringify({
        text: '',
        source: 'camera',
        sceneId: 'scene-one',
        attachments: [
          { filename: '../../note.png', mimeType: 'image/png', dataBase64: raw.toString('base64') },
          { filename: 'note.png', mimeType: 'image/png', dataBase64: raw.toString('base64') },
        ],
      }),
    });
    assert.equal(response.status, 201);
    const result = (await response.json()) as { attachments: Array<{ path: string; filename: string }>; proposal: ChangeProposal };
    assert.equal(result.attachments[0]?.filename.includes('/'), false);
    assert.equal(result.attachments[0]?.filename, 'note.png');
    assert.deepEqual(
      result.attachments.map(({ filename }) => filename),
      ['note.png', 'note.png'],
    );
    assert.notEqual(result.attachments[0]?.path, result.attachments[1]?.path);
    assert.equal(result.proposal.source, 'author');
    const writes = fixture.proposed[0]?.operations[0]?.writes ?? [];
    const attachment = writes.find(write => write.encoding === 'base64');
    assert.ok(attachment);
    assert.equal(Buffer.from(attachment.content ?? '', 'base64').toString('hex'), raw.toString('hex'));
    const markdown = writes.find(write => write.path.endsWith('.md'))?.content ?? '';
    assert.ok(markdown.includes('filename: "note.png"'));
    assert.equal((markdown.match(/!\[note\.png\]/g) ?? []).length, 2);
    assert.equal(fixture.approvals[0]?.authorScope, 'owner');
  });

  it('preserves scratch attachments in PostgreSQL and enforces the proposal and HTTP size boundaries', async t => {
    const native = await nativeProject(t, 'Scratch attachment paths');
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-native-scratch-'));
    t.after(() => rm(staticDir, { recursive: true, force: true }));
    const settings = testClientSettings(native.project.id, signedRequests.introspectAccessToken);
    const apiServer = await startCustomApi(native.store, staticDir, { persistence: native.persistence, ...settings });
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const postScratch = (body: string) =>
      fetch(`${apiServer.base}/api/projects/${native.project.id}/scratch`, {
        method: 'POST',
        headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
        body,
      });
    const attachmentBytes = [Buffer.from([10, 20, 30]), Buffer.from([40, 50, 60]), Buffer.from([70, 80, 90]), Buffer.from([100, 110, 120])];
    const response = await postScratch(
      JSON.stringify({
        text: 'Persist attachments',
        attachments: [
          { filename: 'slide.png', mimeType: 'image/png', dataBase64: present(attachmentBytes[0]).toString('base64') },
          { filename: 'slide.png', mimeType: 'image/png', dataBase64: present(attachmentBytes[1]).toString('base64') },
          { filename: 'a b.png', mimeType: 'image/png', dataBase64: present(attachmentBytes[2]).toString('base64') },
          { filename: 'a?b.png', mimeType: 'image/png', dataBase64: present(attachmentBytes[3]).toString('base64') },
        ],
      }),
    );
    assert.equal(response.status, 201);
    const result = (await response.json()) as { path: string; attachments: Array<{ filename: string; path: string }> };
    assert.deepEqual(
      result.attachments.map(({ filename }) => filename),
      ['slide.png', 'slide.png', 'a b.png', 'a?b.png'],
    );
    assert.equal(new Set(result.attachments.map(({ path }) => path)).size, 4);
    const reader = await native.store.reader(native.project.id);
    assert.deepEqual(
      await Promise.all(
        result.attachments.map(async attachment => Buffer.from((await reader.read(attachment.path, 'base64'))?.content ?? '', 'base64')),
      ),
      attachmentBytes,
    );
    const scratch = (await reader.read(result.path))?.content ?? '';
    const frontMatterPaths = [...scratch.matchAll(/^ {4}path: "([^"]+)"$/gmu)].map(([, path]) => path);
    assert.deepEqual(
      frontMatterPaths,
      result.attachments.map(({ path }) => path),
    );
    const expectedLinks = result.attachments.map(({ filename, path }) => `![${filename}](${path})`);
    let linkOffset = -1;
    for (const link of expectedLinks) {
      const offset = scratch.indexOf(link, linkOffset + 1);
      assert.ok(offset > linkOffset, `expected ordered markdown link ${link}`);
      linkOffset = offset;
    }

    const text = 'Near the normalized proposal limit';
    const sendBoundaryAttachment = (data: Buffer) =>
      postScratch(
        JSON.stringify({
          text,
          attachments: [{ filename: 'max.bin', mimeType: 'application/octet-stream', dataBase64: data.toString('base64') }],
        }),
      );
    const probe = Buffer.from([1, 2, 3]);
    const probeResponse = await sendBoundaryAttachment(probe);
    assert.equal(probeResponse.status, 201);
    const probeResult = (await probeResponse.json()) as { proposal: ChangeProposal };
    const probeBase64 = probe.toString('base64');
    const envelopeOverhead = Buffer.byteLength(JSON.stringify(probeResult.proposal), 'utf8') - probeBase64.length;
    const proposalLimit = 8 * 1024 * 1024;
    const maxRawLength = Math.floor((proposalLimit - envelopeOverhead) / 4) * 3;
    const maxRaw = Buffer.alloc(maxRawLength, 0x5a);
    const maxEncodedLength = maxRaw.toString('base64').length;
    assert.ok(envelopeOverhead + maxEncodedLength <= proposalLimit);
    assert.ok(envelopeOverhead + Buffer.alloc(maxRawLength + 1).toString('base64').length > proposalLimit);
    const maxResponse = await sendBoundaryAttachment(maxRaw);
    assert.equal(maxResponse.status, 201);
    const maxResult = (await maxResponse.json()) as { attachments: Array<{ path: string }>; proposal: ChangeProposal };
    assert.equal(Buffer.byteLength(JSON.stringify(maxResult.proposal), 'utf8'), envelopeOverhead + maxEncodedLength);
    const freshReader = await native.store.reader(native.project.id);
    assert.deepEqual(
      Buffer.from(present(present(await freshReader.read(present(maxResult.attachments[0]).path, 'base64')).content), 'base64'),
      maxRaw,
    );
    const rejectedResponse = await sendBoundaryAttachment(Buffer.alloc(maxRawLength + 1, 0x5a));
    assert.equal(rejectedResponse.status, 413);
    assert.equal(((await rejectedResponse.json()) as { code?: string }).code, 'SCRATCH_ATTACHMENT_TOO_LARGE');

    const maxHttpBody = JSON.stringify({ text: 'At the Fastify body limit' }).padEnd(12 * 1024 * 1024);
    const maxHttpResponse = await postScratch(maxHttpBody);
    assert.equal(maxHttpResponse.status, 201);
    await maxHttpResponse.json();
    const rejectedHttpResponse = await postScratch(`${maxHttpBody} `);
    assert.equal(rejectedHttpResponse.status, 413);
    assert.equal(((await rejectedHttpResponse.json()) as { code?: string }).code, 'BODY_TOO_LARGE');
  });

  it('rejects a canonical payload that exceeds the persisted proposal cap before calling Core', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-large-scratch-'));
    tempDirs.push(staticDir);
    const fixture = makeSnapshotStore();
    const apiServer = await startCustomApi(fixture.store, staticDir);
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const raw = Buffer.alloc(6 * 1024 * 1024 + 2, 0x5a);
    const dataBase64 = raw.toString('base64');
    assert.ok(
      dataBase64.endsWith('=') && !dataBase64.endsWith('=='),
      'large one-byte-padding input exercises canonical final-group validation',
    );
    const response = await fetch(`${apiServer.base}/api/projects/project-1/scratch`, {
      method: 'POST',
      headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
      body: JSON.stringify({
        text: 'Large canonical attachment',
        attachments: [{ filename: 'large.bin', mimeType: 'application/octet-stream', dataBase64 }],
      }),
    });
    assert.equal(response.status, 413);
    assert.equal(((await response.json()) as { code?: string }).code, 'SCRATCH_ATTACHMENT_TOO_LARGE');
    assert.equal(fixture.proposed.length, 0);
    assert.equal(fixture.approvals.length, 0);
  });

  it('rejects malformed large base64 attachments before calling Core', async t => {
    const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-api-invalid-large-scratch-'));
    tempDirs.push(staticDir);
    const fixture = makeSnapshotStore();
    const apiServer = await startCustomApi(fixture.store, staticDir);
    t.after(apiServer.close);
    const owner = signedRequests.ownerHeaders();
    const dataBase64 = Buffer.alloc(6 * 1024 * 1024, 0x5a).toString('base64');
    const malformedEncodings = [
      `${dataBase64.slice(0, -1)}!`,
      'AB==', // nonzero unused pad bits
      'AA=A', // padding before the end
      'AAA', // missing canonical padding
    ];
    for (const malformedBase64 of malformedEncodings) {
      const response = await fetch(`${apiServer.base}/api/projects/project-1/scratch`, {
        method: 'POST',
        headers: { Authorization: owner.Authorization, 'Content-Type': 'application/json', Origin: apiServer.base },
        body: JSON.stringify({
          text: 'Malformed attachment',
          attachments: [{ filename: 'large.bin', mimeType: 'application/octet-stream', dataBase64: malformedBase64 }],
        }),
      });
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as { code?: string }).code, 'INVALID_SCRATCH_ATTACHMENT');
    }
    assert.equal(fixture.proposed.length, 0);
    assert.equal(fixture.approvals.length, 0);
  });

  it('stores project recent activity for OAuth authors across API restarts and rejects MCP or cross-origin access', async t => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-api-recent-activity-'));
    const staticDir = resolve(root, 'static');
    await mkdir(staticDir);
    tempDirs.push(root);
    const native = await nativeProject(t, 'Recent activity primary project');
    const secondProject = await native.store.createProject({ title: `Recent activity second project ${randomUUID()}` });
    let observeCalls = 0;
    native.store.observe = async () => {
      observeCalls += 1;
      throw new Error('simulated unavailable project observation');
    };
    const settings = testClientSettings(native.project.id, signedRequests.introspectAccessToken);
    let apiServer = await startCustomApi(native.store, staticDir, { persistence: native.persistence, ...settings });
    t.after(() => apiServer.close().catch(() => undefined));
    let owner = signedRequests.ownerHeaders();
    const ownerJson = { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' };

    const longTitle = await fetch(`${apiServer.base}/api/projects`, {
      method: 'POST',
      headers: ownerJson,
      body: JSON.stringify({ title: 'a'.repeat(257) }),
    });
    assert.equal(longTitle.status, 400, 'the contract bounds project titles to what an export can carry');
    const empty = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      headers: { Authorization: owner.Authorization },
    });
    assert.deepEqual(await empty.json(), { items: [] });
    assert.deepEqual(
      await (
        await fetch(`${apiServer.base}/api/projects/${secondProject.id}/recent-activity`, {
          headers: { Authorization: owner.Authorization },
        })
      ).json(),
      { items: [] },
    );
    assert.equal(observeCalls, 0, 'project activity reads do not require a Core observation');
    const desktopFirst = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'scene-one', sentenceOffset: 3, pageIndex: 7, deviceType: 'desktop' }),
    });
    assert.equal(desktopFirst.status, 200);
    const desktopFirstBody = (await desktopFirst.json()) as { items: Array<{ pageIndex: number | null; deviceType: string }> };
    assert.equal(desktopFirstBody.items[0]?.pageIndex, 7);

    const missingProjectId = randomUUID();
    const activityState = async () =>
      JSON.stringify((await (await testHostDatabase()).query('SELECT * FROM codexia_activity.cursor ORDER BY 1,2,3')).rows);
    const stateBeforeMissing = await activityState();
    const missingRead = await fetch(`${apiServer.base}/api/projects/${missingProjectId}/recent-activity`, {
      headers: { Authorization: owner.Authorization },
    });
    assert.equal(missingRead.status, 404, 'a nonexistent project has no author activity');
    assert.equal(((await missingRead.json()) as { code: string }).code, 'PROJECT_NOT_FOUND');
    const missingWrite = await fetch(`${apiServer.base}/api/projects/${missingProjectId}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'orphan-scene', sentenceOffset: 1, deviceType: 'desktop' }),
    });
    assert.equal(missingWrite.status, 404, 'a nonexistent project cannot acquire an orphan cursor');
    assert.equal(((await missingWrite.json()) as { code: string }).code, 'PROJECT_NOT_FOUND');
    assert.deepEqual(await activityState(), stateBeforeMissing, 'rejected activity writes must not mutate durable state');

    const desktopUpdate = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'scene-two', sentenceOffset: null, deviceType: 'desktop' }),
    });
    const desktopUpdateBody = (await desktopUpdate.json()) as { items: Array<{ pageIndex: number | null; deviceType: string }> };
    assert.equal(
      desktopUpdateBody.items.find(item => item.deviceType === 'desktop')?.pageIndex,
      null,
      'an omitted page is retained only for the same document',
    );
    const writer = randomUUID();
    const ordered = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: { ...ownerJson, 'X-Codexia-Recent-Activity-Order': `${writer}:2` },
      body: JSON.stringify({ sceneId: 'scene-two', sentenceOffset: null, deviceType: 'desktop' }),
    });
    assert.equal(ordered.status, 200);
    const invalidOrder = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: { ...ownerJson, 'X-Codexia-Recent-Activity-Order': 'invalid' },
      body: JSON.stringify({ sceneId: 'wrong', sentenceOffset: 1, deviceType: 'desktop' }),
    });
    assert.equal(invalidOrder.status, 400);
    const beyondInt32 = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'scene-two', sentenceOffset: 2 ** 31, deviceType: 'desktop' }),
    });
    assert.equal(beyondInt32.status, 400, 'a cursor the response contract cannot express is not stored');
    const lowestInt32 = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'scene-two', sentenceOffset: -(2 ** 31), deviceType: 'desktop' }),
    });
    assert.equal(lowestInt32.status, 200, 'the int32 minimum is part of the contract range');
    const mobileUpdate = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'scene-mobile', sentenceOffset: 1, pageIndex: null, deviceType: 'mobile' }),
    });
    assert.equal(((await mobileUpdate.json()) as { items: unknown[] }).items.length, 2);
    const secondProjectActivity = await fetch(`${apiServer.base}/api/projects/${secondProject.id}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'second-project-scene', sentenceOffset: 2, deviceType: 'desktop' }),
    });
    assert.equal(((await secondProjectActivity.json()) as { items: unknown[] }).items.length, 1);

    const bearerRead = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      headers: { Authorization: signedRequests.mcpHeaders().Authorization },
    });
    assert.equal(bearerRead.status, 403, 'MCP credentials cannot read author activity for their assigned project');
    const crossOriginWrite = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: { ...ownerJson, Origin: 'https://foreign.example' },
      body: JSON.stringify({ sceneId: 'foreign', sentenceOffset: 0, deviceType: 'mobile' }),
    });
    assert.equal(crossOriginWrite.status, 403);
    const malformed = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: ownerJson,
      body: JSON.stringify({ sceneId: 'scene-one', sentenceOffset: 0.5, deviceType: 'desktop' }),
    });
    assert.equal(malformed.status, 400);
    assert.equal(observeCalls, 0, 'cursor writes do not depend on project observation availability');

    await apiServer.close();
    apiServer = await startCustomApi(native.store, staticDir, { persistence: native.persistence, ...settings });
    owner = signedRequests.ownerHeaders();
    observeCalls = 0;
    const afterRestart = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      headers: { Authorization: owner.Authorization },
    });
    const restored = (await afterRestart.json()) as { items: Array<{ sceneId: string; pageIndex: number | null; deviceType: string }> };
    assert.equal(restored.items.length, 2);
    assert.equal(restored.items.find(item => item.deviceType === 'desktop')?.sceneId, 'scene-two');
    assert.equal(restored.items.find(item => item.deviceType === 'desktop')?.pageIndex, null);
    assert.equal(restored.items.find(item => item.deviceType === 'mobile')?.sceneId, 'scene-mobile');
    const stale = await fetch(`${apiServer.base}/api/projects/${native.project.id}/recent-activity`, {
      method: 'PUT',
      headers: {
        Authorization: owner.Authorization,
        Origin: apiServer.base,
        'Content-Type': 'application/json',
        'X-Codexia-Recent-Activity-Order': `${writer}:1`,
      },
      body: JSON.stringify({ sceneId: 'older', sentenceOffset: 1, deviceType: 'desktop' }),
    });
    assert.equal(stale.status, 200);
    const staleItems = (await stale.json()) as typeof restored;
    assert.deepEqual(staleItems, restored, 'a delayed request after restart cannot rewind the accepted cursor');
    assert.equal(observeCalls, 0, 'persisted cursors remain available while Core observation is unavailable after restart');
    const secondAfterRestart = await fetch(`${apiServer.base}/api/projects/${secondProject.id}/recent-activity`, {
      headers: { Authorization: owner.Authorization },
    });
    const secondRestored = (await secondAfterRestart.json()) as { items: Array<{ sceneId: string }> };
    assert.deepEqual(
      secondRestored.items.map(item => item.sceneId),
      ['second-project-scene'],
      'recent activity stays scoped to its PostgreSQL project identity',
    );
  });

  it('fails closed on every host-state route while PostgreSQL is stopped and recovers without losing accepted state', async t => {
    const root = await mkdtemp(resolve(tmpdir(), 'codexia-api-state-down-'));
    const staticDir = resolve(root, 'static');
    await mkdir(staticDir);
    tempDirs.push(root);
    const native = await nativeProject(t, 'Host state during database outage');
    const real = await testHostDatabase();
    let down = false;
    const refused = (): Promise<never> => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    const stoppable = {
      query: (...args: unknown[]) => (down ? refused() : (real.query as (...a: unknown[]) => unknown)(...args)),
      connect: () => (down ? refused() : real.connect()),
    } as unknown as Pool;
    const settings = testClientSettings(native.project.id, signedRequests.introspectAccessToken);
    const apiServer = await startCustomApi(native.store, staticDir, {
      persistence: native.persistence,
      hostDatabase: stoppable,
      ...settings,
    });
    t.after(() => apiServer.close().catch(() => undefined));
    const owner = signedRequests.ownerHeaders();
    const ownerJson = { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' };
    const url = `${apiServer.base}/api/projects/${native.project.id}/recent-activity`;
    const write = (sentenceOffset: number) =>
      fetch(url, {
        method: 'PUT',
        headers: ownerJson,
        body: JSON.stringify({ sceneId: 'outage-scene', sentenceOffset, deviceType: 'desktop' }),
      });

    assert.equal((await write(1)).status, 200);
    down = true;
    const readDuringOutage = await fetch(url, { headers: { Authorization: owner.Authorization } });
    const writeDuringOutage = await write(2);
    for (const response of [readDuringOutage, writeDuringOutage]) {
      assert.ok(response.status >= 500, 'a stopped database is never reported as success or as an empty history');
      assert.equal(((await response.json()) as { items?: unknown }).items, undefined);
    }
    down = false;
    const recovered = (await (await fetch(url, { headers: { Authorization: owner.Authorization } })).json()) as {
      items: Array<{ sentenceOffset: number | null }>;
    };
    assert.equal(recovered.items[0]?.sentenceOffset, 1, 'the rejected write did not change the accepted cursor');
    assert.equal((await write(3)).status, 200);
  });
});

it('portable work API enforces authentication, author writes, origin, and replay', async t => {
  const native = await nativeProject(t, 'Portable HTTP');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-archive-http-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const apiServer = await startCustomApi(native.store, staticDir, { persistence: native.persistence });
  t.after(apiServer.close);
  const url = `${apiServer.base}/api/v1/persistence/projects/${native.project.id}/archive`;
  assert.equal((await fetch(url)).status, 401);
  const owner = signedRequests.ownerHeaders();
  const exported = await fetch(url, { headers: { Authorization: owner.Authorization } });
  assert.equal(exported.status, 200);
  const archive = (await exported.json()) as { format: string; documents: unknown[] };
  assert.equal(archive.format, 'codexia-work/v1');
  assert.deepEqual(archive.documents, []);
  const endpoint = `${apiServer.base}/api/v1/persistence/import`;
  const requestBody = JSON.stringify(archive);
  const bearer = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: signedRequests.mcpHeaders().Authorization,
      'Content-Type': 'application/json',
    },
    body: requestBody,
  });
  assert.equal(bearer.status, 403, 'Bearer read access must not create works');
  const forbiddenOrigin = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: owner.Authorization,
      Origin: 'https://other.example',
      'Content-Type': 'application/json',
    },
    body: requestBody,
  });
  assert.equal(forbiddenOrigin.status, 403, 'Author writes honor browser origin policy');
  const headers = { Authorization: owner.Authorization, Origin: apiServer.base, 'Content-Type': 'application/json' };
  const importResponse = await fetch(endpoint, { method: 'POST', headers, body: requestBody });
  assert.equal(importResponse.status, 201);
  const imported = (await importResponse.json()) as { project: { id: string }; replayed: boolean };
  assert.equal(imported.replayed, false);
  assert.notEqual(imported.project.id, native.project.id);
  const repeated = await fetch(endpoint, { method: 'POST', headers, body: requestBody });
  assert.equal(repeated.status, 201);
  const replay = (await repeated.json()) as { project: { id: string }; replayed: boolean };
  assert.equal(replay.replayed, true);
  assert.equal(replay.project.id, imported.project.id);
  const importedExport = await fetch(`${apiServer.base}/api/v1/persistence/projects/${imported.project.id}/archive`, {
    headers: { Authorization: owner.Authorization },
  });
  assert.equal(importedExport.status, 200);
  assert.equal(((await importedExport.json()) as { project: { title: string } }).project.title, native.project.title);
});

it('native actions use real PostgreSQL through direct and composed OAuth admission', async t => {
  const native = await nativeProject(t, 'Native action review');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-native-action-real-'));
  const cacheDir = await mkdtemp(resolve(tmpdir(), 'codexia-native-action-cache-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const client = createSignedRequestFixture();
  const settings = testClientSettings(native.project.id, client.introspectAccessToken);
  const standalone = await startCustomApi(native.store, staticDir, {
    persistence: native.persistence,
    runtime: actionBoundaryRuntime(cacheDir),
    ...settings,
  });
  t.after(standalone.close);
  const projectId = native.project.id as import('@codexia/persistence-contracts').ProjectId;
  const nodeId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeNodeId;
  const projectVersion = present(await native.persistence.read(reader => reader.getProject(projectId))).version;
  const payload = {
    projectVersion,
    idempotencyKey: 'action-real',
    operations: [
      {
        type: 'knowledge.node.save',
        command: {
          projectId,
          id: nodeId,
          type: 'person',
          name: 'Native action',
          attributes: {},
          status: 'confirmed',
          expectedVersion: null,
        },
      },
    ],
  };
  const headers = client.mcpHeaders();
  const actionPath = `/api/projects/${projectId}/actions/`;
  const response = await fetch(`${standalone.base + actionPath}core.knowledge.propose`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ input: payload }),
  });
  const result = (await response.json()) as ActionResult;
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error('Native proposal failed');
  const proposed = (result.data as { changeSet: import('@codexia/persistence-contracts').ChangeSet }).changeSet;
  assert.equal(proposed.authorId, 'mcp:codexia-mcp:owner');
  assert.equal(proposed.provenance.details.origin, 'external-agent');
  assert.equal(await native.persistence.read(reader => reader.getKnowledgeNode(projectId, nodeId)), undefined);
  const approvalPath = `/api/v1/persistence/projects/${projectId}/changesets/${proposed.id}`;
  const deniedApproval = await fetch(`${standalone.base + approvalPath}/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expectedVersion: proposed.version }),
  });
  assert.equal(deniedApproval.status, 403);
  assert.equal(((await deniedApproval.json()) as { code: string }).code, 'OAUTH_MCP_PERSISTENCE_DENIED');
  const ownerHeaders = client.ownerHeaders();
  const approval = await fetch(`${standalone.base + approvalPath}/approve`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ expectedVersion: proposed.version }),
  });
  assert.equal(approval.status, 200, await approval.text());
  const applied = await fetch(`${standalone.base + approvalPath}/apply`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ expectedVersion: proposed.version + 1 }),
  });
  assert.equal(applied.status, 200, await applied.text());
  const retry = await fetch(`${standalone.base + actionPath}core.knowledge.propose`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ input: payload }),
  });
  const replay = (await retry.json()) as ActionResult;
  assert.ok(replay.ok && (replay.data as { replayed: boolean }).replayed);
  const listed = await fetch(`${standalone.base + actionPath}core.knowledge.nodes.list`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ input: {} }),
  });
  const list = (await listed.json()) as ActionResult;
  assert.ok(list.ok && (list.data as { nodes: Array<{ id: string }> }).nodes.some(node => node.id === nodeId));
  const current = present(await native.persistence.read(reader => reader.getProject(projectId))).version;
  const nestedId = randomUUID();
  const nested = await fetch(`${standalone.base}/api/projects/${projectId}/modules/mcp/native-propose`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...payload,
      projectVersion: current,
      idempotencyKey: 'nested-real',
      operations: [{ ...payload.operations[0], command: { ...present(payload.operations[0]).command, id: nestedId } }],
    }),
  });
  const nestedResult = (await nested.json()) as ActionResult;
  assert.ok(nestedResult.ok, JSON.stringify(nestedResult));
  if (!nestedResult.ok) throw new Error('Nested proposal failed');
  const nestedChange = (nestedResult.data as { changeSet: import('@codexia/persistence-contracts').ChangeSet }).changeSet;
  assert.equal(nestedChange.authorId, 'mcp:codexia-mcp:owner');
  assert.equal(nestedChange.provenance.details.origin, 'external-agent');
  assert.equal(nestedChange.status, 'proposed');
});

it('excludes preserved module files from live resolution while retaining portable bytes', async t => {
  const { project, store, persistence } = await nativeProject(t, 'Preserved module files');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-preserved-module-files-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const archivePath = 'meta/scriptorium/modules/story/legacy/files/notes.md';
  const currentPath = 'meta/scriptorium/modules/story/legacy-notes.md';
  const archived = { content: 'Preserved author notes.\n', encoding: 'utf8' };
  const current = { content: 'Current module notes.\n', encoding: 'utf8' };
  await persistence.transaction(async tx => {
    for (const [key, value] of [
      [archivePath, archived],
      [currentPath, current],
    ] as const) {
      await tx.saveModuleRecord({ projectId: project.id, moduleId: 'core.artifacts', key, value, expectedVersion: null });
    }
  });
  const pinned = (await store.reader(project.id)).snapshot;
  const client = createSignedRequestFixture();
  const api = await startCustomApi(store, staticDir, {
    persistence,
    ...testClientSettings(project.id, client.introspectAccessToken),
  });
  t.after(api.close);
  for (const headers of [client.ownerHeaders(), client.mcpHeaders()]) {
    const resolvePath = async (path: string) => {
      const response = await fetch(`${api.base}/api/projects/${project.id}/actions/core.document.resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: { path }, snapshot: pinned }),
      });
      assert.equal(response.status, 200);
      const result = (await response.json()) as ActionResult<{ documentId: null; document: { path: string; content: string } | null }>;
      assert.ok(result.ok, JSON.stringify(result));
      assert.deepEqual(result.snapshot, pinned);
      return result.data;
    };
    assert.deepEqual(await resolvePath(archivePath), { documentId: null, document: null });
    assert.deepEqual(await resolvePath('meta/scriptorium/modules/story/missing.md'), { documentId: null, document: null });
    assert.equal((await resolvePath(currentPath)).document?.content, current.content);
  }
  const response = await fetch(`${api.base}/api/v1/persistence/projects/${project.id}/archive`, {
    headers: { Authorization: client.ownerHeaders().Authorization },
  });
  assert.equal(response.status, 200);
  const exported = (await response.json()) as { moduleRecords: Array<{ moduleId: string; key: string; value: unknown }> };
  assert.deepEqual(
    exported.moduleRecords.find(({ key }) => key === archivePath),
    {
      moduleId: 'core.artifacts',
      key: archivePath,
      value: archived,
    },
  );
});

it('restricts Publishing review payloads and legacy files to authenticated authors', async t => {
  const { project, store, persistence } = await nativeProject(t, 'Private Publishing review');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-publishing-review-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const projectId = project.id;
  const grantsPath = 'meta/scriptorium/modules/publishing/share-grants.jsonl';
  const episodesPath = 'meta/scriptorium/modules/publishing/episodes.yaml';
  const grantBody = '{"tokenHash":"fixture-private-digest","label":"Proofreader"}';
  const legacyProject = await persistence.read(reader => reader.getProject(projectId));
  assert.ok(legacyProject);
  const legacySnapshot = { projectId, projectVersion: legacyProject.version };
  await persistence.transaction(async tx => {
    await tx.saveModuleRecord({
      projectId,
      moduleId: 'core.authority.snapshots',
      key: `snapshot:${legacyProject.version}`,
      expectedVersion: null,
      value: {
        snapshot: legacySnapshot,
        project: legacyProject,
        documents: [],
        files: {
          [grantsPath]: { content: grantBody, encoding: 'utf8', revision: createHash('sha256').update(grantBody).digest('hex') },
        },
      } as unknown as JsonObject,
    });
    await tx.updateProject({ projectId, expectedVersion: legacyProject.version });
  });
  const snapshot = (await store.observe(projectId)).snapshot;
  const ordinaryId = randomUUID();
  const privateIds = [randomUUID(), randomUUID()] as const;
  for (const [id, privatePath] of [[ordinaryId], [privateIds[0], grantsPath], [privateIds[1], episodesPath]] as const) {
    const operation: ChangeOperation = {
      id: randomUUID(),
      projectId,
      baseProjectVersion: snapshot.projectVersion,
      generation: 0,
      effect: 'metadata',
      reads: [],
      message: 'Update fixture metadata',
      writes: [
        { path: 'meta/review-notes.md', revision: null, content: 'Public review notes' },
        ...(privatePath ? [{ path: privatePath, revision: null, content: 'Author draft' }] : []),
      ],
    };
    const proposal: ChangeProposal = { id, snapshot, operations: [operation], source: 'author' };
    if (privatePath) {
      const status: ProposalStatus = {
        proposal,
        state: 'proposed',
        approvedOperationIds: [],
        appliedOperationIds: [],
        applications: [],
        stale: false,
      };
      await persistence.transaction(tx =>
        tx.saveModuleRecord({
          projectId,
          moduleId: 'core.authority.proposals',
          key: `proposal:${id}`,
          expectedVersion: null,
          value: status as unknown as JsonObject,
        }),
      );
    } else {
      await store.propose(projectId, proposal);
    }
  }
  const native = await persistence.transaction(tx =>
    tx.createChangeSet({
      projectId,
      authorId: 'owner',
      idempotencyKey: 'private-publishing',
      operations: [
        {
          type: 'module.record.save',
          command: { projectId, moduleId: 'publishing', key: 'share-grants', expectedVersion: null, value: { version: 1, grants: [] } },
        },
      ],
      readSet: [{ resource: 'module_record', id: '["publishing","share-grants"]', expectedVersion: null }],
      writeSet: [{ resource: 'module_record', id: '["publishing","share-grants"]' }],
      provenance: { source: 'publishing.native', actorId: 'owner', details: { projectVersion: snapshot.projectVersion } },
    }),
  );
  const client = createSignedRequestFixture();
  const standalone = await startCustomApi(store, staticDir, {
    persistence,
    ...testClientSettings(projectId, client.introspectAccessToken),
  });
  t.after(standalone.close);
  const projectPath = `/api/projects/${projectId}`;
  const nativePath = `/api/v1/persistence/projects/${projectId}/changesets`;
  const readers: Array<{ name: string; base: string; headers: Record<string, string>; author: boolean; directPersistence: boolean }> = [
    { name: 'OAuth author', base: standalone.base, headers: client.ownerHeaders(), author: true, directPersistence: true },
    { name: 'OAuth MCP reader', base: standalone.base, headers: client.mcpHeaders(), author: false, directPersistence: false },
  ];
  for (const { name, base, headers, author, directPersistence } of readers) {
    await t.test(name, async () => {
      const invoke = async <Data>(action: string, input: unknown, selected?: SnapshotId): Promise<ActionResult<Data>> => {
        const url = `${base + projectPath}/actions/${action}`;
        const body = JSON.stringify({ input, snapshot: selected });
        const response = await fetch(url, { method: 'POST', headers, body });
        assert.equal(response.status, 200);
        return (await response.json()) as ActionResult<Data>;
      };
      // A browser does not attach Origin to these same-origin GET requests.
      const getHeaders = new Headers(headers);
      getHeaders.delete('origin');
      const expectedIds = (author ? [ordinaryId, ...privateIds] : [ordinaryId]).sort();
      for (const path of ['/proposals', '/review-queue']) {
        const response = await fetch(base + projectPath + path, { headers: getHeaders });
        assert.equal(response.status, 200);
        const { proposals } = (await response.json()) as { proposals: ProposalStatus[] };
        assert.deepEqual(proposals.map(status => status.proposal.id).sort(), expectedIds);
      }
      if (!author) {
        const globalQueue = await fetch(`${base}/api/review-queue`, { headers: getHeaders });
        assert.equal(globalQueue.status, 200);
        const queue = (await globalQueue.json()) as {
          unresolvedCount: number;
          items: Array<{ projectId: string; proposal: ProposalStatus }>;
        };
        assert.ok(queue.items.every(item => item.projectId === projectId));
        assert.deepEqual(queue.items.map(item => item.proposal.proposal.id).sort(), expectedIds);
        assert.equal(queue.unresolvedCount, expectedIds.length);
      }
      for (const id of [ordinaryId, ...privateIds]) {
        const response = await fetch(`${base + projectPath}/proposals/${id}`, { headers: getHeaders });
        assert.equal(response.status, author || id === ordinaryId ? 200 : 404);
        if (!author && id !== ordinaryId) assert.equal((await response.json()).code, 'PROPOSAL_NOT_FOUND');
      }
      const list = await invoke<{ proposals: ProposalStatus[] }>('core.proposals.list', {});
      assert.ok(list.ok, JSON.stringify(list));
      assert.deepEqual(list.data.proposals.map(({ proposal }) => proposal.id).sort(), expectedIds);
      const summaries = await invoke<{
        change_sets: Array<{ change_set_id: string; reference_kind: string }>;
        next_cursor?: Record<string, unknown>;
      }>('core.reviews.list', { limit: 100 });
      assert.ok(summaries.ok, JSON.stringify(summaries));
      assert.deepEqual(
        summaries.data.change_sets.map(row => row.change_set_id).sort(),
        (author ? [...expectedIds, native.changeSet.id] : expectedIds).sort(),
      );
      assert.equal(JSON.stringify(summaries.data).includes(grantBody), false, 'summary never contains private payload');
      const reviewDetail = await invoke('core.reviews.get', { id: privateIds[0], authority: 'core-proposal' });
      const nativeReviewDetail = await invoke('core.reviews.get', { id: native.changeSet.id, authority: 'native-change-set' });
      if (author) {
        assert.ok(reviewDetail.ok);
        assert.ok(nativeReviewDetail.ok);
      } else {
        assert.ok(!reviewDetail.ok && reviewDetail.error.code === 'NOT_FOUND');
        assert.ok(!nativeReviewDetail.ok && nativeReviewDetail.error.code === 'NOT_FOUND');
      }
      const firstReview = await invoke<{ next_cursor?: Record<string, unknown> }>('core.reviews.list', { limit: 1 });
      assert.ok(firstReview.ok);
      if (firstReview.data.next_cursor) {
        const wrongProject = await invoke('core.reviews.list', {
          limit: 1,
          cursor: { ...firstReview.data.next_cursor, projectId: randomUUID() },
        });
        assert.ok(!wrongProject.ok && wrongProject.error.code === 'INVALID_CURSOR');
      }
      const detail = await invoke<{ proposal: ProposalStatus }>('core.proposals.get', { proposalId: privateIds[0] });
      if (author) assert.ok(detail.ok && detail.data.proposal.proposal.id === privateIds[0], JSON.stringify(detail));
      else assert.ok(!detail.ok && detail.error.code === 'PROPOSAL_NOT_FOUND', JSON.stringify(detail));

      const resolved = await invoke<{ documentId: null; document: { path: string; content: string } | null }>(
        'core.document.resolve',
        { path: grantsPath },
        legacySnapshot,
      );
      assert.ok(resolved.ok, JSON.stringify(resolved));
      assert.equal(resolved.data.documentId, null);
      if (author) assert.equal(resolved.data.document?.content, grantBody);
      else assert.equal(resolved.data.document, null);

      const nativeDetail = await invoke<{ changeSet: { id: string } } | null>('core.changeset.get', { changeSetId: native.changeSet.id });
      assert.ok(nativeDetail.ok, JSON.stringify(nativeDetail));
      assert.equal(nativeDetail.data?.changeSet.id, author ? native.changeSet.id : undefined);
      if (directPersistence) {
        const response = await fetch(`${base + nativePath}/${native.changeSet.id}`, { headers: getHeaders });
        assert.equal(response.status, author ? 200 : 404);
      }
    });
  }
  const sourceId = `legacy:${'a'.repeat(140)}`;
  const coreId = coreProposalIdForChangeSet(sourceId);
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId,
      moduleId: 'core.authority.proposals',
      key: `proposal:${coreId}`,
      expectedVersion: null,
      value: {
        proposal: { id: coreId, snapshot: { ...snapshot }, operations: [], source: 'mcp' },
        state: 'proposed',
        payloadComplete: false,
        operationIds: ['op-one'],
        approvedOperationIds: [],
        applications: [],
        appliedOperationIds: [],
        stale: false,
      },
    }),
  );
  const missingSource = await fetch(`${standalone.base + projectPath}/actions/core.reviews.get`, {
    method: 'POST',
    headers: client.mcpHeaders(),
    body: JSON.stringify({ input: { id: sourceId } }),
  });
  const unavailable = (await missingSource.json()) as ActionResult<{ proposal: ProposalStatus }>;
  assert.ok(
    unavailable.ok && unavailable.data.proposal.payloadComplete === false && unavailable.data.proposal.proposal.id === coreId,
    JSON.stringify(unavailable),
  );
});

it('binds Publishing record ports to the requested snapshot and authenticated author', async t => {
  const { project, store, persistence } = await nativeProject(t, 'Publishing port');
  const directory = await mkdtemp(resolve(tmpdir(), 'codexia-publishing-port-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = 'share-grants';
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: project.id,
      moduleId: 'publishing',
      key,
      value: { version: 1, grants: [] },
      expectedVersion: null,
    }),
  );
  const pinned = (await store.reader(project.id)).snapshot;
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: project.id,
      moduleId: 'publishing',
      key,
      value: { version: 1, grants: [] },
      expectedVersion: 1,
    }),
  );

  const fixtureRuntime = () => {
    const manifest: ModuleManifest = {
      id: 'publishing',
      version: '0.1.0',
      contractVersion: 1,
      dependencies: [],
      provides: [],
      requires: [],
      statePaths: [],
      locality: 'local',
    };
    const schema: ValueSchema = { parse: value => value };
    const definition: ModuleDefinition = {
      manifest,
      ui: [],
      actions: [
        {
          id: 'publishing.fixture-read',
          effect: 'read',
          inputSchema: schema,
          outputSchema: schema,
          async invoke(input, context) {
            const record = await context.readOwnModuleRecord?.((input as { key: string }).key);
            return { ok: true, snapshot: context.reader.snapshot, data: { version: record?.version ?? null } };
          },
        },
        {
          id: 'publishing.fixture-propose',
          effect: 'propose',
          inputSchema: schema,
          outputSchema: schema,
          async invoke(_input, context) {
            const changeSet = await context.proposeOwnModuleRecord?.({
              key,
              value: { version: 1, grants: [] },
              expectedVersion: 2,
              idempotencyKey: randomUUID(),
            });
            return { ok: true, snapshot: context.reader.snapshot, data: { changeSet: changeSet ?? null } };
          },
        },
      ],
      http: [
        {
          id: 'fixture-public',
          path: 'fixture-public',
          methods: ['GET'],
          access: 'public',
          effect: 'read',
          async handle(_request, context) {
            const record = await context.readOwnModuleRecord?.(key);
            return Response.json({ version: record?.version ?? null, write: Boolean(context.proposeOwnModuleRecord) });
          },
        },
      ],
      async dispose() {},
    };
    return new ModuleRuntime({
      manifests: [withHttpDescriptors(manifest, definition)],
      enabled: ['publishing'],
      loaders: { publishing: async () => definition },
      cacheDirectory: directory,
    });
  };
  const client = createSignedRequestFixture();
  const standalone = await startCustomApi(store, directory, {
    persistence,
    runtime: fixtureRuntime(),
    ...testClientSettings(project.id, client.introspectAccessToken),
  });
  t.after(standalone.close);
  const base = `/api/projects/${project.id}`;
  const actionUrl = (origin: string, action: string) => `${origin + base}/actions/publishing.fixture-${action}`;
  const body = (input: unknown = {}, snapshot?: SnapshotId) => JSON.stringify({ input, snapshot });
  const invoke = async (origin: string, action: string, headers: Record<string, string>, input?: unknown, snapshot?: SnapshotId) => {
    const response = await fetch(actionUrl(origin, action), { method: 'POST', headers, body: body(input, snapshot) });
    assert.equal(response.status, 200);
    return (await response.json()) as ActionResult;
  };
  const owner = client.ownerHeaders();
  const admitted = await invoke(standalone.base, 'read', owner, { key }, pinned);
  assert.ok(admitted.ok, JSON.stringify(admitted));
  assert.deepEqual(admitted.data, { version: 1 });
  const current = await invoke(standalone.base, 'read', owner, { key });
  assert.ok(current.ok, JSON.stringify(current));
  assert.deepEqual(current.data, { version: 2 });
  const unknown = await invoke(standalone.base, 'read', owner, { key: 'not-a-publishing-record' });
  assert.equal(unknown.ok, false);
  const external = await invoke(standalone.base, 'read', client.mcpHeaders(), { key });
  assert.equal(external.ok, false);

  const anon = await fetch(`${standalone.base}/api/public/projects/${project.id}/modules/publishing/fixture-public`);
  assert.equal(anon.status, 200);
  assert.deepEqual(await anon.json(), { version: 2, write: false });
  const proposed = (await invoke(standalone.base, 'propose', owner)) as ActionResult<{ changeSet: { id: string; projectId: string } }>;
  assert.ok(proposed.ok, JSON.stringify(proposed));
  assert.equal(proposed.data.changeSet?.projectId, project.id);
  const changeSet = await persistence.read(reader => reader.getChangeSet(project.id, proposed.data.changeSet.id as ChangeSetId));
  assert.equal(changeSet?.authorId, 'owner');
  assert.equal(changeSet?.status, 'proposed');
  assert.equal((await persistence.read(reader => reader.getModuleRecord(project.id, 'publishing', key)))?.version, 2);
  const mcpWrite = await invoke(standalone.base, 'propose', client.mcpHeaders());
  assert.ok(!mcpWrite.ok || (mcpWrite.data as { changeSet: unknown }).changeSet === null);
  assert.equal((await persistence.read(reader => reader.listChangeSets(project.id, 20))).length, 1);
});

it('reorders hierarchy only by approving a version-bound native ChangeSet', async t => {
  const native = await nativeProject(t, 'Native hierarchy reorder');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-native-reorder-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const client = createSignedRequestFixture();
  const settings = testClientSettings(native.project.id, client.introspectAccessToken);
  const instance = await startCustomApi(native.store, staticDir, { persistence: native.persistence, ...settings });
  t.after(instance.close);
  const projectId = native.project.id;
  const [first, second] = await native.persistence.transaction(async tx => {
    const seed = (title: string, orderKey: string) =>
      tx.createDocument({
        projectId,
        kind: 'volume',
        title,
        orderKey,
        markdown: '',
        authorId: 'owner',
        idempotencyKey: randomUUID(),
      });
    return [await seed('First', '1'), await seed('Second', '2')];
  });
  const snapshot = (await native.store.observe(projectId)).snapshot;
  const authorHeaders = client.ownerHeaders();
  const bearerHeaders = { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' };
  const actionPath = `/api/projects/${projectId}/actions/core.hierarchy.reorder`;
  const nativePath = `/api/v1/persistence/projects/${projectId}`;
  const readOrder = () =>
    native.persistence.read(async reader => (await reader.listDocuments(projectId, null)).map(document => document.id));
  const input = { kind: 'volume', orderedIds: [second.document.id, first.document.id], idempotencyKey: randomUUID() };
  const post = (path: string, body: unknown, headers: Record<string, string> = authorHeaders) =>
    fetch(instance.base + path, { method: 'POST', headers, body: JSON.stringify(body) });

  const response = await post(actionPath, { input, snapshot });
  assert.equal(response.status, 200);
  const result = (await response.json()) as ActionResult<ChangeSetResult>;
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.snapshot, snapshot);
  const { changeSet, replayed } = result.data;
  assert.equal(replayed, false);
  assert.equal(changeSet.status, 'proposed');
  assert.equal(changeSet.authorId, 'owner');
  assert.deepEqual(
    changeSet.operations.map(({ type }) => type),
    ['document.update', 'document.update'],
  );
  assert.deepEqual(await readOrder(), [first.document.id, second.document.id]);

  const replayResponse = await post(actionPath, { input, snapshot });
  const replay = (await replayResponse.json()) as ActionResult<ChangeSetResult>;
  assert.ok(replay.ok && replay.data.replayed);
  assert.equal(replay.data.changeSet.id, changeSet.id);

  const review = await fetch(`${instance.base + nativePath}/review-feed`, { headers: authorHeaders });
  assert.equal(review.status, 200);
  const { items } = (await review.json()) as { items: Awaited<ReturnType<CoreStore['listAuthorReviews']>> };
  assert.ok(items.some(item => item.kind === 'native-change-set' && item.changeSet.id === changeSet.id));

  const changeSetPath = `${nativePath}/changesets/${changeSet.id}`;
  const unauthorized = await post(actionPath, { input: { ...input, idempotencyKey: randomUUID() }, snapshot }, bearerHeaders);
  assert.equal(unauthorized.status, 401);
  const unapproved = await post(`${changeSetPath}/apply`, { expectedVersion: changeSet.version });
  assert.equal(unapproved.status, 409);
  assert.deepEqual(await readOrder(), [first.document.id, second.document.id]);
  const approval = await post(`${changeSetPath}/approve`, { expectedVersion: changeSet.version });
  assert.equal(approval.status, 200, await approval.text());
  const applied = await post(`${changeSetPath}/apply`, { expectedVersion: changeSet.version + 1 });
  assert.equal(applied.status, 200, await applied.text());
  assert.deepEqual(await readOrder(), [second.document.id, first.document.id]);
  const appliedReplay = await post(actionPath, { input, snapshot });
  const appliedResult = (await appliedReplay.json()) as ActionResult<ChangeSetResult>;
  assert.ok(appliedResult.ok && appliedResult.data.replayed);
  assert.equal(appliedResult.data.changeSet.id, changeSet.id);
  assert.equal(appliedResult.data.changeSet.status, 'applied');
});

it('resolves the canonical document ID for a mapped manuscript at the requested pin', async t => {
  const { project, store, persistence } = await nativeProject(t, 'Mapped manuscript navigation');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-mapped-manuscript-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const before = (await store.reader(project.id)).snapshot;
  const logicalId = 'search-opening';
  const path = `manuscript/first-volume/first-chapter/${logicalId}.md`;
  const manuscript = 'Harbor opening for Search.';
  for (const input of [
    { kind: 'volume', id: 'first-volume', title: 'Volume' },
    { kind: 'chapter', id: 'first-chapter', title: 'Chapter', volumeId: 'first-volume' },
    {
      kind: 'scene',
      id: logicalId,
      title: 'Mapped opening',
      volumeId: 'first-volume',
      chapterId: 'first-chapter',
      manuscriptBody: manuscript,
    },
  ] as const) {
    const { snapshot } = await store.observe(project.id);
    const { changeSet } = await store.proposeHierarchyCreate(project.id, input, {
      projectVersion: snapshot.projectVersion,
      actorId: 'owner',
      idempotencyKey: randomUUID(),
    });
    const approved = await persistence.transaction(tx =>
      tx.approveChangeSet({
        projectId: project.id,
        changeSetId: changeSet.id,
        expectedVersion: changeSet.version,
        approvedBy: 'owner',
      }),
    );
    await persistence.transaction(tx =>
      tx.applyChangeSet({
        projectId: project.id,
        changeSetId: approved.id,
        expectedVersion: approved.version,
      }),
    );
  }
  const pinned = (await store.reader(project.id)).snapshot;
  const documents = await persistence.read(reader => reader.listDocuments(project.id));
  const document = documents.find(item => item.kind === 'scene');
  assert.ok(document && document.id !== logicalId);
  assert.equal((await store.searchSnapshot(project.id, manuscript, 5, pinned)).results[0]?.filePath, path);

  const client = createSignedRequestFixture();
  const api = await startCustomApi(store, staticDir, {
    persistence,
    ...testClientSettings(project.id, client.introspectAccessToken),
  });
  t.after(api.close);
  const resolvePath = async (snapshot: SnapshotId) => {
    const response = await fetch(`${api.base}/api/projects/${project.id}/actions/core.document.resolve`, {
      method: 'POST',
      headers: client.ownerHeaders(),
      body: JSON.stringify({ input: { path }, snapshot }),
    });
    assert.equal(response.status, 200);
    return await response.json();
  };
  assert.deepEqual(await resolvePath(pinned), { ok: true, snapshot: pinned, data: { documentId: document.id } });
  assert.deepEqual(await resolvePath(before), { ok: true, snapshot: before, data: { documentId: null, document: null } });
});

it('replays native hierarchy creation and deletion through authenticated PostgreSQL HTTP', async t => {
  const native = await nativeProject(t, 'Core proposal action replay');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-core-action-replay-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const client = createSignedRequestFixture();
  const settings = testClientSettings(native.project.id, client.introspectAccessToken);
  const apiServer = await startCustomApi(native.store, staticDir, { persistence: native.persistence, ...settings });
  t.after(apiServer.close);
  const projectId = native.project.id;
  const staleSnapshot = (await native.store.reader(projectId)).snapshot;

  await native.persistence.transaction(tx =>
    tx.createDocument({
      projectId,
      kind: 'volume',
      title: 'Existing volume',
      orderKey: '1',
      markdown: '',
      authorId: 'owner',
      idempotencyKey: randomUUID(),
    }),
  );

  const headers = client.ownerHeaders();
  const invoke = async <Data = unknown>(
    actionId: string,
    input: unknown,
    snapshot?: SnapshotId,
    credentials = headers,
  ): Promise<ActionResult<Data>> => {
    const response = await fetch(`${apiServer.base}/api/projects/${projectId}/actions/${actionId}`, {
      method: 'POST',
      headers: credentials,
      body: JSON.stringify({ input, snapshot }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as ActionResult<Data>;
  };
  const nativePath = `/api/v1/persistence/projects/${projectId}`;
  const postDecision = (id: string, decision: 'approve' | 'apply', expectedVersion: number, credentials = headers) =>
    fetch(`${apiServer.base}${nativePath}/changesets/${id}/${decision}`, {
      method: 'POST',
      headers: credentials,
      body: JSON.stringify({ expectedVersion }),
    });
  const apply = async (id: string, version: number) => {
    const response = await postDecision(id, 'apply', version);
    assert.equal(response.status, 200);
    return (await response.json()) as ChangeSetApplicationResult;
  };

  const readDocuments = () => native.persistence.read(reader => reader.listDocuments(projectId));
  const createAction = 'core.hierarchy.create';
  const createSnapshot = (await native.store.observe(projectId)).snapshot;
  const createInput = { kind: 'volume', id: 'retry-volume', title: 'Retry volume', idempotencyKey: randomUUID() };
  const proposeCreation = (input = createInput, snapshot?: SnapshotId) => invoke<ChangeSetResult>(createAction, input, snapshot);
  const legacyCreate = await invoke(createAction, { ...createInput, proposalId: randomUUID() }, createSnapshot);
  assert.ok(!legacyCreate.ok && legacyCreate.error.code === 'invalid_action_input', JSON.stringify(legacyCreate));
  const staleCreate = await proposeCreation(createInput, staleSnapshot);
  assert.ok(!staleCreate.ok && staleCreate.error.code === 'conflict', JSON.stringify(staleCreate));
  const [creation, concurrent] = await Promise.all([
    proposeCreation(createInput, createSnapshot),
    proposeCreation(createInput, createSnapshot),
  ]);
  assert.ok(creation.ok && concurrent.ok, JSON.stringify({ creation, concurrent }));
  assert.deepEqual(creation.snapshot, createSnapshot);
  assert.deepEqual(concurrent.data.changeSet, creation.data.changeSet);
  assert.deepEqual([creation.data.replayed, concurrent.data.replayed].sort(), [false, true]);
  const createSet = creation.data.changeSet;
  assert.equal(createSet.status, 'proposed');
  assert.deepEqual(
    createSet.operations.map(operation => operation.type),
    ['document.create'],
  );

  const changedCreate = await proposeCreation({ ...createInput, title: 'Different title' }, createSnapshot);
  assert.ok(!changedCreate.ok && changedCreate.error.code === 'idempotency_conflict', JSON.stringify(changedCreate));
  assert.equal((await postDecision(createSet.id, 'apply', createSet.version)).status, 409);
  assert.equal((await postDecision(createSet.id, 'approve', createSet.version)).status, 200);
  assert.ok(!(await readDocuments()).some(document => document.title === createInput.title));
  const createdReceipt = await apply(createSet.id, createSet.version + 1);
  assert.equal(createdReceipt.changeSet.status, 'applied');
  assert.deepEqual(await apply(createSet.id, createSet.version + 1), { ...createdReceipt, replayed: true });
  const repinnedCreate = await proposeCreation();
  assert.ok(repinnedCreate.ok && repinnedCreate.data.replayed, JSON.stringify(repinnedCreate));
  assert.notDeepEqual(repinnedCreate.snapshot, createSnapshot);
  assert.deepEqual(repinnedCreate.data.changeSet, createdReceipt.changeSet);
  const committed = (await readDocuments()).find(document => document.title === createInput.title);
  assert.ok(committed, 'the newly created volume must exist before testing deletion');
  const deleteSnapshot = (await native.store.observe(projectId)).snapshot;
  const deleteInput = { target: { kind: 'volume', id: committed.id }, idempotencyKey: randomUUID() };
  const external = client.mcpHeaders();
  const deleteAction = 'core.hierarchy.delete';
  const proposeDeletion = (input = deleteInput) => invoke<ChangeSetResult>(deleteAction, input, deleteSnapshot, external);

  const rejectedAlias = await invoke(deleteAction, { ...deleteInput, proposalId: randomUUID() }, deleteSnapshot, external);
  assert.ok(!rejectedAlias.ok && rejectedAlias.error.code === 'invalid_action_input', JSON.stringify(rejectedAlias));
  const denied = await fetch(`${apiServer.base}/api/projects/${projectId}/actions/${deleteAction}`, {
    method: 'POST',
    headers: client.mcpHeaders('mcp:read'),
    body: JSON.stringify({ input: deleteInput, snapshot: deleteSnapshot }),
  });
  assert.equal(denied.status, 403);
  assert.equal(((await denied.json()) as { code: string }).code, 'OAUTH_MCP_SCOPE_REQUIRED');

  const proposed = await proposeDeletion();
  assert.ok(proposed.ok, JSON.stringify(proposed));
  assert.deepEqual(proposed.snapshot, deleteSnapshot);
  const { changeSet, replayed } = proposed.data;
  assert.equal(replayed, false);
  assert.equal(changeSet.status, 'proposed');
  assert.equal(changeSet.provenance.details.origin, 'external-agent');
  const retry = await proposeDeletion();
  assert.ok(retry.ok && retry.data.replayed);
  assert.deepEqual(retry.data.changeSet, changeSet);

  const review = await fetch(`${apiServer.base + nativePath}/review-feed`, { headers });
  assert.equal(review.status, 200);
  const { items } = (await review.json()) as { items: Awaited<ReturnType<CoreStore['listAuthorReviews']>> };
  assert.ok(items.some(item => item.kind === 'native-change-set' && item.changeSet.id === changeSet.id));
  assert.equal((await postDecision(changeSet.id, 'approve', changeSet.version, external)).status, 403);
  assert.equal((await postDecision(changeSet.id, 'apply', changeSet.version)).status, 409);
  const approval = await postDecision(changeSet.id, 'approve', changeSet.version);
  assert.equal(approval.status, 200, await approval.text());
  assert.ok((await readDocuments()).some(document => document.id === committed.id));
  const receipt = await apply(changeSet.id, changeSet.version + 1);
  assert.equal(receipt.changeSet.status, 'applied');
  assert.ok(!(await readDocuments()).some(document => document.id === committed.id));
  assert.deepEqual(await apply(changeSet.id, changeSet.version + 1), { ...receipt, replayed: true });
  const afterApply = await proposeDeletion();
  assert.ok(afterApply.ok && afterApply.data.replayed);
  assert.deepEqual(afterApply.data.changeSet, receipt.changeSet);
});

it('restores a manuscript revision only through an approved native ChangeSet and replays its receipt', async t => {
  const native = await nativeProject(t, 'Native manuscript restoration');
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-native-restore-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const projectId = native.project.id;
  const client = createSignedRequestFixture();
  const settings = testClientSettings(projectId, client.introspectAccessToken);
  const instance = await startCustomApi(native.store, staticDir, { persistence: native.persistence, ...settings });
  t.after(instance.close);

  const originalText = 'The original manuscript.';
  const currentText = 'The current manuscript.';
  const { document, revision: original } = await native.persistence.transaction(tx =>
    tx.createDocument({
      projectId,
      kind: 'scene',
      title: 'The manuscript',
      orderKey: '1',
      markdown: originalText,
      authorId: 'owner',
      idempotencyKey: randomUUID(),
    }),
  );
  const replace = async (base: typeof original, markdown: string) =>
    (
      await native.persistence.transaction(tx =>
        tx.saveDocument({
          projectId,
          documentId: document.id,
          baseRevisionId: base.id,
          changes: [{ fromUtf16: 0, toUtf16: base.markdown.length, insert: markdown }],
          resultingSha256: createHash('sha256').update(markdown).digest('hex'),
          authorId: 'owner',
          clientId: 'restore-test',
          idempotencyKey: randomUUID(),
        }),
      )
    ).revision;
  const intermediate = await replace(original, 'An intermediate revision.');
  const repeated = await replace(intermediate, originalText);
  const earlierSnapshot = (await native.store.reader(projectId)).snapshot;
  const current = await replace(repeated, currentText);
  const snapshot = (await native.store.observe(projectId)).snapshot;
  const author = client.ownerHeaders();
  const external = client.mcpHeaders();
  const actionPath = `/api/projects/${projectId}/actions/core.operation.restore`;
  const nativePath = `/api/v1/persistence/projects/${projectId}`;
  const post = (path: string, body: unknown, headers = author) =>
    fetch(instance.base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const input = { documentId: document.id, baseRevisionId: current.id, sourceRevisionId: original.id, idempotencyKey: randomUUID() };
  const propose = async (payload: unknown, selected: SnapshotId | null = snapshot) => {
    const response = await post(actionPath, { input: payload, ...(selected ? { snapshot: selected } : {}) }, external);
    assert.equal(response.status, 200);
    return (await response.json()) as ActionResult<ChangeSetResult>;
  };
  const readHead = () =>
    native.persistence.read(async reader => {
      const head = (await reader.getDocument(projectId, document.id))?.headRevisionId;
      return head && (await reader.getRevision(projectId, document.id, head));
    });

  const readOnly = await post(actionPath, { input, snapshot }, client.mcpHeaders('mcp:read'));
  assert.equal(readOnly.status, 403);
  const stale = await propose({ ...input, baseRevisionId: repeated.id, idempotencyKey: randomUUID() });
  assert.ok(!stale.ok && stale.error.code === 'revision_conflict', JSON.stringify(stale));

  const future = await propose(input, earlierSnapshot);
  assert.ok(!future.ok && future.error.code === 'revision_conflict', JSON.stringify(future));

  const result = await propose(input, null);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.snapshot, snapshot);
  const { changeSet, replayed } = result.data;
  assert.equal(replayed, false);
  assert.equal(changeSet.status, 'proposed');
  assert.equal(changeSet.authorId, 'mcp:codexia-mcp:owner');
  assert.equal(changeSet.provenance.details.origin, 'external-agent');
  const [operation] = changeSet.operations;
  assert.equal(changeSet.operations.length, 1);
  assert.ok(operation?.type === 'document.restore');
  assert.equal(operation.command.baseRevisionId, current.id);
  assert.equal(operation.command.sourceRevisionId, original.id);
  assert.equal((await readHead())?.markdown, currentText);

  const retry = await propose(input);
  assert.ok(retry.ok && retry.data.replayed);
  assert.deepEqual(retry.data.changeSet, changeSet);
  const equivalent = await propose({ ...input, sourceRevisionId: repeated.id });
  assert.ok(!equivalent.ok && equivalent.error.code === 'idempotency_conflict', JSON.stringify(equivalent));
  const invalid = await propose({ sceneId: document.id, snapshotId: original.id, proposalId: randomUUID() });
  assert.ok(!invalid.ok && invalid.error.code === 'invalid_action_input', JSON.stringify(invalid));

  const changeSetPath = `${nativePath}/changesets/${changeSet.id}`;
  const review = await fetch(`${instance.base + nativePath}/review-feed`, { headers: author });
  assert.equal(review.status, 200);
  const { items } = (await review.json()) as { items: Awaited<ReturnType<CoreStore['listAuthorReviews']>> };
  assert.ok(items.some(item => item.kind === 'native-change-set' && item.changeSet.id === changeSet.id));
  const approvalBody = { expectedVersion: changeSet.version };
  assert.equal((await post(`${changeSetPath}/approve`, approvalBody, external)).status, 403);
  assert.equal((await post(`${changeSetPath}/apply`, approvalBody)).status, 409);
  assert.equal((await readHead())?.id, current.id);

  const approval = await post(`${changeSetPath}/approve`, approvalBody);
  assert.equal(approval.status, 200, await approval.text());
  assert.equal((await readHead())?.id, current.id);
  const apply = async () => {
    const response = await post(`${changeSetPath}/apply`, { expectedVersion: changeSet.version + 1 });
    assert.equal(response.status, 200);
    return (await response.json()) as ChangeSetApplicationResult;
  };
  const receipt = await apply();
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.changeSet.status, 'applied');
  const restored = await readHead();
  assert.ok(restored);
  assert.equal(restored.markdown, originalText);
  assert.notEqual(restored.id, original.id);
  assert.equal(restored.parentRevisionId, current.id);
  const [restoredResult] = receipt.results;
  assert.ok(restoredResult && 'revision' in restoredResult);
  assert.equal(restoredResult.revision.id, restored.id);
  assert.deepEqual(await apply(), { ...receipt, replayed: true });
  assert.equal((await readHead())?.id, restored.id);
  const afterApply = await propose(input);
  assert.ok(afterApply.ok && afterApply.data.replayed);
  assert.deepEqual(afterApply.data.changeSet, receipt.changeSet);
  assert.deepEqual(await propose(input, null), {
    ok: true,
    snapshot: (await native.store.observe(projectId)).snapshot,
    data: { changeSet: receipt.changeSet, replayed: true },
  });
});

it('[TEST-MCPV-006-005] does not activate the MCP module for a request cancelled during admission', { timeout: 30_000 }, async t => {
  const staticDir = await mkdtemp(resolve(tmpdir(), 'codexia-cancel-mcp-admission-'));
  t.after(() => rm(staticDir, { recursive: true, force: true }));
  const client = createSignedRequestFixture();
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => {
    markStarted = resolve;
  });
  let allowAdmission!: () => void;
  const admissionGate = new Promise<void>(resolve => {
    allowAdmission = resolve;
  });
  const cancelledHeaders = client.mcpHeaders();
  const runtime = actionBoundaryRuntime(staticDir);
  const activate = runtime.activate.bind(runtime);
  let activations = 0;
  runtime.activate = async moduleId => {
    activations += 1;
    return activate(moduleId);
  };
  const settings = testClientSettings('project-1', async token => {
    if (`Bearer ${token}` === cancelledHeaders.Authorization) {
      markStarted();
      await admissionGate;
    }
    return client.introspectAccessToken(token);
  });
  const api = await startCustomApi(makeSnapshotStore().store, staticDir, { ...settings, runtime });
  t.after(async () => {
    allowAdmission();
    await api.close();
  });
  const disconnected = new Promise<void>(resolve => {
    api.server.once('connection', socket => socket.once('close', resolve));
  });
  const cancelled = httpRequest(`${api.base}/mcp`, { headers: { ...cancelledHeaders, Host: new URL(TEST_ISSUER).host } });
  cancelled.on('error', () => {});
  cancelled.end();
  await started;
  cancelled.destroy();
  await disconnected;
  allowAdmission();

  const response = await fetchWithHost(`${api.base}/mcp`, { headers: client.mcpHeaders() }, new URL(TEST_ISSUER).host);
  assert.equal(response.status, 200);
  await response.body?.cancel();
  assert.equal(activations, 2, 'only the connected request activates the module and its HTTP contribution');
});

it('standalone startup rejects retired credentials without connecting to PostgreSQL', () => {
  const server = new URL('./server.js', import.meta.url);
  for (const [settings, expectedError] of [
    [{ CODEXIA_AUTH_MODE: 'token' }, /CODEXIA_AUTH_MODE must be better-auth/u],
    [{ CODEXIA_AUTH_TOKEN: 'retired-fixture-value' }, /Standalone authentication supports only Better Auth settings/u],
    [{ CODEXIA_BROWSER_AUTH: 'cloudflare-access' }, /Standalone authentication supports only Better Auth settings/u],
    [{ CODEXIA_OIDC_ISSUER: 'https://idp.example.test' }, /Standalone authentication supports only Better Auth settings/u],
    [{ CODEXIA_OIDC_CLIENT_ID: 'codexia' }, /Standalone authentication supports only Better Auth settings/u],
    [{ CODEXIA_OIDC_CLIENT_SECRET: 'retired-fixture-value' }, /Standalone authentication supports only Better Auth settings/u],
    [{}, /Standalone Better Auth requires AUTH_DATABASE_URL/u],
  ] as const) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { start } from "${server.href}"; await start()`], {
      env: { ...settings },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, expectedError);
  }
});
