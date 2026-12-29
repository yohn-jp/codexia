import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createNodeServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { delegationPreset } from '@codexia/contracts';
import { createServer } from '../../packages/api/dist/server.js';
import { createPostgresSpeakerState } from '../../packages/api/dist/speaker-state-store.js';
import { CoreStore } from '../../packages/core/dist/index.js';
import { ModuleRuntime } from '../../packages/module-runtime/dist/index.js';
import {
  createHostDatabasePool,
  createPostgresPersistence,
  initializeFreshPostgresSchema,
} from '../../packages/persistence-postgres/dist/index.js';
import { startPublicHostForwarder } from '../helpers/public-host-forwarder.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const moduleRequire = createRequire(resolve(root, 'modules/mcp/package.json'));
const { Client, StreamableHTTPClientTransport } = await import(moduleRequire.resolve('@modelcontextprotocol/client'));
const apiRequire = createRequire(resolve(root, 'packages/api/package.json'));
const { default: Ajv2020 } = await import(apiRequire.resolve('ajv/dist/2020.js'));

const NATIVE_TOOL_NAMES = [
  'list_knowledge_nodes',
  'get_knowledge_node',
  'get_evidence',
  'list_document_evidence',
  'list_node_evidence',
  'get_assertion',
  'list_assertion_evidence',
  'propose_knowledge',
  'list_change_sets',
  'get_change_set',
  'preview_knowledge_merge',
  'propose_knowledge_merge',
];
const READY_MODULES = (process.env.CODEXIA_MCP_ACCEPTANCE_MODULES ?? 'story,search,nlp,diagnostics,semantic,speaker,publishing,mcp')
  .split(',')
  .map(id => id.trim())
  .filter(Boolean);
const DATABASE_URL = process.env.CODEXIA_TEST_DATABASE_URL ?? process.env.CODEXIA_DATABASE_URL;
if (!DATABASE_URL) throw new Error('CODEXIA_TEST_DATABASE_URL must name a disposable PostgreSQL database for MCP acceptance');
const FIXTURE_ISSUER = 'https://mcp-acceptance.codexia.test/api/auth';
const FIXTURE_RESOURCE = 'https://mcp-acceptance.codexia.test/mcp';
const FIXTURE_AUTHORITY = new URL(FIXTURE_RESOURCE).host;
const FIXTURE_API_RESOURCE = 'https://mcp-acceptance.codexia.test/api';
const FIXTURE_SUBJECT = 'owner';
const IOS_CLIENT = 'acceptance-ios';
const MCP_CLIENT = 'acceptance-mcp';
const OTHER_MCP_CLIENT = 'acceptance-mcp-other';

function createOpaqueRequests() {
  const claims = new Map();
  return {
    issue(clientId, scope, { expired = false, ttlSeconds = 300 } = {}) {
      const token = randomUUID();
      claims.set(token, {
        active: true,
        iss: FIXTURE_ISSUER,
        aud: clientId === IOS_CLIENT ? FIXTURE_API_RESOURCE : FIXTURE_RESOURCE,
        sub: FIXTURE_SUBJECT,
        client_id: clientId,
        exp: Math.floor(Date.now() / 1000) + (expired ? -30 : ttlSeconds),
        scope,
        token_type: 'Bearer',
      });
      return token;
    },
    introspect: async token => claims.get(token) ?? { active: false },
    revoke: token => claims.delete(token),
  };
}

function clientAdmission(projectIds, introspectAccessToken, otherClientProjectIds = []) {
  const verifier = {
    issuer: FIXTURE_ISSUER,
    ownerSubject: FIXTURE_SUBJECT,
    introspectAccessToken,
  };
  return {
    betterAuth: { issuer: FIXTURE_ISSUER, audience: FIXTURE_API_RESOURCE, mcpResource: FIXTURE_RESOURCE },
    oauthOwner: { ...verifier, audience: FIXTURE_API_RESOURCE, requiredScopes: ['codexia:api'], allowedClientIds: [IOS_CLIENT] },
    oauthMcp: {
      ...verifier,
      audience: FIXTURE_RESOURCE,
      ownerClientIds: [IOS_CLIENT],
      delegationsFor: async clientId => {
        if (clientId === MCP_CLIENT) return Object.fromEntries(projectIds.map(id => [id, delegationPreset('propose')]));
        return clientId === OTHER_MCP_CLIENT && otherClientProjectIds.length > 0
          ? Object.fromEntries(otherClientProjectIds.map(id => [id, delegationPreset('propose')]))
          : undefined;
      },
    },
  };
}

async function runtimeOptions(cacheDirectory, hostDatabase) {
  const manifests = [];
  const loaders = {};
  const moduleDirectories = {};
  const workerEntries = {};
  for (const id of READY_MODULES) {
    const directory = resolve(root, 'modules', id);
    const metadata = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8')).codexiaModule;
    assert.equal(metadata.id, id, `Missing real ${id} module manifest`);
    manifests.push(metadata);
    moduleDirectories[id] = directory;
    if (metadata.workerEntry) workerEntries[id] = resolve(directory, metadata.workerEntry);
    const entry = pathToFileURL(resolve(directory, metadata.serverEntry));
    loaders[id] = async context => {
      const module = await import(entry.href);
      assert.equal(typeof module.createModule, 'function', `${id} must export createModule`);
      return module.createModule(context);
    };
  }
  return new ModuleRuntime({
    manifests,
    enabled: READY_MODULES,
    speakerState: createPostgresSpeakerState(hostDatabase),
    loaders,
    moduleDirectories,
    workerEntries,
    cacheDirectory,
  });
}

async function startAdmissionHost({ cacheDirectory, assignedProjects, otherClientProjects = [] }) {
  const databaseUrl = DATABASE_URL;
  await initializeFreshPostgresSchema(databaseUrl);
  const persistence = createPostgresPersistence(databaseUrl);
  const store = new CoreStore({ persistence });
  assert.ok(assignedProjects.length > 0, 'Standalone MCP requires explicitly assigned fixture projects');
  for (let offset = 0; offset < assignedProjects.length; offset += 20) {
    await Promise.all(assignedProjects.slice(offset, offset + 20).map(project => persistence.transaction(tx => tx.createProject(project))));
  }
  const tokens = createOpaqueRequests();
  for (const project of otherClientProjects) await persistence.transaction(tx => tx.createProject(project));
  const admission = clientAdmission(
    assignedProjects.map(project => project.id),
    tokens.introspect,
    otherClientProjects.map(project => project.id),
  );
  const credentials = {
    owner: tokens.issue(IOS_CLIENT, 'codexia:api'),
    mcp: tokens.issue(MCP_CLIENT, 'mcp:read mcp:compute mcp:propose'),
    reader: tokens.issue(MCP_CLIENT, 'mcp:read'),
    proposer: tokens.issue(MCP_CLIENT, 'mcp:propose'),
    expired: tokens.issue(MCP_CLIENT, 'mcp:read', { expired: true }),
    revocable: tokens.issue(MCP_CLIENT, 'mcp:read'),
    other: tokens.issue(OTHER_MCP_CLIENT, 'mcp:read mcp:compute mcp:propose'),
  };
  const hostDatabase = createHostDatabasePool(databaseUrl);
  const runtime = await runtimeOptions(cacheDirectory, hostDatabase);
  const server = createServer({
    store,
    persistence,
    hostDatabase,
    ...admission,
    staticDir: resolve(root, 'app/dist'),
    runtime,
    profile: 'mcp-admission-acceptance',
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolveListen();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const forwarder = await startPublicHostForwarder({ upstreamPort: address.port, publicAuthority: FIXTURE_AUTHORITY });
  let closePromise;
  return {
    base: `http://${forwarder.authority}`,
    runtime,
    store,
    credentials,
    revokeToken: tokens.revoke,
    issueToken: tokens.issue,
    close() {
      closePromise ??= new Promise((resolveClose, rejectClose) => {
        forwarder.close();
        server.close(async error => {
          if (error) {
            rejectClose(error);
            return;
          }
          try {
            await runtime.shutdown();
            await persistence.close();
            await hostDatabase.end();
            resolveClose();
          } catch (closeError) {
            rejectClose(closeError);
          }
        });
      });
      return closePromise;
    },
  };
}

async function apiRequest(host, path, { method = 'GET', body, accessToken } = {}) {
  const headers = {};
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers.Origin = host.base;
  }
  return fetch(`${host.base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function responseJson(response, label) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON (HTTP ${response.status})`);
  }
}

async function ownerJson(host, path, { method = 'GET', body, status = 200 } = {}) {
  const response = await apiRequest(host, path, { method, body, accessToken: host.credentials.owner });
  assert.equal(response.status, status, `${method} ${path} should return HTTP ${status}, got ${response.status}`);
  return response.status === 204 ? undefined : responseJson(response, `${method} ${path}`);
}

async function ownerAction(host, projectId, actionId, input) {
  const result = await ownerJson(host, `/api/projects/${encodeURIComponent(projectId)}/actions/${encodeURIComponent(actionId)}`, {
    method: 'POST',
    body: { input },
  });
  assert.equal(result.ok, true, `${actionId} failed: ${JSON.stringify(result.error)}`);
  return result;
}

function success(result, name) {
  assert.notEqual(result.isError, true, `${name} failed: ${JSON.stringify(result.structuredContent ?? result.content)}`);
  assert.ok(result.structuredContent, `${name} did not return MCP structured content`);
  return result.structuredContent;
}

function errorCode(result, name) {
  assert.equal(result.isError, true, `${name} unexpectedly succeeded`);
  const content = result.structuredContent;
  assert.equal(typeof content?.error?.code, 'string', `${name} did not return a typed error`);
  return content.error.code;
}

async function startHttpClient(host, projectId, token = host.credentials.mcp) {
  const path = `/mcp?projectId=${encodeURIComponent(projectId)}`;
  const transport = new StreamableHTTPClientTransport(new URL(path, host.base), {
    authProvider: { token: async () => token },
    reconnectionOptions: { maxReconnectionDelay: 100, initialReconnectionDelay: 10, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
  });
  const client = new Client(
    { name: 'codexia-mcp-acceptance-http', version: '1.0.0' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    },
  );
  await client.connect(transport);
  return { client, transport };
}

function runExternalMcpClient(host, projectId) {
  const executable = process.env.CODEXIA_MCP_EXTERNAL_CLIENT_TEST;
  if (!executable) return Promise.resolve();
  assert.ok(executable.startsWith('/'), 'CODEXIA_MCP_EXTERNAL_CLIENT_TEST must be an absolute executable path');
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(executable, [], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        CODEXIA_MCP_EXTERNAL_URL: `${host.base}/mcp?projectId=${encodeURIComponent(projectId)}`,
        CODEXIA_MCP_EXTERNAL_TOKEN: host.credentials.mcp,
        CODEXIA_MCP_EXTERNAL_PROJECT: projectId,
      },
      stdio: 'inherit',
    });
    child.once('error', rejectRun);
    child.once('exit', (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`External MCP client exited with ${signal ? `signal ${signal}` : `status ${code}`}`));
    });
  });
}

async function closeMcpClient(connection) {
  if (!connection) return;
  await connection.client.close().catch(() => undefined);
  await connection.transport.close().catch(() => undefined);
}

async function withDeadline(request, milliseconds, message) {
  const { promise, reject } = Promise.withResolvers();
  using _timer = setTimeout(() => reject(new Error(message)), milliseconds);
  return await Promise.race([request, promise]);
}

test('direct-root Story scenes keep PostgreSQL positions and context through Actions and MCP', {
  timeout: 120_000,
}, async t => {
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-story-root-scene-pg-'));
  const persistence = createPostgresPersistence(DATABASE_URL);
  let host;
  let http;
  t.after(async () => {
    await closeMcpClient(http);
    await host?.close().catch(() => undefined);
    await persistence.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  const directProject = { id: randomUUID(), title: `Root scene only ${randomUUID()}` };
  const mixedProject = { id: randomUUID(), title: `Mixed root and volume scenes ${randomUUID()}` };
  host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory: resolve(rootDir, 'host-history'),
    assignedProjects: [directProject, mixedProject],
  });
  const makeScene = async (transaction, projectId, { parentId = null, id = randomUUID(), title, orderKey, markdown, stateEvents = [] }) => {
    await transaction.createDocument({
      projectId,
      documentId: id,
      ...(parentId ? { parentId } : {}),
      kind: 'scene',
      title,
      orderKey,
      markdown,
      authorId: 'story-root-scene-acceptance',
      idempotencyKey: randomUUID(),
    });
    if (stateEvents.length) {
      await transaction.saveModuleRecord({
        projectId,
        moduleId: 'core.document-paths',
        key: id,
        expectedVersion: null,
        value: { metadata: { state_events: stateEvents } },
      });
    }
    return id;
  };
  const addCharacterArtifacts = async (transaction, projectId) => {
    for (const [id, name] of [
      ['char-uma', 'Uma'],
      ['char-other', 'Other'],
    ]) {
      await transaction.saveModuleRecord({
        projectId,
        moduleId: 'core.artifacts',
        key: `bible/characters/${id}/profile.yaml`,
        expectedVersion: null,
        value: { content: `id: ${id}\ntype: character\nname: ${name}\n` },
      });
    }
  };
  const disclosure = (sceneId, eventId, object) => ({
    sceneId,
    eventId,
    kind: 'knowledge',
    subject: 'char-uma',
    object,
    payload: { layer: 'reader-knowledge' },
    status: 'confirmed',
  });
  const belief = (sceneId, eventId, subject) => ({
    sceneId,
    eventId,
    kind: 'attribute',
    subject,
    object: 'secret-id',
    payload: { layer: 'character-belief', predicate: 'knows' },
    status: 'confirmed',
  });

  const direct = { projectId: directProject.id };
  await persistence.transaction(async transaction => {
    await addCharacterArtifacts(transaction, direct.projectId);
    direct.firstSceneId = randomUUID();
    await makeScene(transaction, direct.projectId, {
      id: direct.firstSceneId,
      title: 'Root scene one',
      orderKey: '0001',
      markdown: 'Direct-only first scene.\n',
      stateEvents: [disclosure(direct.firstSceneId, 'direct-reader-disclosure', 'direct-secret')],
    });
    direct.targetSceneId = await makeScene(transaction, direct.projectId, {
      title: 'Root scene two',
      orderKey: '0002',
      markdown: 'Direct-only saved body.\n',
    });
  });

  const mixed = { projectId: mixedProject.id };
  await persistence.transaction(async transaction => {
    await addCharacterArtifacts(transaction, mixed.projectId);
    mixed.firstSceneId = randomUUID();
    await makeScene(transaction, mixed.projectId, {
      id: mixed.firstSceneId,
      title: 'Mixed root one',
      orderKey: '0001',
      markdown: 'Mixed root first.\n',
      stateEvents: [disclosure(mixed.firstSceneId, 'reader-root', 'root-secret')],
    });
    mixed.volumeId = randomUUID();
    await transaction.createDocument({
      projectId: mixed.projectId,
      documentId: mixed.volumeId,
      kind: 'volume',
      title: 'Volume',
      orderKey: '0002',
      markdown: '',
      authorId: 'story-root-scene-acceptance',
      idempotencyKey: randomUUID(),
    });
    mixed.chapterId = randomUUID();
    await transaction.createDocument({
      projectId: mixed.projectId,
      documentId: mixed.chapterId,
      parentId: mixed.volumeId,
      kind: 'chapter',
      title: 'Chapter',
      orderKey: '0001',
      markdown: '',
      authorId: 'story-root-scene-acceptance',
      idempotencyKey: randomUUID(),
    });
    mixed.nestedSceneId = randomUUID();
    await makeScene(transaction, mixed.projectId, {
      id: mixed.nestedSceneId,
      parentId: mixed.chapterId,
      title: 'Nested scene',
      orderKey: '0001',
      markdown: 'Nested saved body.\n',
      stateEvents: [disclosure(mixed.nestedSceneId, 'reader-nested', 'nested-secret')],
    });
    mixed.targetSceneId = randomUUID();
    await makeScene(transaction, mixed.projectId, {
      id: mixed.targetSceneId,
      title: 'Mixed root target',
      orderKey: '0003',
      markdown: 'Fixed mixed-hierarchy body.\n',
      stateEvents: [belief(mixed.targetSceneId, 'belief-uma', 'char-uma'), belief(mixed.targetSceneId, 'belief-other', 'char-other')],
    });
    mixed.laterSceneId = randomUUID();
    await makeScene(transaction, mixed.projectId, {
      id: mixed.laterSceneId,
      title: 'Mixed root later',
      orderKey: '0004',
      markdown: 'Future scene.\n',
      stateEvents: [disclosure(mixed.laterSceneId, 'reader-later', 'future-secret')],
    });
  });

  for (const fixture of [
    { ...direct, expectedOrder: 2, expectedDisclosures: ['direct-reader-disclosure'], expectedBody: 'Direct-only saved body.\n' },
    { ...mixed, expectedOrder: 3, expectedDisclosures: ['reader-root', 'reader-nested'], expectedBody: 'Fixed mixed-hierarchy body.\n' },
  ]) {
    const actionTemporal = await ownerAction(host, fixture.projectId, 'story.world-state.temporal', { sceneId: fixture.targetSceneId });
    assert.equal(actionTemporal.data.narrativeOrder, fixture.expectedOrder);
    assert.equal(actionTemporal.data.worldTime, null);
    assert.deepEqual(
      actionTemporal.data.disclosed.map(fact => fact.eventId),
      fixture.expectedDisclosures,
    );

    const actionAuthor = await ownerAction(host, fixture.projectId, 'story.context.package', {
      sceneId: fixture.targetSceneId,
      scope: 'author',
      budget: 200_000,
    });
    const authorManuscript = actionAuthor.data.parts.find(part => part.kind === 'manuscript');
    assert.equal(authorManuscript.value.text, fixture.expectedBody);
    assert.equal(authorManuscript.value.path, `documents/${fixture.targetSceneId}.md`);
    assert.match(authorManuscript.value.revision, /^[a-f0-9]{64}$/u);
    const pinnedReader = await host.store.reader(fixture.projectId);
    const pinnedManuscript = await pinnedReader.read(`documents/${fixture.targetSceneId}.md`);
    assert.deepEqual(actionAuthor.snapshot, pinnedReader.snapshot);
    assert.equal(
      authorManuscript.value.revision,
      pinnedManuscript.revision,
      'author context is bound to the saved PostgreSQL body revision',
    );

    const actionReader = await ownerAction(host, fixture.projectId, 'story.context.package', {
      sceneId: fixture.targetSceneId,
      scope: 'reader',
      budget: 200_000,
    });
    assert.deepEqual(
      actionReader.data.parts.map(part => [part.kind, part.value.eventId]),
      fixture.expectedDisclosures.map(eventId => ['reader-disclosure', eventId]),
    );
    assert.doesNotMatch(JSON.stringify(actionReader.data), /future-secret|Fixed mixed-hierarchy body|Direct-only saved body/);
    const actionCharacter = await ownerAction(host, fixture.projectId, 'story.context.package', {
      sceneId: fixture.targetSceneId,
      scope: 'character',
      characterId: 'char-uma',
      budget: 200_000,
    });
    assert.equal(
      actionCharacter.data.parts.some(part => part.kind === 'reader-disclosure' || part.kind === 'manuscript'),
      false,
    );
    if (fixture.projectId === mixed.projectId) {
      assert.deepEqual(
        actionCharacter.data.parts.map(part => part.value.eventId),
        ['belief-uma'],
      );
      assert.doesNotMatch(JSON.stringify(actionCharacter.data), /belief-other/);
    }

    http = await startHttpClient(host, fixture.projectId);
    try {
      for (const [name, connection] of [['Streamable HTTP', http]]) {
        const scoped = { scene_id: fixture.targetSceneId };
        const temporal = success(
          await connection.client.callTool({ name: 'get_world_state', arguments: scoped }),
          `${name} Story temporal`,
        );
        assert.deepEqual(temporal, { snapshot: actionTemporal.snapshot, data: actionTemporal.data });
        const author = success(
          await connection.client.callTool({
            name: 'get_context_package',
            arguments: { ...scoped, scope: 'author', budget: 200_000 },
          }),
          `${name} Story author context`,
        );
        assert.deepEqual(author, { snapshot: actionAuthor.snapshot, data: actionAuthor.data });
        const reader = success(
          await connection.client.callTool({
            name: 'get_context_package',
            arguments: { ...scoped, scope: 'reader', budget: 200_000 },
          }),
          `${name} Story reader context`,
        );
        assert.deepEqual(
          reader.data.parts.map(part => [part.kind, part.value.eventId]),
          fixture.expectedDisclosures.map(eventId => ['reader-disclosure', eventId]),
        );
        const character = success(
          await connection.client.callTool({
            name: 'get_context_package',
            arguments: { ...scoped, scope: 'character', character_id: 'char-uma', budget: 200_000 },
          }),
          `${name} Story character context`,
        );
        assert.deepEqual(character.data.parts, actionCharacter.data.parts);
        assert.equal(character.snapshot.projectId, fixture.projectId);
      }
    } finally {
      await closeMcpClient(http);
      http = undefined;
    }
  }
});

test('Story world-state impact preview over MCP reports affected scenes from PostgreSQL without changing canon', {
  timeout: 120_000,
}, async t => {
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-story-impact-pg-'));
  const persistence = createPostgresPersistence(DATABASE_URL);
  let host;
  let http;
  t.after(async () => {
    await closeMcpClient(http);
    await host?.close().catch(() => undefined);
    await persistence.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  const project = { id: randomUUID(), title: `World state impact ${randomUUID()}` };
  host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory: resolve(rootDir, 'host-history'),
    assignedProjects: [project],
  });
  const ids = { base: randomUUID(), move: randomUUID(), later: randomUUID(), undated: randomUUID(), unrelated: randomUUID() };
  const at = (sceneId, eventId, object) => ({ sceneId, eventId, kind: 'location', subject: 'char-uma', object, status: 'confirmed' });
  await persistence.transaction(async transaction => {
    for (const [path, content] of [
      ['bible/characters/char-uma/profile.yaml', 'id: char-uma\ntype: character\nname: Uma\n'],
      ['bible/locations/loc-home.yaml', 'id: loc-home\ntype: location\nname: Home\n'],
      ['bible/locations/loc-port.yaml', 'id: loc-port\ntype: location\nname: Port\n'],
    ]) {
      await transaction.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.artifacts',
        key: path,
        expectedVersion: null,
        value: { content },
      });
    }
    const scenes = [
      [ids.base, { world_time: { earliest: 1, latest: 1 }, appears: ['char-uma'], state_events: [at(ids.base, 'at-home', 'loc-home')] }],
      [ids.move, { world_time: { earliest: 5, latest: 5 }, appears: ['char-uma'], state_events: [at(ids.move, 'at-port', 'loc-port')] }],
      [ids.later, { world_time: { earliest: 8, latest: 8 }, appears: ['char-uma'] }],
      [ids.undated, { appears: ['char-uma'] }],
      [ids.unrelated, { world_time: { earliest: 9, latest: 9 } }],
    ];
    for (const [index, [id, metadata]] of scenes.entries()) {
      await transaction.createDocument({
        projectId: project.id,
        documentId: id,
        kind: 'scene',
        title: `Impact scene ${index + 1}`,
        orderKey: `000${index + 1}`,
        markdown: `Impact body ${index + 1}.\n`,
        authorId: 'story-impact-acceptance',
        idempotencyKey: randomUUID(),
      });
      await transaction.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.document-paths',
        key: id,
        expectedVersion: null,
        value: { metadata },
      });
    }
  });

  http = await startHttpClient(host, project.id);
  const described = success(
    await http.client.callTool({ name: 'discover_actions', arguments: { action_id: 'story.world-state.impact' } }),
    'discover impact action',
  );
  assert.match(JSON.stringify(described), /world_time/);
  const before = (await host.store.reader(project.id)).snapshot;
  const invokeImpact = input =>
    http.client.callTool({ name: 'invoke_action', arguments: { action_id: 'story.world-state.impact', input } });
  // Delaying the move means Uma is still at home in the later scene.
  const { data, snapshot } = success(
    await invokeImpact({ sceneId: ids.move, patch: { world_time: { earliest: 12, latest: 12 } } }),
    'impact preview',
  );
  assert.deepEqual(snapshot, before);
  assert.deepEqual(data.impact.changedSubjects, ['char-uma']);
  assert.deepEqual(
    data.impact.affected.map(scene => [scene.sceneId, scene.certainty]),
    [[ids.later, 'confirmed']],
  );
  const [change] = data.impact.affected[0].changes;
  assert.deepEqual([change.before.values, change.after.values], [['loc-port'], ['loc-home']]);
  assert.equal(change.before.facts[0].evidence.sceneId, ids.move);
  assert.equal(change.after.facts[0].evidence.sceneId, ids.base);
  assert.match(change.after.facts[0].evidence.revision, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    data.impact.unverified.map(scene => [scene.sceneId, scene.reason]),
    [[ids.undated, 'scene-world-time-missing']],
  );
  assert.equal(JSON.stringify(data).includes(ids.unrelated), false);
  assert.deepEqual((await host.store.reader(project.id)).snapshot, before, 'a preview never changes canon');

  const stale = await invokeImpact({ sceneId: ids.move, patch: { world_time: null }, baseRevision: '"stale"' });
  assert.equal(stale.isError, true);
  const current = success(
    await invokeImpact({ sceneId: ids.move, patch: { world_time: null }, baseRevision: data.impact.source.revision }),
    'preview with the returned revision',
  );
  assert.equal(current.data.impact.source.worldTime.after, null);

  const belief = success(
    await invokeImpact({
      sceneId: ids.undated,
      patch: { state_events: [{ ...at(ids.undated, 'believed-home', 'loc-home'), payload: { layer: 'character-belief' } }] },
    }),
    'unordered belief preview',
  );
  assert.deepEqual(
    belief.data.impact.affected.find(scene => scene.sceneId === ids.later)?.changes.map(change => change.layer),
    ['character-belief'],
  );
  for (const patch of [
    { state_events: [{ ...at(ids.move, 'invalid-reference', 'missing-location') }] },
    { world_time: { earliest: 5, latest: 1 } },
  ]) {
    assert.equal(errorCode(await invokeImpact({ sceneId: ids.move, patch }), 'invalid world state preview'), 'INVALID_INPUT');
  }
  assert.deepEqual((await host.store.reader(project.id)).snapshot, before);

  // Replacing the confirmed event with a movement effect: the effect alone is only a work-order candidate.
  const effect = success(
    await invokeImpact({
      sceneId: ids.move,
      patch: { state_events: [], effects: [{ action: 'move_to', characterId: 'char-uma', toLocationId: 'loc-home' }] },
    }),
    'effect preview',
  );
  assert.deepEqual(
    effect.data.impact.affected.map(scene => [scene.sceneId, scene.certainty, scene.changes.map(change => change.layer)]),
    [
      [ids.later, 'confirmed', ['objective', 'narrative-order']],
      // Without a time the removed event could not be ordered; losing it is still a candidate change.
      [ids.undated, 'candidate', ['objective', 'narrative-order']],
    ],
  );
});

test('[TEST-MCPV-004-001] native Knowledge MCP tools preserve PostgreSQL scope, proposal, replay, review and receipt over Streamable HTTP', {
  timeout: process.env.CODEXIA_MCP_EXTERNAL_CLIENT_TIMEOUT_MS ? Number(process.env.CODEXIA_MCP_EXTERNAL_CLIENT_TIMEOUT_MS) : 120_000,
}, async t => {
  const databaseUrl = DATABASE_URL;
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-native-mcp-postgres-'));
  const usageDirectory = resolve(rootDir, 'host-history');
  const previousProviderEnv = new Map(
    ['ARCADIA_LLM_PROVIDER', 'ARCADIA_LLM_MODEL', 'ARCADIA_LLM_BASE_URL', 'ARCADIA_LLM_API_KEY'].map(name => [name, process.env[name]]),
  );
  const providerProbe = await startProviderProbe();
  process.env.ARCADIA_LLM_PROVIDER = 'openai-compatible';
  process.env.ARCADIA_LLM_MODEL = 'native-mcp-admission-probe';
  process.env.ARCADIA_LLM_BASE_URL = providerProbe.baseUrl;
  process.env.ARCADIA_LLM_API_KEY = 'integration-placeholder';
  let host;
  let http;
  const persistence = createPostgresPersistence(databaseUrl);
  t.after(async () => {
    await closeMcpClient(http);
    await host?.close().catch(() => undefined);
    await persistence.close();
    await providerProbe.close();
    await rm(rootDir, { recursive: true, force: true });
    for (const [name, value] of previousProviderEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const projectId = randomUUID();
  const paginationRows = Array.from({ length: 205 }, (_, index) => ({ id: randomUUID(), title: `MCP pagination ${index}` }));
  host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory,
    assignedProjects: [{ id: projectId, title: `Native MCP ${randomUUID()}` }, ...paginationRows],
  });
  await runExternalMcpClient(host, projectId);
  const expiredTransport = new StreamableHTTPClientTransport(new URL(`/mcp?projectId=${projectId}`, host.base), {
    authProvider: { token: async () => host.credentials.expired },
  });
  const expiredClient = new Client(
    { name: 'codexia-expiry-acceptance', version: '1.0.0' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    },
  );
  try {
    await assert.rejects(expiredClient.connect(expiredTransport), undefined, 'expired MCP access tokens must not establish a connection');
  } finally {
    await expiredClient.close().catch(() => undefined);
    await expiredTransport.close().catch(() => undefined);
  }

  const revoked = await startHttpClient(host, projectId, host.credentials.revocable);
  try {
    await revoked.client.listTools(undefined, { cacheMode: 'bypass' });
    host.revokeToken(host.credentials.revocable);
    await assert.rejects(
      revoked.client.listTools(undefined, { cacheMode: 'bypass' }),
      undefined,
      'a bearer token revoked after connection must be rejected on the next stateless request',
    );
  } finally {
    await closeMcpClient(revoked);
  }

  const sourceId = randomUUID();
  const targetId = randomUUID();
  await persistence.transaction(async tx => {
    await tx.saveKnowledgeNode({
      projectId,
      id: sourceId,
      type: 'person',
      name: 'MCP source',
      attributes: { sourceFact: 'kept' },
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveKnowledgeNode({
      projectId,
      id: targetId,
      type: 'person',
      name: 'MCP target',
      attributes: { targetFact: 'kept' },
      status: 'confirmed',
      expectedVersion: null,
    });
  });
  let projectVersion = (await persistence.read(reader => reader.getProject(projectId))).version;
  http = await startHttpClient(host, projectId);

  const hierarchy = {
    volumeId: randomUUID(),
    chapterId: randomUUID(),
    sceneId: randomUUID(),
    noteId: randomUUID(),
  };
  await persistence.transaction(async tx => {
    await tx.createDocument({
      projectId,
      documentId: hierarchy.volumeId,
      kind: 'volume',
      title: 'Volume',
      orderKey: '0001',
      markdown: '',
      authorId: 'mcp-acceptance-owner',
      idempotencyKey: randomUUID(),
    });
    await tx.createDocument({
      projectId,
      documentId: hierarchy.chapterId,
      parentId: hierarchy.volumeId,
      kind: 'chapter',
      title: 'Chapter',
      orderKey: '0001',
      markdown: '',
      authorId: 'mcp-acceptance-owner',
      idempotencyKey: randomUUID(),
    });
    await tx.createDocument({
      projectId,
      documentId: hierarchy.sceneId,
      parentId: hierarchy.chapterId,
      kind: 'scene',
      title: 'Native scene',
      orderKey: '0001',
      markdown: 'Scene body.',
      authorId: 'mcp-acceptance-owner',
      idempotencyKey: randomUUID(),
    });
    await tx.createDocument({
      projectId,
      documentId: hierarchy.noteId,
      parentId: hierarchy.chapterId,
      kind: 'note',
      title: 'Author note',
      orderKey: '0002',
      markdown: 'Private author note.',
      authorId: 'mcp-acceptance-owner',
      idempotencyKey: randomUUID(),
    });
  });
  projectVersion = (await persistence.read(reader => reader.getProject(projectId))).version;

  // History is read with exactly the identifiers that scene context and the history list return.
  const savedScene = success(
    await http.client.callTool({ name: 'get_scene_context', arguments: { scene_id: hierarchy.sceneId } }),
    'MCP scene context',
  ).data;
  const history = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.manuscript-snapshots', input: { manuscriptId: savedScene.manuscript.id, sceneId: hierarchy.sceneId } },
    }),
    'MCP manuscript history list',
  ).data.snapshots;
  const { manuscriptId, sceneId, id: snapshotId } = history[0];
  const historical = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.manuscript-snapshot', input: { manuscriptId, sceneId, snapshotId } },
    }),
    'MCP manuscript history read',
  ).data.manuscriptSnapshot;
  assert.equal(historical.document.content, 'Scene body.');
  assert.equal('body' in historical, false);
  const tree = success(await http.client.callTool({ name: 'get_volume_tree', arguments: {} }), 'MCP tree for editing');
  const selected = tree.data.volumes[0].chapters[0].scenes[0].id;
  const invokeEdit = async (action_id, input) =>
    success(await http.client.callTool({ name: 'invoke_action', arguments: { action_id, input } }), action_id).data;
  const firstRange = await invokeEdit('core.scene.context', { sceneId: selected, fromUtf16: 0, toUtf16: 5 });
  const lastRange = await invokeEdit('core.scene.context', {
    sceneId: selected,
    projectVersion: firstRange.snapshot.projectVersion,
    fromUtf16: firstRange.document.nextFromUtf16,
  });
  assert.equal(firstRange.document.content + lastRange.document.content, historical.document.content);
  assert.equal(firstRange.document.documentId, historical.documentId);
  assert.equal(firstRange.document.baseRevisionId, historical.id);
  assert.equal(firstRange.document.baseRevisionId, lastRange.document.baseRevisionId);

  // The note is another document, named by its document ID and by the manuscript ID form of its body.
  for (const [action_id, input] of [hierarchy.noteId, `doc-ms-${hierarchy.noteId}`].flatMap(other => [
    ['core.manuscript-snapshots', { manuscriptId: other, sceneId }],
    ['core.manuscript-snapshot', { manuscriptId: other, sceneId, snapshotId }],
  ])) {
    const mismatched = await http.client.callTool({ name: 'invoke_action', arguments: { action_id, input } });
    assert.equal(errorCode(mismatched, action_id), 'DOCUMENT_MISMATCH');
  }
  success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.manuscript-snapshot', input: { manuscriptId: hierarchy.sceneId, sceneId, snapshotId } },
    }),
    'MCP history read with two identifiers of one document',
  );

  const actionSceneList = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'story.entities.list', input: { type: 'scene' } },
    }),
    'Story scene list action through MCP',
  );
  assert.deepEqual(new Set(actionSceneList.data.entities.map(entity => entity.id)), new Set([hierarchy.sceneId]));
  const legacySceneList = success(
    await http.client.callTool({
      name: 'list_entities',
      arguments: { type: 'scene' },
    }),
    'legacy list_entities scene filter through MCP',
  );
  assert.deepEqual(new Set(legacySceneList.data.entities.map(entity => entity.id)), new Set([hierarchy.sceneId]));
  assert.equal(legacySceneList.snapshot.projectVersion, actionSceneList.snapshot.projectVersion);
  assert.deepEqual(actionSceneList.data, legacySceneList.data);
  assert.equal(Object.hasOwn(actionSceneList.data.entities[0], 'raw'), false);
  const detailedSceneList = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'story.entities.list', input: { type: 'scene', limit: 1, detail: true } },
    }),
    'Story detail page through MCP',
  );
  assert.equal(detailedSceneList.data.total, 1);
  assert.ok(detailedSceneList.data.entities[0].raw);

  const described = success(
    await http.client.callTool({ name: 'discover_actions', arguments: { action_id: 'story.entities.update' } }),
    'discover_actions for one action',
  );
  assert.deepEqual(described.data.input_schema.required, ['id', 'patch', 'baseRevision']);

  // Every public action, including the change set, publishes its own derivable input schema.
  const catalog = success(await http.client.callTool({ name: 'discover_actions', arguments: {} }), 'action catalog');
  const schemas = new Map();
  for (const actionId of [...catalog.data.read, ...catalog.data.compute, ...catalog.data.propose]) {
    const detail = success(
      await http.client.callTool({ name: 'discover_actions', arguments: { action_id: actionId } }),
      `discover_actions for ${actionId}`,
    );
    schemas.set(actionId, detail.data.input_schema);
  }
  assert.deepEqual(
    [...schemas].filter(([, schema]) => !schema).map(([actionId]) => actionId),
    [],
  );
  // The published schema must reject what validation rejects for conditional and exclusive fields.
  const ajv = new Ajv2020({ strict: false });
  for (const [actionId, accepted, rejected] of [
    ['core.document.resolve', [{ path: 'a.md' }], [{}, { path: 'a.md', documentId: hierarchy.sceneId }]],
    [
      'publishing.export.plaintext',
      [{ scope: 'all' }, { scope: 'volume', id: 'v', stripMarkup: true }],
      [{ scope: 'volume' }, { scope: 'all', stripMarkup: true, dialect: 'narou' }],
    ],
    [
      'story.scenario.adopt',
      [{ id: 's', alternativeIndex: 1, sourceFingerprint: 'f' }],
      [{ id: 's', alternativeIndex: 2, sourceFingerprint: 'f' }],
    ],
  ]) {
    if (!schemas.has(actionId)) continue; // A reduced module set does not list this action.
    const validate = ajv.compile(schemas.get(actionId));
    for (const input of accepted) assert.equal(validate(input), true, `${actionId} ${JSON.stringify(input)}`);
    for (const input of rejected) assert.equal(validate(input), false, `${actionId} ${JSON.stringify(input)}`);
  }

  // A scene proposal needs no separately fetched revision and stays reachable through the unified review tools.
  const scene = success(
    await http.client.callTool({
      name: 'create_scene',
      arguments: { chapter_id: hierarchy.chapterId, operation_id: 'mcp-create-scene', slug: 'mcp-scene', title: 'MCP scene' },
    }),
    'create_scene without base_revision',
  );
  const sceneProposalId = scene.proposals?.[0]?.id;
  assert.ok(sceneProposalId, 'create_scene must return its proposal ID');
  const sceneReplay = success(
    await http.client.callTool({
      name: 'create_scene',
      arguments: { chapter_id: hierarchy.chapterId, operation_id: 'mcp-create-scene', slug: 'mcp-scene', title: 'MCP scene' },
    }),
    'create_scene retry without base_revision',
  );
  assert.equal(sceneReplay.proposals?.[0]?.id, sceneProposalId, 'a create_scene retry must return the registered proposal');
  const listedProposals = await http.client.callTool({ name: 'list_change_sets', arguments: {} });
  assert.ok(listedProposals.structuredContent.change_sets.some(item => item.change_set_id === sceneProposalId));
  const sceneProposal = await http.client.callTool({ name: 'get_change_set', arguments: { change_set_id: sceneProposalId } });
  assert.equal(sceneProposal.structuredContent.id, sceneProposalId);
  assert.equal(sceneProposal.structuredContent.status, 'proposed');

  // A propose-only client registers a ChangeSet and reads back nothing but its identity, also on retry.
  const proposer = await startHttpClient(host, projectId, host.credentials.proposer);
  try {
    const assessment = { confidence: 0.9, risk: 'low' };
    const changeSet = {
      schemaVersion: 1,
      id: 'mcp-propose-only',
      projectId,
      goal: 'Register without reading',
      status: 'proposed',
      assessment,
      operations: [
        {
          id: 'create-location',
          kind: 'entity.create',
          precondition: { kind: 'absent' },
          target: { entityId: 'loc-propose-only', entityType: 'location' },
          values: { id: 'loc-propose-only', name: 'Propose-only location' },
          evidenceIds: ['evidence-one'],
          assessment,
        },
      ],
      evidence: [{ id: 'evidence-one', sourceKind: 'external', sourceId: 'acceptance', revision: '1' }],
      diagnostics: { before: null, after: null },
    };
    const validateChangeSet = ajv.compile(schemas.get('story.changes.propose'));
    assert.equal(validateChangeSet(changeSet), true);
    for (const invalid of [
      { ...changeSet, operations: [] },
      { ...changeSet, goal: '𠮷'.repeat(10_001) },
    ]) {
      assert.equal(validateChangeSet(invalid), false);
      assert.equal(
        errorCode(
          await proposer.client.callTool({ name: 'invoke_action', arguments: { action_id: 'story.changes.propose', input: invalid } }),
          'invalid ChangeSet via generic action',
        ),
        'INVALID_INPUT',
      );
      assert.equal(
        errorCode(
          await proposer.client.callTool({ name: 'submit_change_set', arguments: { change_set: invalid } }),
          'invalid ChangeSet via named tool',
        ),
        'INVALID_INPUT',
      );
    }
    for (const attempt of ['first', 'retried']) {
      const submitted = success(
        await proposer.client.callTool({ name: 'submit_change_set', arguments: { change_set: changeSet } }),
        `${attempt} propose-only submit_change_set`,
      );
      assert.deepEqual(submitted.data, { proposalIds: ['mcp-propose-only'] });
      assert.equal(submitted.proposals, undefined);
    }
  } finally {
    await closeMcpClient(proposer);
  }

  const scenarioAlternatives = [
    { label: 'A', events: [] },
    { label: 'B', events: [] },
  ];
  const scenarioComparison = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: {
        action_id: 'story.scenario.compare',
        input: { sceneId: hierarchy.sceneId, alternatives: scenarioAlternatives },
      },
    }),
    'Scenario comparison through Streamable HTTP MCP',
  );
  const invokeScenarioSave = (operationId, label = 'MCP replay scenario') =>
    http.client.callTool({
      name: 'invoke_action',
      arguments: {
        action_id: 'story.scenario.save',
        input: {
          id: 'mcp-scenario-replay',
          sceneId: hierarchy.sceneId,
          label,
          alternatives: scenarioAlternatives,
          sourceFingerprint: scenarioComparison.data.sourceFingerprint,
          operationId,
        },
      },
    });
  const sequentialFirst = success(await invokeScenarioSave('mcp-scenario-sequential'), 'first Scenario save through MCP');
  const sequentialReplay = success(await invokeScenarioSave('mcp-scenario-sequential'), 'sequential Scenario replay through MCP');
  const sequentialProposalId = sequentialFirst.proposals?.[0]?.id;
  assert.ok(sequentialProposalId, 'first Scenario save must return its Core proposal ID');
  assert.equal(sequentialReplay.proposals?.[0]?.id, sequentialProposalId, 'sequential replay must return the same Core proposal ID');

  const changedReplay = await invokeScenarioSave('mcp-scenario-sequential', 'Changed payload');
  assert.equal(errorCode(changedReplay, 'changed Scenario payload under the same operation ID'), 'PROPOSAL_IDENTITY_CONFLICT');

  const independent = success(await invokeScenarioSave('mcp-scenario-independent'), 'independent Scenario operation through MCP');
  const independentProposalId = independent.proposals?.[0]?.id;
  assert.ok(independentProposalId);
  assert.notEqual(independentProposalId, sequentialProposalId, 'a distinct operation ID must get its own proposal');

  const concurrentResults = await Promise.all([
    invokeScenarioSave('mcp-scenario-concurrent'),
    invokeScenarioSave('mcp-scenario-concurrent'),
  ]);
  const concurrentProposals = concurrentResults.map(
    (result, index) => success(result, `concurrent Scenario save ${index + 1} through MCP`).proposals?.[0]?.id,
  );
  assert.ok(concurrentProposals[0]);
  assert.equal(concurrentProposals[1], concurrentProposals[0], 'concurrent replay must return the same Core proposal ID');

  const savedScenarioProposals = (await host.store.listProposals(projectId)).filter(status =>
    [sequentialProposalId, independentProposalId, concurrentProposals[0]].includes(status.proposal.id),
  );
  assert.equal(savedScenarioProposals.length, 3, 'one distinct Core proposal must persist for each operation ID');
  for (const proposalId of [sequentialProposalId, independentProposalId, concurrentProposals[0]]) {
    const matching = savedScenarioProposals.filter(status => status.proposal.id === proposalId);
    assert.equal(matching.length, 1, 'replays must not duplicate persisted proposal rows');
    assert.equal(matching[0].state, 'proposed', 'Scenario saves remain pending author review');
    assert.deepEqual(matching[0].approvedOperationIds, [], 'MCP does not approve a Scenario proposal');
    assert.deepEqual(matching[0].appliedOperationIds, [], 'MCP does not apply a Scenario proposal');
  }

  // Exercise project discovery through the real PostgreSQL-backed MCP client
  // beyond the former single-page boundary.
  const discovered = success(await http.client.callTool({ name: 'list_projects', arguments: {} }), 'MCP assigned projects').data;
  const discoveredIds = discovered.projects.map(item => item.id);
  assert.equal(new Set(discoveredIds).size, discoveredIds.length, 'assigned projects must not repeat');
  assert.deepEqual(new Set(discoveredIds), new Set([projectId, ...paginationRows.map(row => row.id)]));

  for (const [name, connection] of [['Streamable HTTP', http]]) {
    const catalog = await connection.client.listTools();
    const toolNames = catalog.tools.map(tool => tool.name);
    for (const toolName of NATIVE_TOOL_NAMES) assert.ok(toolNames.includes(toolName), `${name} missing ${toolName}`);
    assert.equal(
      toolNames.some(toolName => /approve|apply/u.test(toolName)),
      false,
      `${name} exposed author approval or apply`,
    );
    const nodes = success(
      await connection.client.callTool({ name: 'list_knowledge_nodes', arguments: { project_version: projectVersion, limit: 20 } }),
      `${name} native nodes list`,
    );
    assert.equal(nodes.snapshot.projectVersion, projectVersion);
    assert.deepEqual(new Set(nodes.data.nodes.map(node => node.id)), new Set([sourceId, targetId]));
    const firstPage = success(
      await connection.client.callTool({ name: 'list_knowledge_nodes', arguments: { project_version: projectVersion, limit: 1 } }),
      'first native Knowledge page',
    ).data;
    assert.equal(firstPage.nodes.length, 1);
    assert.equal(firstPage.projectVersion, projectVersion);
    assert.ok(firstPage.nextCursor);
    const secondPage = success(
      await connection.client.callTool({
        name: 'list_knowledge_nodes',
        arguments: { project_version: projectVersion, limit: 1, cursor: firstPage.nextCursor },
      }),
      'next native Knowledge page',
    ).data;
    assert.equal(secondPage.nextCursor, null);
    assert.deepEqual(new Set([...firstPage.nodes, ...secondPage.nodes].map(node => node.id)), new Set([sourceId, targetId]));
    assert.equal(
      errorCode(
        await connection.client.callTool({
          name: 'list_knowledge_nodes',
          arguments: { query: 'changed filter', cursor: firstPage.nextCursor },
        }),
        'mismatched Knowledge filters',
      ),
      'INVALID_CURSOR',
    );
  }

  // The author can create a project outside the external client’s configured assignment.
  const otherProject = await ownerJson(host, '/api/v1/persistence/projects', {
    method: 'POST',
    status: 201,
    body: { title: `Other native MCP ${randomUUID()}` },
  });
  const otherProjectId = otherProject.project.id;
  const otherNodeId = randomUUID();
  await persistence.transaction(tx =>
    tx.saveKnowledgeNode({
      projectId: otherProjectId,
      id: otherNodeId,
      type: 'person',
      name: 'Unassigned node',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  const otherVersion = (await persistence.read(reader => reader.getProject(otherProjectId))).version;
  const challenge = await apiRequest(host, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
  assert.equal(challenge.status, 401);
  assert.equal(
    challenge.headers.get('www-authenticate'),
    `Bearer resource_metadata="${new URL(FIXTURE_RESOURCE).origin}/.well-known/oauth-protected-resource/mcp", scope="offline_access mcp:read mcp:compute mcp:propose"`,
  );
  const rootGet = await apiRequest(host, '/mcp', { accessToken: host.credentials.mcp });
  assert.notEqual(rootGet.status, 400, 'root transport reaches the SDK without a project selector');
  assert.equal((await apiRequest(host, `/mcp?projectId=${otherProjectId}`, { accessToken: host.credentials.mcp })).status, 404);

  const rejectedNode = randomUUID();
  const otherOperation = {
    type: 'knowledge.node.save',
    command: {
      projectId: otherProjectId,
      id: rejectedNode,
      type: 'person',
      name: 'Must not be written',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    },
  };
  const rejected = async (connection, name, args, label) => {
    const result = await connection.client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${label} unexpectedly succeeded: ${JSON.stringify(result.structuredContent ?? result.content)}`);
    return result;
  };
  for (const [label, connect] of [['Streamable HTTP', startHttpClient]]) {
    const writer = await connect(host, projectId);
    let reader;
    try {
      const validPreview = success(
        await writer.client.callTool({
          name: 'preview_knowledge_merge',
          arguments: { source_id: sourceId, target_id: targetId, project_version: projectVersion },
        }),
        `${label} writer preview`,
      );
      assert.equal(validPreview.snapshot.projectId, projectId);
      assert.equal(validPreview.snapshot.projectVersion, projectVersion);
      for (const [tool, args] of [
        ['list_knowledge_nodes', { project_id: otherProjectId, project_version: otherVersion }],
        ['invoke_action', { project_id: otherProjectId, action_id: 'core.knowledge.nodes.list', input: { projectVersion: otherVersion } }],
        [
          'propose_knowledge',
          { project_id: otherProjectId, project_version: otherVersion, idempotency_key: 'other-project', operations: [otherOperation] },
        ],
        [
          'invoke_action',
          {
            project_id: otherProjectId,
            action_id: 'core.knowledge.propose',
            input: { projectVersion: otherVersion, idempotencyKey: 'other-project-generic', operations: [otherOperation] },
          },
        ],
        ['propose_knowledge', { project_version: projectVersion, idempotency_key: 'foreign-command', operations: [otherOperation] }],
        [
          'invoke_action',
          {
            action_id: 'core.knowledge.propose',
            input: { projectVersion, idempotencyKey: 'foreign-command-generic', operations: [otherOperation] },
          },
        ],
        ['list_knowledge_nodes', { limit: 501 }],
        ['invoke_action', { action_id: 'core.knowledge.nodes.list', input: { limit: 501 } }],
        [
          'propose_knowledge',
          { project_version: projectVersion, idempotency_key: 'wrong-operation', operations: [{ type: 'knowledge.merge', command: {} }] },
        ],
        [
          'invoke_action',
          {
            action_id: 'core.knowledge.propose',
            input: { projectVersion, idempotencyKey: 'wrong-operation-generic', operations: [{ type: 'knowledge.merge', command: {} }] },
          },
        ],
      ]) {
        if (args.project_id === otherProjectId) {
          await assert.rejects(
            writer.client.callTool({ name: tool, arguments: args }),
            error => error.data?.status === 404 && JSON.parse(error.data.text).code === 'PROJECT_NOT_FOUND',
            `${label} ${tool} unassigned project boundary`,
          );
        } else await rejected(writer, tool, args, `${label} ${tool} boundary`);
      }

      reader = await connect(host, projectId, host.credentials.reader);
      const read = success(
        await reader.client.callTool({ name: 'list_knowledge_nodes', arguments: { project_version: projectVersion } }),
        `${label} read-only grant`,
      );
      assert.equal(read.snapshot.projectId, projectId);
      assert.deepEqual(new Set(read.data.nodes.map(node => node.id)), new Set([sourceId, targetId]));
      const digest = validPreview.data.previewDigest;
      await rejected(
        reader,
        'propose_knowledge_merge',
        {
          source_id: sourceId,
          target_id: targetId,
          project_version: projectVersion,
          preview_digest: digest,
          idempotency_key: 'read-only-merge',
        },
        `${label} read-only merge`,
      );
      await rejected(
        reader,
        'invoke_action',
        {
          action_id: 'core.knowledge.merge.propose',
          input: { sourceId, targetId, projectVersion, previewDigest: digest, idempotencyKey: 'read-only-merge-generic' },
        },
        `${label} read-only generic merge`,
      );
    } finally {
      await closeMcpClient(reader);
      await closeMcpClient(writer);
    }
  }
  for (const id of [projectId, otherProjectId]) {
    assert.deepEqual(
      await persistence.read(reader => reader.listChangeSets(id, 100)),
      [],
      'denied native operations must not create ChangeSets',
    );
    assert.equal(await persistence.read(reader => reader.getKnowledgeNode(id, rejectedNode)), undefined);
  }
  assert.equal((await persistence.read(reader => reader.getKnowledgeNode(projectId, sourceId))).status, 'confirmed');
  assert.equal((await persistence.read(reader => reader.getProject(projectId))).version, projectVersion);
  assert.equal((await persistence.read(reader => reader.getProject(otherProjectId))).version, otherVersion);

  const preview = success(
    await http.client.callTool({
      name: 'preview_knowledge_merge',
      arguments: { source_id: sourceId, target_id: targetId, project_version: projectVersion },
    }),
    'native merge preview',
  );
  assert.equal(preview.snapshot.projectVersion, projectVersion);
  assert.equal(preview.data.projectVersion, projectVersion);
  assert.match(preview.data.previewDigest, /^[0-9a-f]{64}$/u);
  const proposalArgs = {
    source_id: sourceId,
    target_id: targetId,
    project_version: projectVersion,
    preview_digest: preview.data.previewDigest,
    idempotency_key: 'native-mcp-merge-once',
  };
  const proposed = success(
    await http.client.callTool({ name: 'propose_knowledge_merge', arguments: proposalArgs }),
    'native merge proposal',
  );
  const changeSet = proposed.data.changeSet;
  assert.equal(changeSet.status, 'proposed');
  assert.equal(changeSet.provenance.actorId, 'mcp:acceptance-mcp:owner');
  assert.equal(changeSet.provenance.details.origin, 'external-agent');
  assert.equal(changeSet.operations[0].type, 'knowledge.merge');
  assert.equal(
    (await persistence.read(reader => reader.getKnowledgeNode(projectId, sourceId))).status,
    'confirmed',
    'proposal must not mutate canonical Knowledge',
  );

  const replay = success(
    await http.client.callTool({ name: 'propose_knowledge_merge', arguments: proposalArgs }),
    'HTTP idempotent merge replay',
  );
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.changeSet.id, changeSet.id);
  const list = await http.client.callTool({ name: 'list_change_sets', arguments: {} });
  assert.ok(list.structuredContent.change_sets.some(item => item.change_set_id === changeSet.id && item.kind === 'knowledge'));
  const detail = success(
    await http.client.callTool({ name: 'get_change_set', arguments: { change_set_id: changeSet.id } }),
    'HTTP native ChangeSet detail',
  );
  assert.equal(detail.data.changeSet.id, changeSet.id);

  const forbiddenApproval = await apiRequest(host, `/api/v1/persistence/projects/${projectId}/changesets/${changeSet.id}/approve`, {
    method: 'POST',
    accessToken: host.credentials.mcp,
    body: { expectedVersion: changeSet.version },
  });
  assert.equal(forbiddenApproval.status, 403, 'external MCP bearer cannot approve a native ChangeSet');
  const forbiddenApply = await apiRequest(host, `/api/v1/persistence/projects/${projectId}/changesets/${changeSet.id}/apply`, {
    method: 'POST',
    accessToken: host.credentials.mcp,
    body: { expectedVersion: changeSet.version },
  });
  assert.equal(forbiddenApply.status, 403, 'external MCP bearer cannot apply a native ChangeSet');

  const approval = await fetch(`${host.base}/api/v1/persistence/projects/${projectId}/changesets/${changeSet.id}/approve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${host.credentials.owner}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: changeSet.version }),
  });
  assert.equal(approval.status, 200, await approval.text());
  const apply = await fetch(`${host.base}/api/v1/persistence/projects/${projectId}/changesets/${changeSet.id}/apply`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${host.credentials.owner}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: changeSet.version + 1 }),
  });
  const appliedBody = await apply.text();
  assert.equal(apply.status, 200, appliedBody);
  const applied = JSON.parse(appliedBody);
  assert.equal(applied.changeSet.status, 'applied');
  assert.ok(applied.results[0].auditId);
  const finalDetail = success(
    await http.client.callTool({ name: 'get_change_set', arguments: { change_set_id: changeSet.id } }),
    'HTTP applied ChangeSet receipt',
  );
  assert.equal(finalDetail.data.receipt.changeSet.id, changeSet.id);
  assert.equal((await persistence.read(reader => reader.getKnowledgeNode(projectId, sourceId))).status, 'retired');
  const target = await persistence.read(reader => reader.getKnowledgeNode(projectId, targetId));
  assert.equal(target.attributes.sourceFact, 'kept');
  assert.equal(target.attributes.targetFact, 'kept');

  const ordinaryVersion = (await persistence.read(reader => reader.getProject(projectId))).version;
  const proposedNodeId = randomUUID();
  const ordinaryArgs = {
    project_version: ordinaryVersion,
    idempotency_key: 'native-mcp-node-once',
    operations: [
      {
        type: 'knowledge.node.save',
        command: {
          projectId,
          id: proposedNodeId,
          type: 'person',
          name: 'MCP proposed person',
          attributes: {},
          status: 'proposed',
          expectedVersion: null,
        },
      },
    ],
  };
  const ordinary = success(await http.client.callTool({ name: 'propose_knowledge', arguments: ordinaryArgs }), 'ordinary native proposal');
  assert.equal(ordinary.snapshot.projectVersion, ordinaryVersion);
  assert.equal(ordinary.data.changeSet.provenance.details.projectVersion, ordinaryVersion);
  assert.equal(ordinary.data.changeSet.operations[0].command.id, proposedNodeId);
  assert.equal(await persistence.read(reader => reader.getKnowledgeNode(projectId, proposedNodeId)), undefined);
  const ordinaryReplay = success(
    await http.client.callTool({ name: 'propose_knowledge', arguments: ordinaryArgs }),
    'HTTP ordinary proposal replay',
  );
  assert.equal(ordinaryReplay.data.replayed, true);
  assert.equal(ordinaryReplay.data.changeSet.id, ordinary.data.changeSet.id);

  const anotherSource = randomUUID();
  const anotherTarget = randomUUID();
  await persistence.transaction(async tx => {
    await tx.saveKnowledgeNode({
      projectId,
      id: anotherSource,
      type: 'person',
      name: 'Stale source',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveKnowledgeNode({
      projectId,
      id: anotherTarget,
      type: 'person',
      name: 'Stale target',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
  });
  const staleVersion = (await persistence.read(reader => reader.getProject(projectId))).version;
  const stalePreview = success(
    await http.client.callTool({
      name: 'preview_knowledge_merge',
      arguments: { source_id: anotherSource, target_id: anotherTarget, project_version: staleVersion },
    }),
    'stale merge preview',
  );
  await persistence.transaction(tx =>
    tx.saveKnowledgeNode({
      projectId,
      id: anotherTarget,
      type: 'person',
      name: 'Changed target',
      attributes: {},
      status: 'confirmed',
      expectedVersion: 1,
    }),
  );
  const staleProposal = await http.client.callTool({
    name: 'propose_knowledge_merge',
    arguments: {
      source_id: anotherSource,
      target_id: anotherTarget,
      project_version: staleVersion,
      preview_digest: stalePreview.data.previewDigest,
      idempotency_key: 'native-mcp-merge-stale',
    },
  });
  assert.equal(errorCode(staleProposal, 'stale native merge proposal'), 'CONFLICT');
  assert.equal(providerProbe.callCount(), 0, 'native Knowledge Actions must not invoke a configured model provider');
});

async function waitUntil(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail(message);
}

async function startProviderProbe() {
  let calls = 0;
  const server = createNodeServer((request, response) => {
    calls += 1;
    request.resume();
    request.once('end', () => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'provider-probe-response',
          object: 'chat.completion',
          created: 0,
          model: 'admission-probe',
          choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolveListen();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    callCount: () => calls,
    close: () => new Promise((resolveClose, reject) => server.close(error => (error ? reject(error) : resolveClose()))),
  };
}

async function verifyCancellation(connection, host, label) {
  const controller = new AbortController();
  const inputText = 'あ'.repeat(300_000);
  const request = connection.client.callTool(
    {
      name: 'invoke_action',
      arguments: { action_id: 'nlp.analyze', input: { text: inputText } },
    },
    { signal: controller.signal },
  );
  await waitUntil(() => host.runtime.status('nlp').activeJobs > 0, 20_000, `${label} never reached the real NLP worker`);
  controller.abort(new Error('P08 integration cancellation'));
  const completed = await withDeadline(
    request.then(
      result => ({ result }),
      error => ({ error }),
    ),
    15_000,
    `${label} cancellation did not settle the MCP request`,
  );
  assert.ok('error' in completed || completed.result.isError === true, `${label} cancellation returned a successful result`);
  await waitUntil(() => host.runtime.status('nlp').activeJobs === 0, 15_000, `${label} cancellation did not stop the real worker job`);
}

async function verifyHttpDrain(connection, host) {
  const request = connection.client.callTool({
    name: 'invoke_action',
    arguments: { action_id: 'nlp.analyze', input: { text: 'あ'.repeat(300_000) } },
  });
  const requestOutcome = request.then(
    result => ({ result }),
    error => ({ error }),
  );
  await waitUntil(() => host.runtime.status('nlp').activeJobs > 0, 20_000, 'HTTP drain case never reached the real NLP worker');
  await withDeadline(host.close(), 15_000, 'host shutdown did not drain the in-flight MCP request');
  const outcome = await withDeadline(requestOutcome, 15_000, 'host shutdown did not settle the in-flight HTTP MCP request');
  assert.ok('error' in outcome || outcome.result.isError === true, 'shutdown must not return a successful in-flight result');
  assert.equal(host.runtime.status('nlp').activeJobs, 0, 'shutdown must leave no real worker jobs active');
}

test('[TEST-MCPV-006-001] MCP cancellation stops real NLP worker jobs through Streamable HTTP', {
  skip: !READY_MODULES.includes('nlp'),
  timeout: 120_000,
}, async t => {
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-mcp-cancellation-'));
  const usageDirectory = resolve(rootDir, 'host-history');
  let host;
  let http;
  t.after(async () => {
    await closeMcpClient(http);
    await host?.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  });

  const projectId = randomUUID();
  host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory,
    assignedProjects: [{ id: projectId, title: 'MCP cancellation acceptance' }],
  });
  http = await startHttpClient(host, projectId);

  await verifyCancellation(http, host, 'Streamable HTTP');
  await verifyHttpDrain(http, host);
});

test('[TEST-MCP-CORE-001-001] Streamable HTTP enforces external Assistant admission with a configured provider', {
  skip: !READY_MODULES.includes('assistant'),
  timeout: 120_000,
}, async t => {
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-mcp-first-admission-'));
  const usageDirectory = resolve(rootDir, 'host-history');
  const providerEnvNames = ['ARCADIA_LLM_PROVIDER', 'ARCADIA_LLM_MODEL', 'ARCADIA_LLM_BASE_URL', 'ARCADIA_LLM_API_KEY'];
  const previousProviderEnv = new Map(providerEnvNames.map(name => [name, process.env[name]]));
  const providerProbe = await startProviderProbe();
  process.env.ARCADIA_LLM_PROVIDER = 'openai-compatible';
  process.env.ARCADIA_LLM_MODEL = 'admission-probe';
  process.env.ARCADIA_LLM_BASE_URL = providerProbe.baseUrl;
  process.env.ARCADIA_LLM_API_KEY = 'integration-placeholder';
  let host;
  let http;
  t.after(async () => {
    await closeMcpClient(http);
    await host?.close().catch(() => undefined);
    await providerProbe.close();
    await rm(rootDir, { recursive: true, force: true });
    for (const [name, value] of previousProviderEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const projectId = randomUUID();
  host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory,
    assignedProjects: [{ id: projectId, title: 'MCP admission acceptance' }],
  });
  http = await startHttpClient(host, projectId);

  for (const [name, connection] of [['Streamable HTTP', http]]) {
    const actions = success(
      await connection.client.callTool({
        name: 'discover_actions',
        arguments: {},
      }),
      `${name} action discovery`,
    );
    assert.ok(actions.data.read.includes('core.status'));
    assert.equal(
      [...actions.data.read, ...actions.data.compute, ...actions.data.propose].some(id => id.startsWith('assistant.')),
      false,
      `${name} action catalog exposed Assistant`,
    );
    const status = success(
      await connection.client.callTool({
        name: 'invoke_action',
        arguments: { action_id: 'core.status', input: {} },
      }),
      `${name} Core status`,
    );
    assert.ok(status.snapshot && status.data);

    const unknownAssistant = await connection.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'assistant.future-generation', input: {} },
    });
    assert.equal(errorCode(unknownAssistant, `${name} unknown Assistant action`), 'ACTION_UNAVAILABLE');
    const catalog = await connection.client.listTools();
    assert.match(catalog.tools.find(tool => tool.name === 'discover_actions')?.description ?? '', /core\.hierarchy\.create/);
    assert.equal(
      catalog.tools.some(tool => tool.name === 'suggest_rewrite'),
      false,
      `${name} exposed the retired Assistant rewrite tool`,
    );
  }

  const bearerAction = await apiRequest(host, `/api/projects/${encodeURIComponent(projectId)}/actions/assistant.future-generation`, {
    method: 'POST',
    accessToken: host.credentials.mcp,
    body: { input: {} },
  });
  assert.equal(bearerAction.status, 403);
  assert.equal((await responseJson(bearerAction, 'direct bearer Assistant action')).code, 'external_agent_assistant_denied');
  const bearerHttp = await apiRequest(host, `/api/projects/${encodeURIComponent(projectId)}/modules/assistant/rewrite/stream`, {
    method: 'POST',
    accessToken: host.credentials.mcp,
    body: { sceneId: 'missing-scene', sentenceIndex: 0 },
  });
  // The Assistant rewrite stream route is retired (absent from the HTTP contract), so it is unreachable rather than denied.
  assert.equal(bearerHttp.status, 404);

  const proposal = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: {
        action_id: 'core.hierarchy.create',
        input: {
          kind: 'volume',
          id: 'mcp-proposed-volume',
          title: 'Proposed volume',
          idempotencyKey: 'mcp-admission-proposal',
        },
      },
    }),
    'MCP Core proposal',
  );
  assert.equal(proposal.data.changeSet.status, 'proposed');
  assert.equal(proposal.data.changeSet.provenance.details.origin, 'external-agent');
  assert.deepEqual(
    proposal.data.changeSet.operations.map(({ type }) => type),
    ['document.create'],
  );
  // Core actions answer the HTTP action route without the runtime; a propose-only credential gets identities there too.
  const limited = await apiRequest(host, `/api/projects/${encodeURIComponent(projectId)}/actions/core.hierarchy.create`, {
    method: 'POST',
    accessToken: host.credentials.proposer,
    body: { input: { kind: 'volume', id: 'mcp-proposed-volume', title: 'Proposed volume', idempotencyKey: 'mcp-admission-proposal' } },
  });
  assert.equal(limited.status, 200);
  assert.deepEqual((await responseJson(limited, 'propose-only Core action')).data, {
    proposalIds: [],
    changeSetId: proposal.data.changeSet.id,
    replayed: true,
  });
  const applyNative = async changeSet => {
    const path = `/api/v1/persistence/projects/${projectId}/changesets/${changeSet.id}`;
    for (const [operation, expectedVersion] of [
      ['approve', changeSet.version],
      ['apply', changeSet.version + 1],
    ]) {
      const response = await apiRequest(host, `${path}/${operation}`, {
        method: 'POST',
        accessToken: host.credentials.owner,
        body: { expectedVersion },
      });
      assert.equal(response.status, 200, await response.text());
    }
  };
  await applyNative(proposal.data.changeSet);
  const before = success(await http.client.callTool({ name: 'get_volume_tree', arguments: {} }), 'MCP hierarchy read');
  const description = success(
    await http.client.callTool({
      name: 'discover_actions',
      arguments: { action_id: 'core.hierarchy.update' },
    }),
    'MCP hierarchy update discovery',
  );
  assert.equal(description.data.effect, 'propose');
  const input = {
    target: { kind: 'volume', id: 'mcp-proposed-volume' },
    title: 'Renamed volume',
    projectVersion: before.snapshot.projectVersion,
    idempotencyKey: 'mcp-admission-update',
  };
  const validate = new Ajv2020({ strict: false }).compile(description.data.input_schema);
  assert.equal(validate(input), true, JSON.stringify(validate.errors));
  const update = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.hierarchy.update', input },
    }),
    'MCP hierarchy update proposal',
  );
  assert.equal(update.data.changeSet.status, 'proposed');
  assert.equal((await host.store.readTreeSnapshot(projectId)).tree.volumes[0].title, 'Proposed volume');
  await applyNative(update.data.changeSet);
  assert.equal((await host.store.readTreeSnapshot(projectId)).tree.volumes[0].title, 'Renamed volume');
  const listDocuments = async () =>
    success(
      await http.client.callTool({
        name: 'invoke_action',
        arguments: { action_id: 'core.documents', input: {} },
      }),
      'MCP document list',
    );
  const listed = await listDocuments();
  const volume = listed.data.documents.find(document => document.kind === 'volume');
  assert.ok(volume);
  const noteInput = {
    operation: 'create',
    parentId: volume.id,
    title: '新しいメモ',
    markdown: '内容',
    idempotencyKey: randomUUID(),
    projectVersion: listed.snapshot.projectVersion,
  };
  const noteProposal = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.note.change', input: noteInput },
    }),
    'MCP note create proposal',
  );
  assert.equal(noteProposal.data.changeSet.status, 'proposed');
  assert.ok(!(await listDocuments()).data.documents.some(document => document.kind === 'note'));
  await applyNative(noteProposal.data.changeSet);
  const note = (await listDocuments()).data.documents.find(document => document.kind === 'note');
  assert.equal(note?.title, noteInput.title);
  assert.equal(note?.parentId, volume.id);
  const invokeVocabulary = async (action_id, input) =>
    success(await http.client.callTool({ name: 'invoke_action', arguments: { action_id, input } }), `MCP ${action_id}`);
  const expression = await invokeVocabulary('core.vocabulary.save', { expression: '言葉を失う', idempotencyKey: randomUUID() });
  assert.equal(expression.data.changeSet.status, 'proposed');
  assert.equal((await invokeVocabulary('core.vocabulary.list', {})).data.total, 0);
  await applyNative(expression.data.changeSet);
  assert.equal((await invokeVocabulary('core.vocabulary.list', {})).data.entries[0].expression, '言葉を失う');
  const manuscript = await host.store.persistence.transaction(tx =>
    tx.createDocument({
      projectId,
      kind: 'note',
      title: 'メモ',
      orderKey: '1',
      markdown: '原稿 😀\n',
      authorId: 'owner',
      idempotencyKey: randomUUID(),
    }),
  );
  const saveAction = success(
    await http.client.callTool({
      name: 'discover_actions',
      arguments: { action_id: 'core.operation.save' },
    }),
    'raw Markdown save discovery',
  );
  assert.equal(saveAction.data.effect, 'propose');
  const readRaw = async revisionId =>
    success(
      await http.client.callTool({
        name: 'invoke_action',
        arguments: { action_id: 'core.manuscript-snapshot', input: { manuscriptId: manuscript.document.id, snapshotId: revisionId } },
      }),
      'MCP raw Markdown read',
    ).data.manuscriptSnapshot;
  const readStart = await readRaw(manuscript.revision.id);
  assert.equal(readStart.document.content, '原稿 😀\n');
  const saveKey = randomUUID();
  const saveProposal = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: {
        action_id: 'core.operation.save',
        input: {
          documentId: readStart.documentId,
          baseRevisionId: readStart.id,
          changes: [
            { fromUtf16: 0, toUtf16: 2, insert: '改稿' },
            { fromUtf16: readStart.document.totalUtf16, toUtf16: readStart.document.totalUtf16, insert: '追記' },
          ],
          idempotencyKey: saveKey,
        },
      },
    }),
    'MCP native Markdown proposal',
  );
  assert.equal(saveProposal.data.changeSet.status, 'proposed');
  assert.equal(saveProposal.data.changeSet.operations[0].type, 'document.save');
  assert.equal(
    (await host.store.persistence.read(reader => reader.getDocument(projectId, manuscript.document.id)))?.headRevisionId,
    manuscript.revision.id,
  );
  const { id, version } = saveProposal.data.changeSet;
  const changeSetRoute = `${host.base}/api/v1/persistence/projects/${projectId}/changesets/${id}`;
  const ownerTransition = (action, expectedVersion) =>
    fetch(`${changeSetRoute}/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${host.credentials.owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion }),
    });
  const approved = await ownerTransition('approve', version);
  assert.equal(approved.status, 200, await approved.text());
  const applied = await ownerTransition('apply', version + 1);
  const appliedText = await applied.text();
  assert.equal(applied.status, 200, appliedText);
  const result = JSON.parse(appliedText);
  assert.equal(result.changeSet.status, 'applied');
  const changed = await readRaw(result.results[0].revision.id);
  assert.equal(changed.document.content, '改稿 😀\n追記');
  const restored = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: {
        action_id: 'core.operation.restore',
        input: {
          documentId: changed.documentId,
          baseRevisionId: changed.id,
          sourceRevisionId: readStart.id,
          idempotencyKey: randomUUID(),
        },
      },
    }),
    'MCP restore proposal',
  );
  assert.equal(restored.data.changeSet.status, 'proposed');
  await applyNative(restored.data.changeSet);
  const restoredHistory = success(
    await http.client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.manuscript-snapshots', input: { manuscriptId: changed.documentId } },
    }),
    'MCP restored history',
  ).data;
  assert.equal(restoredHistory.snapshots.length, 3);
  assert.equal((await readRaw(restoredHistory.headRevisionId)).document.content, readStart.document.content);

  assert.equal(providerProbe.callCount(), 0, 'MCP dispatch and direct bearer paths must not call the configured model provider');
});

function rawMcpRequest(host, { path, headers = {}, body, method = 'POST' }) {
  const target = new URL(path, host.base);
  return new Promise((resolveRequest, rejectRequest) => {
    const request = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: { ...headers, ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }) },
      },
      response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolveRequest({ status: response.statusCode, headers: response.headers, text, json });
        });
      },
    );
    request.once('error', rejectRequest);
    request.end(body);
  });
}

test('[TEST-MCPV-006-006] MCP keeps concurrent requests, clients, principals and effects isolated on real Core and PostgreSQL', {
  timeout: 120_000,
}, async t => {
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-mcp-isolation-'));
  const projectA = randomUUID();
  const projectB = randomUUID();
  const projectC = randomUUID();
  const persistence = createPostgresPersistence(DATABASE_URL);
  const connections = [];
  const host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory: resolve(rootDir, 'host-history'),
    assignedProjects: [
      { id: projectA, title: 'Isolation A' },
      { id: projectB, title: 'Isolation B' },
    ],
    otherClientProjects: [{ id: projectC, title: 'Isolation C' }],
  });
  t.after(async () => {
    for (const connection of connections) await closeMcpClient(connection);
    await host.close().catch(() => undefined);
    await persistence.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const connect = async (projectId, token) => {
    const connection = await startHttpClient(host, projectId, token);
    connections.push(connection);
    return connection;
  };

  const nodeIds = { [projectA]: randomUUID(), [projectB]: randomUUID(), [projectC]: randomUUID() };
  await persistence.transaction(async tx => {
    for (const [projectId, id] of Object.entries(nodeIds)) {
      await tx.saveKnowledgeNode({
        projectId,
        id,
        type: 'person',
        name: `Isolation ${id}`,
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
    }
  });
  const changeSetCount = async projectId => (await persistence.read(reader => reader.listChangeSets(projectId))).length;
  const assertNoEffects = async label => {
    for (const projectId of [projectA, projectB, projectC])
      assert.equal(await changeSetCount(projectId), 0, `${label} created a ChangeSet in ${projectId}`);
  };

  // Independent clients on different projects and OAuth clients, interleaved on one host.
  const clientA = await connect(projectA, host.credentials.mcp);
  const clientB = await connect(projectB, host.credentials.mcp);
  const clientC = await connect(projectC, host.credentials.other);
  const targets = [
    [clientA, projectA],
    [clientB, projectB],
    [clientC, projectC],
  ];
  const interleaved = await Promise.all(
    Array.from({ length: 36 }, (_, index) => {
      const [connection, projectId] = targets[index % targets.length];
      return connection.client.callTool({ name: 'list_knowledge_nodes', arguments: { limit: 20 } }).then(result => ({ projectId, result }));
    }),
  );
  for (const { projectId, result } of interleaved) {
    const listed = success(result, 'interleaved nodes list');
    assert.equal(listed.snapshot.projectId, projectId, 'an interleaved request must keep its own project snapshot');
    assert.deepEqual(
      listed.data.nodes.map(node => node.id),
      [nodeIds[projectId]],
      "an interleaved request must not see another project's nodes",
    );
  }

  // Principal and client boundaries are enforced per request, before any tool runs.
  const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  const jsonHeaders = token => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  });
  const mcpPath = projectId => `/mcp?projectId=${projectId}`;
  const send = (projectId, token, extra = {}, body = initialize, method = 'POST') =>
    rawMcpRequest(host, { path: mcpPath(projectId), headers: { ...jsonHeaders(token), ...extra }, body, method });
  const denied = async (label, response, status, code) => {
    assert.equal(response.status, status, `${label}: expected HTTP ${status}, got ${response.status} ${response.text.slice(0, 200)}`);
    if (code) assert.equal(response.json?.code, code, `${label}: expected ${code}`);
  };
  await denied('other client on an assignment it does not hold', await send(projectA, host.credentials.other), 404, 'PROJECT_NOT_FOUND');
  await denied("MCP client on another client's assignment", await send(projectC, host.credentials.mcp), 404, 'PROJECT_NOT_FOUND');
  await denied('author principal on the MCP boundary', await send(projectA, host.credentials.owner), 401, 'OAUTH_TOKEN_INVALID');
  await denied(
    'anonymous request',
    await rawMcpRequest(host, { path: mcpPath(projectA), headers: { 'Content-Type': 'application/json' }, body: initialize }),
    401,
  );

  // Host, Origin and malformed protocol input are rejected without reaching a tool.
  const callBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'propose_knowledge',
      arguments: {
        project_version: 1,
        idempotency_key: 'must-not-run',
        operations: [
          {
            type: 'knowledge.node.save',
            command: {
              projectId: projectA,
              id: randomUUID(),
              type: 'person',
              name: 'Must not exist',
              attributes: {},
              status: 'proposed',
              expectedVersion: null,
            },
          },
        ],
      },
    },
  });
  await denied('spoofed Host', await send(projectA, host.credentials.mcp, { Host: 'attacker.example' }, callBody), 403, 'MCP_HOST_DENIED');
  await denied(
    'foreign Origin',
    await send(projectA, host.credentials.mcp, { Origin: 'https://attacker.example' }, callBody),
    403,
    'CORS_ORIGIN_DENIED',
  );
  await denied(
    'unsupported protocol version',
    await send(projectA, host.credentials.mcp, { 'MCP-Protocol-Version': '1999-01-01' }, callBody),
    400,
  );
  await denied('malformed JSON-RPC body', await send(projectA, host.credentials.mcp, {}, '{not json'), 400);
  await denied(
    'non-JSON content type',
    await send(projectA, host.credentials.mcp, { 'Content-Type': 'text/plain' }, callBody),
    415,
    'JSON_REQUIRED',
  );
  await denied('GET on the stateless endpoint', await send(projectA, host.credentials.mcp, {}, undefined, 'GET'), 405);
  await assertNoEffects('rejected transport input');

  // A replayed or guessed session identifier grants no state and returns none.
  const replayed = await send(projectA, host.credentials.mcp, { 'Mcp-Session-Id': randomUUID() });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.headers['mcp-session-id'], undefined, 'the endpoint must remain stateless');

  // Scope narrowing after a refresh-like replacement and independent revocation.
  const narrowed = host.issueToken(MCP_CLIENT, 'mcp:read');
  const narrowedClient = await connect(projectA, narrowed);
  success(await narrowedClient.client.callTool({ name: 'list_knowledge_nodes', arguments: { limit: 20 } }), 'narrowed read grant');
  const readOnlyProposal = await narrowedClient.client.callTool({
    name: 'propose_knowledge',
    arguments: JSON.parse(callBody).params.arguments,
  });
  assert.equal(readOnlyProposal.isError, true, 'a read-only grant must not propose');
  await assertNoEffects('read-only scope');
  host.revokeToken(host.credentials.mcp);
  await assert.rejects(
    clientA.client.listTools(undefined, { cacheMode: 'bypass' }),
    undefined,
    'a revoked token fails on its next request',
  );
  await assert.rejects(
    clientB.client.listTools(undefined, { cacheMode: 'bypass' }),
    undefined,
    'revocation applies to every request of that token',
  );
  success(
    await clientC.client.callTool({ name: 'list_knowledge_nodes', arguments: { limit: 20 } }),
    'other client after revoking one token',
  );
  success(
    await narrowedClient.client.callTool({ name: 'list_knowledge_nodes', arguments: { limit: 20 } }),
    'narrowed token after revoking its predecessor',
  );

  // Effects stay with the project and client that made the proposal.
  const proposal = success(
    await clientC.client.callTool({
      name: 'propose_knowledge',
      arguments: {
        project_version: (await persistence.read(reader => reader.getProject(projectC))).version,
        idempotency_key: 'isolated-effect',
        operations: [
          {
            type: 'knowledge.node.save',
            command: {
              projectId: projectC,
              id: randomUUID(),
              type: 'person',
              name: 'Client C proposal',
              attributes: {},
              status: 'proposed',
              expectedVersion: null,
            },
          },
        ],
      },
    }),
    'client C proposal',
  );
  assert.equal(proposal.data.changeSet.status, 'proposed');
  assert.equal(await changeSetCount(projectC), 1);
  assert.equal(await changeSetCount(projectA), 0);
  assert.equal(await changeSetCount(projectB), 0);

  // Protocol rejection before and after the token expiry instant.
  const expiring = host.issueToken(MCP_CLIENT, 'mcp:read', { ttlSeconds: 30 });
  const beforeExpiry = await send(projectA, expiring);
  assert.equal(beforeExpiry.status, 200, 'a token before expiry is admitted');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 });
  try {
    await denied('token after expiry', await send(projectA, expiring), 401, 'OAUTH_TOKEN_INVALID');
  } finally {
    t.mock.timers.reset();
  }
});

test('[TEST-MCPV-006-007] HTTP clients isolate clients, revoke and expire tokens, refuse unknown tools and expose no author approval', {
  skip: !READY_MODULES.includes('nlp'),
  timeout: 120_000,
}, async t => {
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-mcp-isolation-'));
  const projectA = randomUUID();
  const projectB = randomUUID();
  const projectC = randomUUID();
  const persistence = createPostgresPersistence(DATABASE_URL);
  const connections = [];
  const host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory: resolve(rootDir, 'host-history'),
    assignedProjects: [
      { id: projectA, title: 'Isolation A' },
      { id: projectB, title: 'Isolation B' },
    ],
    otherClientProjects: [{ id: projectC, title: 'Isolation C' }],
  });
  t.after(async () => {
    for (const connection of connections) await closeMcpClient(connection);
    await host.close().catch(() => undefined);
    await persistence.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const open = async (start, projectId, token) => {
    const connection = await start(host, projectId, token);
    connections.push(connection);
    return connection;
  };
  const nodeIds = { [projectA]: randomUUID(), [projectB]: randomUUID(), [projectC]: randomUUID() };
  await persistence.transaction(async tx => {
    for (const [projectId, id] of Object.entries(nodeIds)) {
      await tx.saveKnowledgeNode({
        projectId,
        id,
        type: 'person',
        name: `Isolation ${id}`,
        attributes: {},
        status: 'confirmed',
        expectedVersion: null,
      });
    }
  });
  const changeSetCount = async projectId => (await persistence.read(reader => reader.listChangeSets(projectId))).length;
  const assertNoEffects = async label => {
    for (const projectId of [projectA, projectB, projectC])
      assert.equal(await changeSetCount(projectId), 0, `${label} created a ChangeSet in ${projectId}`);
  };
  const list = connection => connection.client.callTool({ name: 'list_knowledge_nodes', arguments: { limit: 20 } });

  // Independent clients on different projects and OAuth clients, interleaved.
  const httpA = await open(startHttpClient, projectA, host.credentials.mcp);
  const httpB = await open(startHttpClient, projectB, host.credentials.mcp);
  const httpC = await open(startHttpClient, projectC, host.credentials.other);
  const targets = [
    [httpA, projectA],
    [httpB, projectB],
    [httpC, projectC],
  ];
  const interleaved = await Promise.all(
    Array.from({ length: 30 }, (_, index) => {
      const [connection, projectId] = targets[index % targets.length];
      return list(connection).then(result => ({ projectId, result }));
    }),
  );
  for (const { projectId, result } of interleaved) {
    const listed = success(result, 'interleaved HTTP nodes list');
    assert.equal(listed.snapshot.projectId, projectId, 'an HTTP request must keep its own project snapshot');
    assert.deepEqual(
      listed.data.nodes.map(node => node.id),
      [nodeIds[projectId]],
      "an HTTP request must not see another project's nodes",
    );
  }

  // A client that does not hold the assignment is refused by the API before any tool is reachable.
  for (const [projectId, token] of [
    [projectA, host.credentials.other],
    [projectC, host.credentials.mcp],
  ]) {
    const refused = await apiRequest(host, `/mcp?projectId=${projectId}`, { accessToken: token });
    assert.equal(refused.status, 404, "a client must not reach another client's assignment");
  }

  // The author-visible tool surface has no approval or application of a ChangeSet on either transport.
  const http = httpA;
  for (const [label, connection] of [['Streamable HTTP', http]]) {
    const names = (await connection.client.listTools(undefined, { cacheMode: 'bypass' })).tools.map(tool => tool.name);
    assert.deepEqual(
      names.filter(name => /approve|apply|reject|publish/iu.test(name)),
      [],
      `${label} must expose no approval or apply tool`,
    );
    for (const actionId of ['core.changeset.approve', 'core.changeset.apply', 'core.changeset.reject']) {
      assert.equal(
        errorCode(
          await connection.client.callTool({
            name: 'invoke_action',
            arguments: { action_id: actionId, input: {} },
          }),
          `${label} ${actionId}`,
        ),
        'ACTION_UNAVAILABLE',
      );
    }
    // Unknown tools fail at the protocol layer, run nothing and leave the connection usable.
    await assert.rejects(
      connection.client.callTool({ name: 'no.such.tool', arguments: {} }),
      error => error?.code === -32602 && /no\.such\.tool.*not found/iu.test(error.message),
      `${label} unknown tool must be JSON-RPC -32602`,
    );
    assert.equal(
      errorCode(
        await connection.client.callTool({
          name: 'invoke_action',
          arguments: { action_id: 'no.such.action', input: {} },
        }),
        `${label} unknown action`,
      ),
      'ACTION_UNAVAILABLE',
    );
    success(await list(connection), `${label} after unknown tool`);
  }
  await assertNoEffects('unknown or author-only tool calls');

  // Revocation and expiry apply per request over HTTP, without touching other connections.
  const refusalCode = async token => {
    const refused = await apiRequest(host, `/mcp?projectId=${projectA}`, { accessToken: token });
    assert.equal(refused.status, 401);
    return (await responseJson(refused, 'refused MCP request')).code;
  };
  const revocable = host.issueToken(MCP_CLIENT, 'mcp:read');
  const revocableClient = await open(startHttpClient, projectA, revocable);
  success(await list(revocableClient), 'HTTP before revoke');
  host.revokeToken(revocable);
  await assert.rejects(list(revocableClient), 'a revoked token is refused on the next request');
  assert.equal(await refusalCode(revocable), 'OAUTH_TOKEN_INACTIVE');
  success(await list(httpA), 'unrelated connection after another token was revoked');
  const expiring = host.issueToken(MCP_CLIENT, 'mcp:read', { ttlSeconds: 30 });
  const expiringClient = await open(startHttpClient, projectA, expiring);
  success(await list(expiringClient), 'HTTP before expiry');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 });
  try {
    await assert.rejects(list(expiringClient), 'an expired token is refused on the next request');
    assert.equal(await refusalCode(expiring), 'OAUTH_TOKEN_INVALID');
    success(await list(httpA), 'unrelated connection after another token expired');
  } finally {
    t.mock.timers.reset();
  }

  // A client-side request timeout cancels the call and stops the real worker on both transports.
  for (const [label, connection] of [['Streamable HTTP', http]]) {
    const timedOut = connection.client
      .callTool(
        {
          name: 'invoke_action',
          arguments: { action_id: 'nlp.analyze', input: { text: 'あ'.repeat(300_000) } },
        },
        { timeout: 1_500 },
      )
      .then(
        result => ({ result }),
        error => ({ error }),
      );
    await waitUntil(() => host.runtime.status('nlp').activeJobs > 0, 20_000, `${label} timeout case never reached the real NLP worker`);
    const outcome = await withDeadline(timedOut, 20_000, `${label} request timeout did not settle`);
    assert.ok('error' in outcome, `${label} request timeout must reject, got ${JSON.stringify(outcome.result?.structuredContent)}`);
    assert.equal(
      outcome.error?.code,
      'REQUEST_TIMEOUT',
      `${label} must fail with the SDK request timeout, not a transport or internal error: ${outcome.error?.message}`,
    );
    assert.equal(outcome.error?.data?.timeout, 1_500, `${label} timeout must report the requested limit`);
    await waitUntil(() => host.runtime.status('nlp').activeJobs === 0, 15_000, `${label} timeout left a real worker job active`);
    success(await list(connection), `${label} after request timeout`);
  }
  await assertNoEffects('isolation, timeout and revocation');
});

test('get_writing_context returns purpose-specific writing context from one PostgreSQL snapshot', {
  skip: !READY_MODULES.includes('story'),
  timeout: 120_000,
}, async t => {
  const rootDir = await mkdtemp(resolve(tmpdir(), 'codexia-writing-context-pg-'));
  const persistence = createPostgresPersistence(DATABASE_URL);
  let host;
  let http;
  let readOnly;
  t.after(async () => {
    await closeMcpClient(http);
    await closeMcpClient(readOnly);
    await host?.close().catch(() => undefined);
    await persistence.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  const project = { id: randomUUID(), title: `Writing context ${randomUUID()}` };
  const foreign = { id: randomUUID(), title: `Foreign work ${randomUUID()}` };
  host = await startAdmissionHost({
    cacheDirectory: resolve(rootDir, 'module-cache'),
    usageDirectory: resolve(rootDir, 'host-history'),
    assignedProjects: [project],
    otherClientProjects: [foreign],
  });
  const ids = Object.fromEntries(['volume', 'chapter', 'first', 'empty', 'last', 'foreignScene'].map(name => [name, randomUUID()]));
  const createDocument = (transaction, projectId, documentId, kind, title, orderKey, markdown, parentId) =>
    transaction.createDocument({
      projectId,
      documentId,
      ...(parentId ? { parentId } : {}),
      kind,
      title,
      orderKey,
      markdown,
      authorId: 'writing-context-acceptance',
      idempotencyKey: randomUUID(),
    });
  const firstText = '彼は言葉を失う。扉が閉じた。星野は灯りを見た。『俺が行く。』';
  const lastText = '翌朝、雨だった。水原は窓を見た。『私が開けます。』';
  await persistence.transaction(async transaction => {
    await createDocument(transaction, project.id, ids.volume, 'volume', 'Volume', '0001', '');
    await createDocument(transaction, project.id, ids.chapter, 'chapter', 'Chapter', '0001', '', ids.volume);
    for (const [id, title, orderKey, markdown] of [
      [ids.first, 'First', '0001', firstText],
      [ids.empty, 'Empty', '0002', ''],
      [ids.last, 'Last', '0003', lastText],
    ]) {
      await createDocument(transaction, project.id, id, 'scene', title, orderKey, markdown, ids.chapter);
    }
    const firstLogicalId = 'sc-writing-first';
    for (const [key, appears, logicalId] of [
      [ids.first, ['char-uma'], firstLogicalId],
      [ids.empty, ['char-missing']],
      [ids.last, ['char-aoi']],
    ]) {
      await transaction.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.document-paths',
        key,
        expectedVersion: null,
        value: { metadata: { appears, ...(logicalId ? { id: logicalId } : {}) } },
      });
    }
    for (const [id, name, firstPerson] of [
      ['char-uma', '星野', '俺'],
      ['char-aoi', '水原', '私'],
    ]) {
      await transaction.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.artifacts',
        key: `bible/characters/${id}/profile.yaml`,
        expectedVersion: null,
        value: { content: `id: ${id}\ntype: character\nname: ${name}\nvoicePatterns:\n  firstPerson: [${firstPerson}]\n` },
      });
    }
    await createDocument(transaction, foreign.id, ids.foreignScene, 'scene', 'Foreign', '0001', 'FOREIGN-SECRET');
  });

  http = await startHttpClient(host, project.id);
  const call = async (name, args) => success(await http.client.callTool({ name, arguments: args }), `MCP ${name}`);
  const saved = await call('invoke_action', {
    action_id: 'core.vocabulary.save',
    input: {
      expression: '沈黙する',
      rating: 'avoid',
      memo: '余韻に合わせて選ぶ',
      source: { documentId: ids.first, fromUtf16: 2, toUtf16: 7, quote: '言葉を失う' },
      idempotencyKey: randomUUID(),
    },
  });
  const changeSet = saved.data.changeSet;
  const changeSetPath = `/api/v1/persistence/projects/${project.id}/changesets/${changeSet.id}`;
  for (const [operation, expectedVersion] of [
    ['approve', changeSet.version],
    ['apply', changeSet.version + 1],
  ]) {
    const response = await apiRequest(host, `${changeSetPath}/${operation}`, {
      method: 'POST',
      accessToken: host.credentials.owner,
      body: { expectedVersion },
    });
    assert.equal(response.status, 200, await response.text());
  }

  await persistence.transaction(async transaction => {
    for (let index = 0; index < 105; index++) {
      await transaction.saveModuleRecord({
        projectId: project.id,
        moduleId: 'vocabulary',
        key: randomUUID(),
        expectedVersion: null,
        value: { expression: `未評価${index}` },
      });
    }
    await transaction.saveModuleRecord({
      projectId: project.id,
      moduleId: 'vocabulary',
      key: randomUUID(),
      expectedVersion: null,
      value: { expression: '扉が閉じた', rating: 'like' },
    });
  });

  const inventory = input => call('invoke_action', { action_id: 'core.vocabulary.list', input });
  const legacyPage = (await inventory({})).data;
  assert.equal(legacyPage.total, 107);
  assert.deepEqual(
    legacyPage.entries.filter(entry => entry.rating).map(entry => entry.expression),
    ['扉が閉じた'],
  );
  const page = (await inventory({ ratedOnly: true, preferredDocumentIds: [ids.first], limit: 1 })).data;
  assert.equal(page.total, 2);
  assert.equal(page.entries[0].expression, '沈黙する');
  const nextPage = (await inventory({ ratedOnly: true, preferredDocumentIds: [ids.first], offset: 1, limit: 1 })).data;
  assert.equal(nextPage.entries[0].expression, '扉が閉じた');

  const context = (sceneId, purpose, extra = {}) => call('get_writing_context', { scene_id: sceneId, purpose, ...extra });
  const values = (result, kind) => result.data.parts.filter(part => part.kind === kind).map(part => part.value);

  const continuation = await context(ids.empty, 'continuation');
  assert.equal(values(continuation, 'manuscript')[0].text, '');
  assert.equal(values(continuation, 'previous-scene-tail')[0].sceneId, 'sc-writing-first');
  assert.equal(values(continuation, 'next-scene-head')[0].text, lastText);
  assert.equal(values(continuation, 'entity')[0].entityId, 'char-uma');
  const [vocabulary] = values(continuation, 'vocabulary');
  assert.equal(vocabulary.rating, 'avoid');
  assert.equal(vocabulary.memo, '余韻に合わせて選ぶ');
  assert.deepEqual(vocabulary.usedIn, []);
  assert.equal(vocabulary.source.documentId, ids.first);
  assert.deepEqual(values(continuation, 'declared-voice')[0].patterns, { firstPerson: ['俺'] });
  assert.deepEqual(
    values(continuation, 'vocabulary').map(value => value.expression),
    ['沈黙する', '扉が閉じた'],
  );
  assert.equal(vocabulary.source.state, 'current');
  assert.equal(vocabulary.source.quote, '言葉を失う');
  assert.ok(continuation.data.gaps.some(gap => gap.code === 'target-manuscript-empty'));
  assert.ok(continuation.data.gaps.some(gap => gap.code === 'linked-entity-missing' && gap.entityId === 'char-missing'));

  // The cited neighbor is readable again at the revision the package named.
  const previous = values(continuation, 'previous-scene-tail')[0];
  const source = await call('get_scene_context', { scene_id: previous.sceneId });
  assert.equal(source.data.manuscriptFileRevision, previous.revision);
  assert.ok(source.data.manuscript.body.endsWith(previous.text));
  assert.deepEqual(source.snapshot, continuation.snapshot);

  const revision = await context('sc-writing-first', 'revision');
  assert.equal(values(revision, 'manuscript')[0].text, firstText);
  assert.ok(revision.data.gaps.some(gap => gap.code === 'no-previous-scene'));

  const bounded = await context(ids.last, 'revision', { budget: 256 });
  assert.ok(bounded.data.used <= 256);
  assert.ok(bounded.data.omitted > 0);
  assert.ok(bounded.data.omissions.every(item => item.reason));

  const crossWork = await http.client.callTool({
    name: 'get_writing_context',
    arguments: { scene_id: ids.foreignScene, purpose: 'revision' },
  });
  errorCode(crossWork, 'another work scene');
  assert.doesNotMatch(JSON.stringify(crossWork), /FOREIGN-SECRET/u);
  await assert.rejects(startHttpClient(host, foreign.id), 'an unassigned work must not be reachable');

  readOnly = await startHttpClient(host, project.id, host.credentials.reader);
  success(
    await readOnly.client.callTool({
      name: 'get_writing_context',
      arguments: { scene_id: ids.empty, purpose: 'continuation' },
    }),
    'read scope writing context',
  );

  await host.runtime.disable('assistant');
  if (READY_MODULES.includes('speaker')) {
    const profilesRequest = {
      action_id: 'speaker.voice.profiles',
      input: { sceneIds: ['sc-writing-first', ids.last], characterIds: ['char-uma', 'char-aoi'] },
    };
    errorCode(await readOnly.client.callTool({ name: 'invoke_action', arguments: profilesRequest }), 'read scope has no compute');
    const selected = await call('invoke_action', profilesRequest);
    assert.deepEqual(selected.data.selection.snapshot, continuation.snapshot);
    assert.deepEqual(
      selected.data.selection.scenes.map(scene => scene.sceneId),
      ['sc-writing-first', ids.last],
    );
    assert.deepEqual(
      selected.data.selection.characters.map(person => person.sampleCount),
      [1, 1],
    );
    const example = selected.data.selection.characters[0].examples[0];
    assert.equal(example.source.revision, vocabulary.source.revisionId);
    assert.equal(example.source.path, previous.path);
    assert.equal(example.text, '『俺が行く。』');
    await host.runtime.disable('speaker');
    await context(ids.empty, 'continuation');
  }

  // Modules that declare a dependency on Story stop first.
  await host.runtime.disable('semantic');
  await host.runtime.disable('story');
  const stopped = await http.client.callTool({
    name: 'get_writing_context',
    arguments: { scene_id: ids.first, purpose: 'revision' },
  });
  assert.equal(errorCode(stopped, 'disabled Story'), 'MODULE_UNAVAILABLE');
  success(await http.client.callTool({ name: 'invoke_action', arguments: { action_id: 'core.status', input: {} } }), 'MCP Core status');
});
