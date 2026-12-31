import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { withHostLock } from '../engine/lock.mjs';
import { ansibleRunner, initialFrontendPublisher, lifecyclePort, normalFrontendPublisher } from '../engine/ports.mjs';
import { runDeployment } from '../engine/run.mjs';
import { changeInfrastructure, importObservedResources, withPrivateDirectory } from '../engine/tofu.mjs';
import { zipOf } from '../engine/zip-fixture.mjs';
import { planFromObservations } from '../preflight/observe.mjs';

// The guided session driven end to end: the real Local Bootstrap session, the real engine (Admission, Preflight,
// host lock, phases), the real Ansible/lifecycle/Frontend adapters. The only substitutes are executables at the
// process boundary (`ansible-playbook` mutating a world file) and the Cloudflare edge client that records uploads.
export const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
export const h = c => c.repeat(64);
export const digest = c => `sha256:${c.repeat(64)}`;
const schemaFingerprint = `sha256:${h('b')}`;
const directSchemaPlan = {
  from: `sha256:${h('8')}`,
  target: schemaFingerprint,
  steps: 0,
  digest: `sha256:${h('7')}`,
  stepsDigest: `sha256:${h('6')}`,
  destructive: false,
  auth: false,
  changes: [],
  operations: [],
};
export const schema = digest('c');
export const installedImage = `ghcr.io/yohn-jp/codexia-backend@${digest('a')}`;
export const identity = (sourceSha, extra = {}) => ({
  format: 'codexia-backend-identity/v1',
  version: '0.1.2',
  sourceSha,
  profile: 'full',
  platform: 'linux/amd64',
  migrationFingerprint: schemaFingerprint,
  persistenceFormat: 1,
  apiEpoch: 1,
  ...extra,
});

const fakeAnsible = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const stage = (/codexia_stage=([\\w-]+)/.exec(args.join(' ')) ?? [])[1] ?? args.find(arg => arg.startsWith('deploy/ansible/')).split('/').pop();
const vars = JSON.parse(fs.readFileSync(args[args.indexOf('--extra-vars') + 1].slice(1), 'utf8'));
process.stdout.write('TASK [fixture: ' + stage + ']\\n');
fs.appendFileSync(process.env.WORLD + '.calls', JSON.stringify({ stage, locked: fs.existsSync('/proc/self/fd/9'), vars }) + '\\n');
const world = JSON.parse(fs.readFileSync(process.env.WORLD, 'utf8'));
const schemaFingerprint = ${JSON.stringify(schemaFingerprint)};
const apiRuntime = running => {
  const topology = world.host.topology ??= {};
  topology.containers = { ...topology.containers, 'codexia-api': running };
  topology.containerHashes ??= {};
  if (running) topology.containerHashes['codexia-api'] = 'e'.repeat(64);
  else delete topology.containerHashes['codexia-api'];
  topology.systemUnits = { ...topology.systemUnits, gateState: running ? 'open' : 'closed' };
};
if (stage === 'deploy') {
  const certificate = vars.codexia_deployment_certificate;
  if (world.host.database.schemaPlan && vars.codexia_database_schema_change_approved) {
    const change = vars.codexia_expected_schema_change;
    if (change.target !== certificate.identity.migrationFingerprint) process.exit(7);
    world.host.database.schemaPlan = { ...world.host.database.schemaPlan,
      from: change.target, target: change.target, steps: 0, destructive: false, auth: false };
  }
  world.host.backend = { state: 'running', writer: { image: certificate.image, identity: certificate.identity, authMode: 'better-auth' } };
  apiRuntime(true);
  world.edge.backend = { name: 'codexia', version: certificate.identity.version, profile: 'full', apiEpoch: 1, standaloneOAuth: true };
  fs.writeFileSync(process.env.STATE + '/deployed-release.json', JSON.stringify({ image: certificate.image }));
}
fs.writeFileSync(process.env.WORLD, JSON.stringify(world));
`;

export function scenario(kind, { frontendConfiguration = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-int-'));
  const gitEnv = {
    PATH: process.env.PATH,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv });
  git('init', '-q', '-b', 'main');
  const commit = (file, message) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), message + Math.random());
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  commit('docs/readme.md', 'base');
  commit('app/src/main.tsx', 'previous frontend');
  const previous = commit('packages/api/src/server.ts', 'previous backend');
  commit('app/src/main.tsx', 'frontend');
  const main = commit('packages/api/src/server.ts', 'backend');
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { mode: 0o700 });
  const world = path.join(dir, 'world.json');
  const binary = path.join(dir, 'ansible-playbook');
  fs.writeFileSync(binary, fakeAnsible, { mode: 0o700 });
  const archiveFiles = { 'index.html': '<html>certified</html>', _headers: '/*\n  X-Test: 1\n', _redirects: '/ /index.html 200\n' };
  const frontendIdentity = {
    format: 'codexia-frontend-identity/v1',
    version: '0.1.2',
    sourceSha: main,
    profile: 'full',
    apiEpoch: 1,
    ...frontendConfiguration,
  };
  const archive = zipOf({ ...archiveFiles, 'desktop/update-identity.json': JSON.stringify(frontendIdentity) });
  const archiveSha256 = createHash('sha256').update(archive).digest('hex');
  const certificate = {
    format: 'codexia-backend-deployment-certificate/v1',
    verifiedMainSha: main,
    verifiedMainTree: 'c'.repeat(40),
    verifyRun: { event: 'push', branch: 'main', conclusion: 'success', ...target, headSha: main, id: 100, attempt: 1 },
    producer: {
      event: 'workflow_run',
      sourceSha: main,
      sourceTree: 'c'.repeat(40),
      runId: 101,
      attempt: 1,
      artifactId: 102,
      artifactDigest: digest('e'),
      receipt: {
        format: 'codexia-backend-build/v1',
        ...target,
        event: 'workflow_run',
        sourceSha: main,
        sourceTree: 'c'.repeat(40),
        workflowRunId: 101,
        workflowRunNumber: 4,
        version: '0.1.2',
        artifacts: { full: { id: 102, digest: digest('e'), producerAttempt: 1, archiveSha256: 'e'.repeat(64) } },
      },
    },
    image: `ghcr.io/yohn-jp/codexia-backend@${digest('f')}`,
    identity: identity(main),
  };
  const oldIdentity = identity(previous, { version: '0.1.1' });
  const database = {
    state: 'initialized',
    clusterId: '123',
    schemaPlan: { ...directSchemaPlan },
    authState: 'ready',
    authSchemaSha256: schema,
    ownerBindingSha256: digest('d'),
  };
  const old = { ...frontendIdentity, sourceSha: previous, version: '0.1.1' };
  const worlds = {
    r8: {
      host: {
        H: 'ready',
        database,
        backend: { state: 'running', writer: { image: installedImage, identity: oldIdentity, authMode: 'better-auth' } },
        releaseCertificate: { image: installedImage, identity: oldIdentity, verifiedMainSha: previous },
        topology: { systemUnits: { gateState: 'open' } },
      },
      edge: {
        deployment: { versionId: 'v1' },
        frontendState: 'running',
        frontend: old,
        frontendArtifactDigest: h('1'),
        backend: { name: 'codexia', version: '0.1.1', profile: 'full', apiEpoch: 1, standaloneOAuth: true },
      },
    },
    r5: {
      host: {
        H: 'ready',
        database: {
          ...database,
          authState: 'pending',
          setupImage: certificate.image,
          databaseOid: '456',
          bootstrapIntent: { clusterId: '123', databaseOid: '456', image: certificate.image },
          ownerSetupCheckpoint: {
            setupMarkerPresent: true,
            grantBindingSha256: null,
          },
        },
        backend: { state: 'setup', containerSha256: 'c'.repeat(64) },
        topology: { secretHashes: { 'codexia-auth-secret': h('1') }, systemUnits: { gateState: 'open' } },
      },
      edge: { deployment: null, frontendState: 'absent', frontend: null, backend: null, routesReady: true },
    },
    r4: {
      host: { H: 'absent', database: { state: 'absent', authState: 'absent' }, backend: { state: 'absent' }, topology: {} },
      edge: { deployment: null, frontendState: 'absent', frontend: null, backend: null },
    },
  };
  fs.writeFileSync(world, JSON.stringify(worlds[kind]));
  if (kind === 'r8') fs.writeFileSync(path.join(state, 'deployed-release.json'), JSON.stringify({ image: installedImage }));
  const readWorld = () => JSON.parse(fs.readFileSync(world, 'utf8'));
  const calls = () =>
    fs.existsSync(`${world}.calls`)
      ? fs
          .readFileSync(`${world}.calls`, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
      : [];
  const uploads = [];
  const hostCalls = [];
  const edge = {
    stage: async input => {
      uploads.push(input);
      return { versionId: 'v2', tag: 't' };
    },
    deployNormalVersion: async () => {
      const value = readWorld();
      value.edge = {
        ...value.edge,
        deployment: { versionId: 'v2' },
        frontend: frontendIdentity,
        frontendArtifactDigest: archiveSha256,
        ...(kind === 'r5' || kind === 'r4' ? { frontendState: 'running', routesReady: true } : {}),
      };
      fs.writeFileSync(world, JSON.stringify(value));
    },
  };
  edge.deployForOwnerEnrollment = edge.deployNormalVersion;
  edge.observeLifecycle = async () => (await observeWorld()).edge;
  const baseEnvironment = { PATH: process.env.PATH, WORLD: world, STATE: state };
  const observeWorld = async () => {
    const value = readWorld();
    const at = deps.clock().toISOString();
    return {
      host: {
        format: 'codexia-lifecycle-host/v1',
        hostId: h('a'),
        M: 'ready',
        observedAt: at,
        transaction: null,
        topology: {},
        ...value.host,
      },
      // A served Worker reports the archive tag of its version; a case that observes another artifact states it.
      edge: {
        observedAt: at,
        origin: 'https://example.test',
        ingressDigest: digest('e'),
        ingressConverged: true,
        ...(value.edge.frontendState === 'running' && { frontendArtifactDigest: archiveSha256 }),
        ...value.edge,
      },
      hostPinSha256: h('f'),
      authSchemaQuery: 'select 1',
    };
  };
  const notices = [];
  const ui = { notice: line => notices.push(line), approve: async () => false };
  const release = {
    summary: { sourceSha: main, backendImage: certificate.image, frontendSha256: archiveSha256 },
    cleanup: async () => {},
    admission: {
      certificate,
      expectedMainSha: main,
      main,
      git,
      frontend: {
        archive,
        certifiedArchiveSha256: archiveSha256,
        identity: frontendIdentity,
        certifiedSourceSha: main,
        producer: { artifactDigest: archiveSha256, runId: 1, producerAttempt: 1, artifactId: 2 },
      },
      bootstrapRelease: { archiveSha256: h('b') },
      verifyRelease: async () => ({ archiveSha256: h('b'), sourceSha: main, ...target }),
    },
  };
  const revealed = [];
  // The Backend deployment runs against the same world file as the fake playbooks and records the same call.
  // The fixed target operations (secrets, base, Auth) are substituted at the same process boundary. On a resume without
  // the host stage, the Auth operation is what consumes the retained bootstrap checkpoint in the world.
  const hostProgram = async ({ operation, request }) => {
    const current = readWorld();
    const stage = operation === 'owner' ? 'owner-setup' : operation;
    fs.appendFileSync(
      `${world}.calls`,
      `${JSON.stringify({ stage, operation: request.operation, request, vars: request.variables, locked: true })}\n`,
    );
    if (operation === 'configure-host') {
      current.host.H = 'partial';
      current.host.topology.hostReadyExceptConnector = true;
    } else if (operation === 'managed-secrets' || operation === 'base-secrets') {
      current.host.topology.secrets = { 'codexia-postgres-admin-password': true, 'codexia-postgres-app-password': true };
    } else if (operation === 'base-runtime') {
      current.host.H = 'partial';
      current.host.topology.hostReadyExceptConnector = true;
      current.host.topology.systemUnits = { gateState: 'closed' };
      current.host.database = {
        ...current.host.database,
        state: 'initialized',
        clusterId: current.host.database.clusterId ?? '123',
        databaseOid: current.host.database.databaseOid ?? '456',
        schemaPlan: directSchemaPlan,
      };
    } else if (operation === 'auth-runtime') {
      const setupImage = baseEnvironment.SETUP_IMAGE ?? request.variables.codexia_auth_bootstrap_image;
      const { emptyAuthSchema: _, ...database } = current.host.database;
      current.host.database = {
        ...database,
        schemaPlan: directSchemaPlan,
        authState: 'pending',
        authSchemaSha256: schema,
        ownerBindingSha256: request.variables.codexia_expected_bootstrap_resume ? null : digest('d'),
        setupImage,
        bootstrapIntent: { clusterId: database.clusterId, databaseOid: database.databaseOid, image: setupImage },
        ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: null },
      };
    } else if (operation === 'owner' && request.operation.startsWith('owner-setup') && !baseEnvironment.NO_HANDOFF) {
      current.host.database.ownerSetupCheckpoint = { setupMarkerPresent: true, grantBindingSha256: 'a'.repeat(64) };
      current.host.backend = { state: 'setup', containerSha256: 'c'.repeat(64) };
      current.host.topology = { ...current.host.topology, systemUnits: { gateState: 'open' } };
    } else if (operation === 'owner' && request.operation === 'prepare-activation') {
      assert.equal(current.host.database.authState, 'unprepared');
      current.host.database = { ...current.host.database, authState: 'ready', settingsSha256: 'd'.repeat(64) };
      current.host.backend = { state: 'absent' };
      current.host.topology = { ...current.host.topology, systemUnits: { gateState: 'closed' } };
    }
    if (operation === 'backup-release') return { selected: false, provisioningPending: false, changed: false, fenced: false };
    fs.writeFileSync(world, JSON.stringify(current));
    return { verified: true, completed: true };
  };
  const ansible = ansibleRunner({
    binary,
    repositoryRoot: dir,
    inventory: path.join(dir, 'inventory.yml'),
    baseEnvironment,
    hostProgram,
  });
  const deployBackend = async variables => {
    const file = path.join(dir, 'deploy-variables.json');
    fs.writeFileSync(file, JSON.stringify(variables), { mode: 0o600 });
    await promisify(execFile)(binary, ['-e', 'codexia_stage=deploy', '--extra-vars', `@${file}`], { env: baseEnvironment });
  };
  const deps = {
    revealed,
    canRevealSecret: () => true,
    revealSecret: (_, key) => revealed.push(key),
    ownerAccess: async () => ({ accessTeam: 'fixture', accessAudience: 'a'.repeat(64) }),
    clock: () => new Date(),
    ui,
    target,
    stateDirectory: state,
    windowMinutes: 60,
    allow: { update: [], rotate: [], delete: [] },
    checkEnvironment: async () => [{ id: 'fixture', status: 'OK', detail: 'ok' }],
    acquireRelease: async () => release,
    cloudflare: {
      select: async () => ({ accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32) }),
      token: async () => 't'.repeat(40),
      verifyAuthorPolicy: async expected => {
        const observed = { id: '11111111-1111-4111-8111-111111111111', name: 'Shared author policy', conditionsSha256: 'c'.repeat(64) };
        if (expected && JSON.stringify(expected) !== JSON.stringify(observed)) throw new Error('author policy changed');
        return observed;
      },
      close: async () => ({ revoked: [], unknown: [] }),
    },
    observeWorld,
    authSchemas: [schema],
    createPlan: input => planFromObservations(input),
    engine: { runDeployment, withHostLock, changeInfrastructure, importObservedResources, withPrivateDirectory },
    ports: {
      observe: observeWorld,
      ansible,
      host: {
        connector: async ({ token }) => {
          assert.equal(token, 'tunnel-secret-token', 'the connector operation receives only the approved State output');
          hostCalls.push({ stage: 'connector', credential: 'approved-state' });
          const value = readWorld();
          value.host = { ...value.host, H: 'ready', topology: { ...value.host.topology, systemUnits: { gateState: 'closed' } } };
          if (baseEnvironment.SETUP_IMAGE) value.host.topology.secretHashes = { 'codexia-auth-secret': 'a'.repeat(64) };
          value.edge = { ...value.edge, routesReady: true };
          fs.writeFileSync(world, JSON.stringify(value));
        },
      },
      ownerSetup: request => hostProgram({ operation: 'owner', request }),
      deployBackend,
      lifecycle: lifecyclePort({
        stateDirectory: state,
        quadletDirectory: path.join(dir, 'q'),
        lifecycleScript: path.join(dir, 'lifecycle.mjs'),
        target,
        baseEnvironment,
      }),
      publishFrontend: ({ admitted, lock }) =>
        (admitted.mode === 'bootstrap'
          ? initialFrontendPublisher({
              edge,
              observeEdge: async () => (await observeWorld()).edge,
              producer: admitted.frontend.producer,
              recordRelease: async () => {},
              assertCurrentSource: async () => {},
            })
          : normalFrontendPublisher({
              edge,
              observeEdge: async () => ({ backend: readWorld().edge.backend, deployment: readWorld().edge.deployment }),
              recovery: admitted.mode === 'recovery',
            }))({ admitted, lock }),
    },
  };
  return {
    dir,
    deps,
    env: baseEnvironment,
    notices,
    calls,
    hostCalls: () => hostCalls,
    uploads,
    readWorld,
    archiveFiles,
    archive,
    state,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export const r4Infrastructure = (s, { outputs }) => {
  s.deps.infrastructure = {
    observer: () => ({
      observe: async t => ({ target: t, existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-1' }, absent: [] }),
      plannedImports: () => [],
    }),
    variables: {},
    contract: { resources: {} },
    config: () => ({}),
    prepare: async () => {},
    connectorPin: { version: '2026.11.0', sha256: h('1'), unitSha256: h('2') },
  };
  s.deps.engine = {
    ...s.deps.engine,
    changeInfrastructure: async () => ({ status: 'NOOP' }),
    importObservedResources: async () => ({ status: 'NOOP' }),
    readSensitiveOutputs: async (lock, _config, { names }) => {
      assert.ok(lock.held());
      assert.deepEqual(names, ['tunnel_id', 'tunnel_token']);
      return outputs;
    },
  };
};
export const outputsOf = {
  tunnel_id: 'tunnel-1',
  tunnel_token: 'tunnel-secret-token',
};
