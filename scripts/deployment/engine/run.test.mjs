import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { planFromObservations } from '../preflight/observe.mjs';
import { acquireHostLock, HostLockBusy, hostLockFree } from './lock.mjs';
import { runDeployment } from './run.mjs';

// The canonical entry point exercised with no GitHub variables, a real git history and the real Admission,
// Preflight, host-lock and phase code. Only the host/edge readers and the Ansible/lifecycle executables are
// ports. Time really advances: every observation is stamped after the previous clock reading.
const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const h = char => char.repeat(64);
const digest = char => `sha256:${char.repeat(64)}`;
const schemaFingerprint = `sha256:${h('b')}`;
const schema = digest('c');
const installedImage = `ghcr.io/yohn-jp/codexia-backend@${digest('a')}`;

function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-git-'));
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  git('init', '-q', '-b', 'main');
  const commit = (file, message) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), message + Math.random());
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  const base = commit('docs/readme.md', 'base');
  const frontendChange = commit('app/src/main.tsx', 'frontend');
  const backendChange = commit('packages/api/src/server.ts', 'backend');
  return { dir, git, base, frontendChange, backendChange, main: backendChange };
}

const identity = (sourceSha, extra = {}) => ({
  format: 'codexia-backend-identity/v1',
  version: '0.1.2',
  sourceSha,
  profile: 'full',
  platform: 'linux/amd64',
  migrationFingerprint: schemaFingerprint,
  persistenceFormat: 1,
  apiEpoch: 15,
  ...extra,
});

/** A simulated world: the host and edge the observation ports read, and the executables that change it. */
function build({ mode = 'update', sources, git, main, mutateCertificate, candidateEpoch = 15 }) {
  const archive = Buffer.from('certified frontend archive');
  const archiveSha256 = createHash('sha256').update(archive).digest('hex');
  const certificate = {
    format: 'codexia-backend-deployment-certificate/v1',
    verifiedMainSha: sources.backend,
    verifiedMainTree: 'c'.repeat(40),
    verifyRun: { event: 'push', branch: 'main', conclusion: 'success', ...target, headSha: sources.backend, id: 100, attempt: 1 },
    producer: {
      event: 'workflow_run',
      sourceSha: sources.backend,
      sourceTree: 'c'.repeat(40),
      runId: 101,
      attempt: 1,
      artifactId: 102,
      artifactDigest: digest('e'),
      receipt: {
        format: 'codexia-backend-build/v1',
        ...target,
        event: 'workflow_run',
        sourceSha: sources.backend,
        sourceTree: 'c'.repeat(40),
        workflowRunId: 101,
        workflowRunNumber: 4,
        version: '0.1.2',
        artifacts: { full: { id: 102, digest: digest('e'), producerAttempt: 1, archiveSha256: 'e'.repeat(64) } },
      },
    },
    image: `ghcr.io/yohn-jp/codexia-backend@${digest('f')}`,
    identity: identity(sources.backend, { apiEpoch: candidateEpoch }),
  };
  mutateCertificate?.(certificate);
  const frontendIdentity = {
    format: 'codexia-frontend-identity/v1',
    version: '0.1.2',
    sourceSha: sources.frontend,
    profile: 'full',
    apiEpoch: candidateEpoch,
  };
  const oldIdentity = identity('a'.repeat(40), { version: '0.1.1' });
  const clockState = { value: Date.parse('2026-11-24T00:00:00.000Z') };
  const clock = () => {
    clockState.value += 1000;
    return new Date(clockState.value);
  };
  const stamp = () => {
    clockState.value += 400;
    return new Date(clockState.value).toISOString();
  };

  const world = { host: null, edge: null, calls: [] };
  const database = {
    state: 'initialized',
    clusterId: '123',
    schemaPlan: {
      from: digest('4'),
      target: schemaFingerprint,
      steps: 0,
      digest: digest('5'),
      stepsDigest: digest('6'),
      destructive: false,
    },
    authState: 'ready',
    authSchemaSha256: schema,
    ownerBindingSha256: digest('d'),
  };
  const frontendRunning = version => ({
    deployment: { versionId: 'v1' },
    frontendState: 'running',
    frontend: { ...frontendIdentity, version, apiEpoch: version === frontendIdentity.version ? candidateEpoch : 15 },
    frontendArtifactDigest: version === frontendIdentity.version ? archiveSha256 : h('9'),
  });
  const backendRunning = (image, ident) => ({ state: 'running', writer: { image, identity: ident, authMode: 'better-auth' } });
  const publicBackend = ident => ({
    name: 'codexia',
    version: ident.version,
    profile: 'full',
    apiEpoch: ident.apiEpoch,
    standaloneOAuth: true,
  });
  let intent = 'update';
  let evidenceFlags = {};
  let bootstrap = {};
  if (mode === 'update') {
    world.host = {
      H: 'ready',
      database,
      backend: backendRunning(installedImage, oldIdentity),
      topology: { releaseRecord: true, systemUnits: { gateState: 'open' } },
    };
    world.edge = { ...frontendRunning('0.1.1'), backend: publicBackend(oldIdentity) };
  } else if (mode === 'activation') {
    intent = 'install';
    evidenceFlags = { initialInstall: true, databaseUse: true };
    world.host = {
      H: 'ready',
      database: {
        ...database,
        databaseOid: '456',
        settingsSha256: h('e'),
        setupImage: certificate.image,
        bootstrapIntent: { clusterId: '123', databaseOid: '456', image: certificate.image },
      },
      backend: { state: 'absent' },
      topology: { secretHashes: { 'codexia-auth-secret': h('1') }, systemUnits: { gateState: 'closed' } },
    };
    world.edge = { ...frontendRunning('0.1.2'), backend: null };
  } else if (mode === 'r5') {
    intent = 'install';
    bootstrap = { bootstrapMode: 'publish-frontend' };
    world.host = {
      H: 'ready',
      database: { ...database, authState: 'pending', setupImage: certificate.image, databaseOid: '456' },
      backend: { state: 'setup', containerSha256: 'c'.repeat(64) },
      topology: { systemUnits: { gateState: 'open' } },
    };
    world.edge = {
      deployment: null,
      frontendState: 'absent',
      frontend: null,
      backend: null,
      routesReady: true,
      publicProtocolEnabled: false,
    };
  } else if (mode === 'bootstrap') {
    intent = 'install';
    bootstrap = { initializeDatabase: true };
    world.host = { H: 'absent', database: { state: 'absent', authState: 'absent' }, backend: { state: 'absent' }, topology: {} };
    world.edge = { deployment: null, frontendState: 'absent', frontend: null, backend: null };
  }
  const observation = () => {
    const at = stamp();
    const host = structuredClone({
      format: 'codexia-lifecycle-host/v1',
      hostId: h('a'),
      M: 'ready',
      observedAt: at,
      transaction: null,
      topology: {},
      ...world.host,
    });
    if (world.hostUnknown) host.H = 'unknown';
    return {
      host,
      edge: structuredClone({ observedAt: at, origin: 'https://example.test', ingressDigest: digest('e'), ...world.edge }),
      hostPinSha256: h('f'),
      authSchemaQuery: 'select 1',
    };
  };
  const priorBackend = mode === 'update' ? { image: installedImage, identity: oldIdentity, verifiedMainSha: 'a'.repeat(40) } : null;
  const window =
    mode === 'activation' || mode === 'r5'
      ? {
          id: mode === 'r5' ? 'r5' : 'r6',
          notBefore: new Date(clockState.value - 60_000).toISOString(),
          notAfter: new Date(clockState.value + 3_600_000).toISOString(),
        }
      : null;
  const preflightBase = { intent, authSchemas: [schema], priorBackend, flags: evidenceFlags, ...bootstrap, window };
  const first = observation();
  const planned = planFromObservations({
    ...first,
    candidateBackend: certificate,
    candidateFrontend: { identity: frontendIdentity, artifactDigest: archiveSha256 },
    authSchemas: [schema],
    priorBackend,
    intent,
    window,
    now: clock(),
    context: target,
  });
  const approved = {
    plan: planned.plan,
    planSha256: planned.planSha256,
    approval: { planSha256: planned.planSha256, grants: planned.plan.requiredApprovals },
  };
  return {
    mode,
    certificate,
    archive,
    archiveSha256,
    frontendIdentity,
    world,
    observation,
    clock,
    clockState,
    approved,
    preflightBase,
    git,
    main,
    sources,
    plan: planned.plan,
    installedIdentity: oldIdentity,
  };
}

function request(s, stateDirectory, overrides = {}) {
  const { mode: scenarioMode } = s;
  const mode = scenarioMode === 'r5' ? 'bootstrap' : scenarioMode;
  const phasesByMode = {
    update: { frontend: true, backend: true },
    activation: { backend: true },
    bootstrap: { hostConfig: true },
    r5: { frontend: true },
  };
  return {
    admission: {
      mode,
      target,
      certificate: s.certificate,
      ...(mode === 'update' ? { installed: { image: installedImage, identity: s.installedIdentity } } : {}),
      expectedMainSha: s.certificate.verifiedMainSha,
      ...(mode === 'bootstrap' ? {} : { deployedUiEpoch: 15 }),
      frontend: {
        archive: s.archive,
        certifiedArchiveSha256: s.archiveSha256,
        identity: s.frontendIdentity,
        certifiedSourceSha: s.frontendIdentity.sourceSha,
      },
      main: s.main,
      git: s.git,
      ...(mode === 'bootstrap'
        ? {
            bootstrapRelease: { archiveSha256: h('b') },
            verifyRelease: async () => ({ archiveSha256: h('b'), sourceSha: s.certificate.identity.sourceSha, ...target }),
          }
        : {}),
    },
    preflight: { ...s.preflightBase, approved: s.approved },
    changes: phasesByMode[scenarioMode],
    previousRelease: mode === 'update' ? installedImage : null,
    stateDirectory,
    ...overrides,
  };
}

function ports(s, calls, hooks = {}) {
  let observed = 0;
  return {
    observe: async (options = {}) => {
      calls.push('observe');
      observed += 1;
      hooks.onObserve?.(observed);
      hooks.onObserveOptions?.(observed, options);
      return s.observation();
    },
    ansible: {
      run: async (stage, { extraVarsFile }, lock) => {
        const vars = JSON.parse(fs.readFileSync(extraVarsFile, 'utf8'));
        calls.push(`ansible:${stage}:${lock ? 'locked' : 'unlocked'}`);
        hooks.vars?.(stage, vars, extraVarsFile);
        await hooks[stage]?.(lock, vars);
        const { certificate, installedIdentity, world } = s;
        if (
          stage === 'deploy' &&
          vars.codexia_api_epoch_upgrade_approved &&
          (vars.codexia_deployed_ui_epoch !== certificate.identity.apiEpoch ||
            (world.host.transaction && world.host.transaction.apiEpochUpgrade.image !== certificate.image))
        ) {
          // The lifecycle keeps the proven candidate closed until the Frontend of its epoch is served.
          world.host.backend = { state: 'held', priorImage: installedImage, identity: installedIdentity };
          world.host.releaseCertificate = { identity: installedIdentity };
          world.host.topology.systemUnits = { ...world.host.topology.systemUnits, gateState: 'closed' };
          world.host.transaction = {
            format: 'codexia-deploy-transaction/v2',
            phase: 'pending',
            sha256: h('9'),
            apiEpochUpgrade: {
              from: installedIdentity.apiEpoch,
              to: certificate.identity.apiEpoch,
              image: certificate.image,
              frontendPending: true,
              priorImage: installedImage,
              backupRunId: '00000000-0000-4000-8000-000000000001',
            },
          };
          world.edge.backend = null;
        } else if (stage === 'deploy') {
          s.world.host.transaction = null;
          s.world.host.backend = {
            state: 'running',
            writer: {
              image: s.certificate.image,
              identity: s.certificate.identity,
              authMode: 'better-auth',
              ...(vars.codexia_expected_auth_settings
                ? { settingsSha256: `sha256:${vars.codexia_expected_auth_settings.stagedSha256}` }
                : {}),
            },
          };
          s.world.host.topology.systemUnits = { ...s.world.host.topology.systemUnits, gateState: 'open' };
          s.world.edge.backend = {
            name: 'codexia',
            version: s.certificate.identity.version,
            profile: 'full',
            apiEpoch: s.certificate.identity.apiEpoch,
            standaloneOAuth: true,
          };
          if (s.mode === 'activation') s.world.host.database.authState = 'ready';
        }
        if (stage === 'bootstrap') {
          s.world.host = {
            ...s.world.host,
            H: 'ready',
            topology: {
              ...s.world.host.topology,
              secrets: { 'codexia-postgres-admin-password': true, 'codexia-postgres-app-password': true },
            },
            database: {
              ...s.world.host.database,
              state: 'initialized',
              clusterId: '123',
              schemaPlan: {
                from: digest('4'),
                target: schemaFingerprint,
                steps: 0,
                digest: digest('5'),
                stepsDigest: digest('6'),
                destructive: false,
              },
              authSchemaSha256: schema,
              ownerBindingSha256: digest('d'),
              authState: 'pending',
            },
          };
          s.world.edge = { ...s.world.edge, ...(s.world.edge.frontend ? {} : {}) };
        }
      },
    },
    lifecycle: {
      journalPresent: async () => Boolean(s.world.host.transaction),
      recover: async () => {},
      // The release record is only replaced on commit, so a held step still names the prior release.
      observeRelease: async () => s.world.host.backend?.writer?.image ?? s.world.host.backend?.priorImage ?? null,
    },
    publishFrontend: async ({ lock, unpublished }) => {
      hooks.publication?.({ unpublished });
      calls.push(`frontend:${lock?.held() ? 'locked' : 'unlocked'}`);
      await hooks.frontend?.();
      s.world.edge = {
        ...s.world.edge,
        ...{
          deployment: { versionId: 'v2' },
          frontendState: 'running',
          frontend: s.frontendIdentity,
          frontendArtifactDigest: s.archiveSha256,
        },
      };
    },
  };
}

const withoutGitHubVariables = async body => {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(GITHUB_|GH_|RUNNER_)/u.test(name)));
  for (const name of Object.keys(saved)) delete process.env[name];
  try {
    return await body();
  } finally {
    Object.assign(process.env, saved);
  }
};

function setup(mode = 'update', choose = repo => ({ backend: repo.main, frontend: repo.main }), mutate, options = {}) {
  const repo = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-state-'));
  const s = build({ mode, sources: choose(repo), git: (...a) => repo.git(...a), main: repo.main, mutateCertificate: mutate, ...options });
  return {
    repo,
    state,
    s,
    cleanup: () => {
      fs.rmSync(repo.dir, { recursive: true, force: true });
      fs.rmSync(state, { recursive: true, force: true });
    },
  };
}
const run = (s, state, calls, hooks, overrides) =>
  runDeployment({ request: request(s, state, overrides), ports: ports(s, calls, hooks), clock: s.clock });
const effects = calls => calls.filter(call => !call.startsWith('observe'));

test('an update admits, plans, locks, deploys and re-observes in order with real elapsed time and no GitHub variable', async () => {
  const { s, state, cleanup } = setup();
  try {
    const calls = [];
    const result = await withoutGitHubVariables(() => run(s, state, calls));
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['frontend:locked', 'ansible:deploy:unlocked']);
    assert.equal(calls[0], 'observe', 'Preflight observation precedes every mutation');
    assert.ok(hostLockFree(state));
  } finally {
    cleanup();
  }
});

const epochStep = () => setup('update', undefined, undefined, { candidateEpoch: 16 });

test('an API epoch advance across several versions proves the closed candidate, switches the Frontend, then opens publication', async () => {
  const { s, state, cleanup } = setup('update', undefined, undefined, { candidateEpoch: 17 });
  try {
    assert.deepEqual(s.plan.requiredApprovals, ['api-epoch-upgrade']);
    const calls = [];
    const served = [];
    const result = await run(s, state, calls, {
      vars: (_stage, vars) => served.push([vars.codexia_api_epoch_upgrade_approved, vars.codexia_deployed_ui_epoch]),
      publication: ({ unpublished }) => served.push(unpublished),
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['ansible:deploy:unlocked', 'frontend:locked', 'ansible:deploy:unlocked']);
    assert.deepEqual(served, [[true, 15], true, [true, 17]]);
  } finally {
    cleanup();
  }
});

test('an API epoch step without its approval has no effect', async () => {
  const { s, state, cleanup } = epochStep();
  try {
    s.approved.approval = { ...s.approved.approval, grants: [] };
    const calls = [];
    await assert.rejects(() => run(s, state, calls));
    assert.deepEqual(effects(calls), []);
  } finally {
    cleanup();
  }
});

test('same-epoch Backend proceeds after a failed Frontend attempt only if its approved public state remains intact', async () => {
  for (const changed of [false, true]) {
    const { s, state, cleanup } = setup();
    try {
      const calls = [];
      const result = await run(s, state, calls, {
        frontend: async () => {
          if (changed) s.world.edge.frontendState = 'unknown';
          throw new Error('publish failed');
        },
      });
      assert.equal(result.verdict, 'FAILED');
      assert.equal(result.phases.frontend, 'FAILED');
      assert.equal(result.phases.backend, changed ? 'NOT_RUN' : 'VERIFIED');
      assert.deepEqual(effects(calls), changed ? ['frontend:locked'] : ['frontend:locked', 'ansible:deploy:unlocked']);
    } finally {
      cleanup();
    }
  }
});

test('a same-epoch certified Frontend can publish while the candidate Backend DB plan is unknown', async () => {
  const { s, state, cleanup } = setup();
  try {
    s.certificate.identity.migrationFingerprint = digest('9');
    s.world.host.database.schemaPlan = null;
    const planned = planFromObservations({
      ...s.observation(),
      ...s.preflightBase,
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      now: s.clock(),
      context: target,
    });
    assert.equal(planned.plan.route, 'R8');
    assert.deepEqual(planned.plan.requiredApprovals, []);
    assert.ok(planned.plan.evidenceBlockers.includes('database-schema-plan-unverified'));
    const req = request(s, state, {
      changes: { frontend: true },
      preflight: { ...s.preflightBase, approved: { ...planned, approval: { planSha256: planned.planSha256, grants: [] } } },
    });
    const calls = [];
    const result = await runDeployment({ request: req, ports: ports(s, calls), clock: s.clock });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['frontend:locked']);
    assert.equal(s.world.host.backend.writer.image, installedImage);
  } finally {
    cleanup();
  }
});

test('a failed Frontend switch leaves the epoch step held and unpublished', async () => {
  const { s, state, cleanup } = epochStep();
  try {
    const calls = [];
    const result = await run(s, state, calls, {
      frontend: async () => {
        throw new Error('publish failed');
      },
    });
    assert.notEqual(result.verdict, 'VERIFIED');
    assert.deepEqual(effects(calls), ['ansible:deploy:unlocked', 'frontend:locked']);
    assert.equal(s.world.host.backend.state, 'held');
    assert.equal(s.world.host.topology.systemUnits.gateState, 'closed');
  } finally {
    cleanup();
  }
});

test('a corrected release on a switched Frontend is proven and held again before publication opens', async () => {
  const { s, state, cleanup } = epochStep();
  try {
    // An earlier candidate of the same epoch was held and its Frontend published.
    s.world.host.backend = { state: 'held', priorImage: installedImage, identity: s.installedIdentity };
    s.world.host.releaseCertificate = { identity: s.installedIdentity };
    s.world.host.topology.systemUnits = { ...s.world.host.topology.systemUnits, gateState: 'closed' };
    s.world.host.transaction = {
      format: 'codexia-deploy-transaction/v2',
      phase: 'pending',
      sha256: h('9'),
      apiEpochUpgrade: {
        from: 15,
        to: 16,
        image: `ghcr.io/yohn-jp/codexia-backend@${digest('9')}`,
        frontendPending: true,
        priorImage: installedImage,
        backupRunId: '00000000-0000-4000-8000-000000000001',
      },
    };
    s.world.edge = { ...s.world.edge, backend: null, frontend: s.frontendIdentity, frontendArtifactDigest: h('9') };
    const planned = planFromObservations({
      ...s.observation(),
      ...s.preflightBase,
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      now: s.clock(),
      context: target,
    });
    s.approved.plan = planned.plan;
    s.approved.planSha256 = planned.planSha256;
    s.approved.approval = { planSha256: planned.planSha256, grants: planned.plan.requiredApprovals };
    const calls = [];
    const result = await run(s, state, calls);
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['ansible:deploy:unlocked', 'frontend:locked', 'ansible:deploy:unlocked']);
  } finally {
    cleanup();
  }
});

test('a screen-only difference publishes the Frontend and never enters the Backend transaction', async () => {
  const { s, state, cleanup } = setup();
  try {
    const { image, identity } = s.certificate;
    Object.assign(s.world.host.backend.writer, { image, identity });
    s.world.edge.backend.version = identity.version;
    const priorBackend = s.certificate;
    const { plan, planSha256 } = planFromObservations({
      ...s.observation(),
      ...s.preflightBase,
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      priorBackend,
      now: s.clock(),
      context: target,
    });
    assert.deepEqual(plan.observation.changeAxes, ['frontend']);
    const candidate = request(s, state);
    candidate.admission.installed = { image, identity };
    candidate.preflight = {
      ...s.preflightBase,
      priorBackend,
      approved: { plan, planSha256, approval: { planSha256, grants: plan.requiredApprovals } },
    };
    candidate.previousRelease = image;
    const calls = [];
    const result = await runDeployment({ request: candidate, ports: ports(s, calls), clock: s.clock });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['frontend:locked']);
  } finally {
    cleanup();
  }
});

test('an approved Auth snapshot reaches the same-image Backend transaction and verifies its active digest', async () => {
  const { s, state, cleanup } = setup();
  try {
    const { image, identity } = s.certificate;
    const stagedSha256 = h('3');
    const priorUnitSha256 = h('4');
    Object.assign(s.world.host.backend.writer, { image, identity, settingsSha256: digest('2'), quadletSha256: digest('4') });
    s.world.host.database.settingsSha256 = stagedSha256;
    s.world.edge.backend.version = identity.version;
    s.world.edge.frontend = s.frontendIdentity;
    s.world.edge.frontendArtifactDigest = s.archiveSha256;
    const priorBackend = s.certificate;
    const { plan, planSha256 } = planFromObservations({
      ...s.observation(),
      ...s.preflightBase,
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      priorBackend,
      now: s.clock(),
      context: target,
    });
    const call = grants => {
      const candidate = request(s, state);
      candidate.admission.installed = { image, identity };
      candidate.preflight = { ...s.preflightBase, priorBackend, approved: { plan, planSha256, approval: { planSha256, grants } } };
      candidate.previousRelease = image;
      return candidate;
    };
    const calls = [];
    await assert.rejects(
      runDeployment({ request: call([]), ports: ports(s, calls), clock: s.clock }),
      /Approval does not match exact deployment plan/u,
    );
    assert.deepEqual(effects(calls), []);
    const result = await runDeployment({
      request: call(['auth-settings']),
      ports: ports(s, calls, {
        vars: (_stage, vars) => assert.deepEqual(vars.codexia_expected_auth_settings, { stagedSha256, priorUnitSha256 }),
      }),
      clock: s.clock,
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['ansible:deploy:unlocked']);
    assert.equal(s.world.host.backend.writer.settingsSha256, digest('3'));
  } finally {
    cleanup();
  }
});

for (const zeroDiff of [false, true])
  test(
    zeroDiff
      ? 'an observed zero-diff schema plan does not force a same-image Backend transaction'
      : 'an observed physical schema plan reaches the same-image Backend transaction',
    async () => {
      const { s, state, cleanup } = setup();
      try {
        const { image, identity } = s.certificate;
        Object.assign(s.world.host.backend.writer, { image, identity });
        s.world.edge.backend.version = identity.version;
        if (!zeroDiff) {
          s.world.edge.frontend = s.frontendIdentity;
          s.world.edge.frontendArtifactDigest = s.archiveSha256;
        }
        s.world.host.database.schemaPlan = {
          from: schemaFingerprint,
          target: schemaFingerprint,
          steps: zeroDiff ? 0 : 1,
          auth: false,
          destructive: false,
          digest: digest('8'),
          stepsDigest: digest('9'),
        };
        const priorBackend = s.certificate;
        const { plan, planSha256 } = planFromObservations({
          ...s.observation(),
          ...s.preflightBase,
          candidateBackend: s.certificate,
          candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
          priorBackend,
          now: s.clock(),
          context: target,
        });
        assert.deepEqual(plan.requiredApprovals, zeroDiff ? [] : ['database-schema-change']);
        const candidate = request(s, state);
        candidate.admission.installed = { image, identity };
        candidate.admission.schemaChangeApproved = !zeroDiff;
        candidate.previousRelease = image;
        candidate.preflight = {
          ...s.preflightBase,
          priorBackend,
          approved: { plan, planSha256, approval: { planSha256, grants: plan.requiredApprovals } },
        };
        const calls = [];
        const result = await runDeployment({
          request: candidate,
          ports: ports(s, calls, {
            deploy: () => {
              s.world.host.database.schemaPlan = {
                ...s.world.host.database.schemaPlan,
                from: identity.migrationFingerprint,
                target: identity.migrationFingerprint,
                steps: 0,
                digest: digest('a'),
                stepsDigest: digest('b'),
                destructive: false,
              };
            },
          }),
          clock: s.clock,
        });
        assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
        assert.deepEqual(effects(calls), zeroDiff ? ['frontend:locked'] : ['ansible:deploy:unlocked']);
      } finally {
        cleanup();
      }
    },
  );

test('a first activation is admitted with an honest absence of any installed Backend and runs with derived evidence', async () => {
  const { s, state, cleanup } = setup('activation');
  try {
    const calls = [];
    let captured = null;
    const result = await run(s, state, calls, {
      vars: (stage, vars, file) => {
        if (stage === 'deploy') captured = { vars, mode: fs.statSync(file).mode & 0o777 };
      },
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['ansible:deploy:unlocked']);
    assert.equal(captured.vars.codexia_image, s.certificate.image);
    assert.equal(captured.vars.codexia_verified_main_sha, s.certificate.verifiedMainSha);
    assert.equal(captured.vars.codexia_initial_install_approved, true);
    assert.equal(captured.vars.codexia_expected_first_activation.hostId, h('a'));
    assert.equal(captured.mode, 0o600, 'the Ansible variables are a private file');
    assert.equal(fs.existsSync(captured.vars.codexia_deployment_certificate_file), false, 'the certificate copy is removed afterwards');
    // an installed Backend that is not absent is not a first activation
    const other = setup('activation');
    try {
      other.s.world.host.backend = {
        state: 'running',
        writer: { image: installedImage, identity: other.s.installedIdentity, authMode: 'better-auth' },
      };
      await assert.rejects(run(other.s, other.state, []), /Deployment|compatible|Backend/u);
    } finally {
      other.cleanup();
    }
    // activation must use the certified setup image
    const wrongSetup = setup('activation');
    try {
      wrongSetup.s.world.host.database.setupImage = installedImage;
      const wrongCalls = [];
      await assert.rejects(run(wrongSetup.s, wrongSetup.state, wrongCalls), /setup image|changed after approval/u);
      assert.deepEqual(effects(wrongCalls), []);
    } finally {
      wrongSetup.cleanup();
    }
  } finally {
    cleanup();
  }
});

test('the bootstrap route needs neither a running Backend nor a deployed UI and runs only the admitted stages', async () => {
  const { s, state, cleanup } = setup('bootstrap');
  try {
    const calls = [];
    let captured = null;
    const result = await run(s, state, calls, {
      vars: (stage, vars) => {
        captured = { stage, vars };
      },
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(effects(calls), ['ansible:bootstrap:locked']);
    assert.deepEqual(captured.vars.codexia_bootstrap_stages, ['host', 'secrets', 'base', 'auth-runtime']);
    // the bootstrap route cannot activate the ordinary Backend, and an update cannot configure the host
    await assert.rejects(run(s, state, [], undefined, { changes: { backend: true } }), /bootstrap route/u);
    const upd = setup('update');
    try {
      await assert.rejects(
        run(upd.s, upd.state, [], undefined, { changes: { hostConfig: true } }),
        /only admitted for the bootstrap route/u,
      );
    } finally {
      upd.cleanup();
    }
  } finally {
    cleanup();
  }
});

test('R4 never carries the R5 initial Frontend publication; R5 publishes only through its own plan and approval', async () => {
  {
    const { s, state, cleanup } = setup('bootstrap');
    try {
      const calls = [];
      await assert.rejects(
        run(s, state, calls, undefined, { changes: { hostConfig: true, frontend: true } }),
        /own R5 plans and owner-enrollment approvals/u,
      );
      assert.deepEqual(calls, [], 'no observation, stage, publication or lock for an R4 approval that asks for R5');
      assert.equal(fs.existsSync(path.join(state, 'host.lock')), false);
    } finally {
      cleanup();
    }
  }
  {
    const { s, state, cleanup } = setup('r5');
    try {
      assert.equal(s.plan.candidateRoute, 'R5');
      const calls = [];
      const result = await run(s, state, calls);
      assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
      assert.deepEqual(effects(calls), ['frontend:locked']);
      // the R5 route runs only the Frontend phase and never host configuration or the ordinary Backend
      await assert.rejects(run(s, state, [], undefined, { changes: { frontend: true, hostConfig: true } }), /runs only its own phase/u);
      await assert.rejects(
        run(s, state, [], undefined, { changes: { frontend: true, backend: true } }),
        /runs only its own phase|bootstrap route does not activate/u,
      );
    } finally {
      cleanup();
    }
  }
  {
    // an R4 plan cannot be replayed as the R5 admission
    const { s, state, cleanup } = setup('bootstrap');
    try {
      const calls = [];
      await assert.rejects(
        run(s, state, calls, undefined, {
          preflight: { ...s.preflightBase, approved: s.approved, bootstrapMode: 'publish-frontend' },
          changes: { frontend: true },
        }),
        /Observed deployment route does not admit|setup image|Owner setup/u,
      );
      assert.deepEqual(effects(calls), []);
    } finally {
      cleanup();
    }
  }
});

test('the bootstrap route requires a Bootstrap Release signed for the certified source', async () => {
  for (const [name, patch, pattern] of [
    [
      'missing release',
      admission => {
        delete admission.bootstrapRelease;
        delete admission.verifyRelease;
      },
      /requires a signed Bootstrap Release/u,
    ],
    [
      'no verifier',
      admission => {
        delete admission.verifyRelease;
      },
      /unavailable/u,
    ],
    [
      'another source',
      admission => {
        admission.verifyRelease = async () => ({ archiveSha256: h('b'), sourceSha: 'e'.repeat(40), ...target });
      },
      /not signed for the certified source/u,
    ],
    [
      'another archive',
      admission => {
        admission.verifyRelease = async () => ({ archiveSha256: h('c'), sourceSha: admission.certificate.identity.sourceSha, ...target });
      },
      /not signed for the certified source/u,
    ],
  ]) {
    const { s, state, cleanup } = setup('bootstrap');
    try {
      const calls = [];
      const bad = request(s, state);
      patch(bad.admission);
      await assert.rejects(runDeployment({ request: bad, ports: ports(s, calls), clock: s.clock }), pattern, name);
      assert.deepEqual(calls, [], name);
    } finally {
      cleanup();
    }
  }
});

test('phases of one run proceed only from the state this run verified: own changes are the baseline, external changes are refused', async () => {
  {
    // another operator changes the Backend between this run's Frontend publication and its Backend deployment
    const { s, state, cleanup } = setup();
    try {
      const calls = [];
      let flipped = false;
      const result = await run(s, state, calls, {
        frontend: async () => {
          flipped = false;
        },
        onObserve: n => {
          if (n >= 5 && !flipped && calls.includes('frontend:locked')) {
            flipped = true;
            s.world.host.backend = { ...s.world.host.backend, writer: { ...s.world.host.backend.writer, authMode: 'legacy' } };
          }
        },
      });
      assert.equal(result.phases.frontend, 'VERIFIED');
      assert.notEqual(result.phases.backend, 'VERIFIED', JSON.stringify(result));
      assert.equal(calls.includes('ansible:deploy:unlocked'), false, 'no deployment on top of an externally changed state');
    } finally {
      cleanup();
    }
  }
});

test('a rejected Admission has no side effect: no observation, no stage, no host lock file', async () => {
  const cases = [
    [
      'tampered frontend',
      s => {
        s.archive = Buffer.from('tampered');
      },
      /certified digest/u,
    ],
    [
      'mutable Backend tag',
      s => {
        s.certificate.image = 'ghcr.io/yohn-jp/codexia-backend:latest';
      },
      /digest/u,
    ],
    [
      'uncertified main',
      s => {
        s.certificate.verifiedMainSha = '9'.repeat(40);
      },
      /main revision|bound to successful/u,
    ],
  ];
  for (const [name, mutate, pattern] of cases) {
    const { s, state, cleanup } = setup();
    try {
      mutate(s);
      const calls = [];
      await assert.rejects(run(s, state, calls), pattern, name);
      assert.deepEqual(calls, [], name);
      assert.equal(fs.existsSync(path.join(state, 'host.lock')), false, name);
    } finally {
      cleanup();
    }
  }
});

test('a first activation that names an installed Backend, or an update without one, is refused before any effect', async () => {
  const { s, state, cleanup } = setup('activation');
  try {
    const calls = [];
    const withInstalled = request(s, state);
    withInstalled.admission.installed = { image: installedImage, identity: s.installedIdentity };
    await assert.rejects(runDeployment({ request: withInstalled, ports: ports(s, calls), clock: s.clock }), /no installed Backend/u);
    const update = setup('update');
    try {
      const noInstalled = request(update.s, update.state);
      delete noInstalled.admission.installed;
      await assert.rejects(
        runDeployment({ request: noInstalled, ports: ports(update.s, calls), clock: update.s.clock }),
        /installed Backend identity/u,
      );
    } finally {
      update.cleanup();
    }
    assert.deepEqual(calls, []);
  } finally {
    cleanup();
  }
});

test('a different Frontend archive and digest than the approved plan is refused before any effect', async () => {
  const { s, state, cleanup } = setup();
  try {
    const swapped = Buffer.from('another certified archive');
    s.archive = swapped;
    s.archiveSha256 = createHash('sha256').update(swapped).digest('hex');
    const calls = [];
    await assert.rejects(run(s, state, calls), /changed after approval|Deployment/u);
    assert.deepEqual(effects(calls), []);
    assert.equal(fs.existsSync(path.join(state, 'host.lock')), false);
  } finally {
    cleanup();
  }
});

test('Backend and Frontend certified at unrelated sources are refused, still-current distinct sources are admitted', async () => {
  {
    const { s, state, cleanup } = setup('update', repo => ({ backend: repo.main, frontend: repo.base }));
    try {
      const calls = [];
      await assert.rejects(run(s, state, calls), /Frontend inputs/u);
      assert.deepEqual(calls, []);
    } finally {
      cleanup();
    }
  }
  {
    const { s, state, cleanup } = setup('update', repo => ({ backend: repo.main, frontend: repo.frontendChange }));
    try {
      assert.equal((await run(s, state, [])).verdict, 'VERIFIED');
    } finally {
      cleanup();
    }
  }
  {
    const { s, state, cleanup } = setup('update', repo => ({ backend: repo.frontendChange, frontend: repo.main }));
    try {
      await assert.rejects(run(s, state, []), /Backend inputs|main revision|source/u);
    } finally {
      cleanup();
    }
  }
});

test('a plan that no longer matches the fresh observation stops before any lock or stage', async () => {
  const { s, state, cleanup } = setup();
  try {
    s.world.host.backend = {
      state: 'running',
      writer: {
        image: `ghcr.io/yohn-jp/codexia-backend@${digest('9')}`,
        identity: { ...s.installedIdentity, version: '0.1.0' },
        authMode: 'better-auth',
      },
    };
    const calls = [];
    await assert.rejects(run(s, state, calls), /changed after approval|Deployment/u);
    assert.deepEqual(effects(calls), []);
  } finally {
    cleanup();
  }
});

test('an operation that finishes between the first check and the host lock invalidates the approval before any change', async () => {
  const { s, state, cleanup } = setup();
  try {
    const calls = [];
    // observation 1 = initial preflight, 2 = phase observe, 3 = preflight under the lock: another operator publishes then.
    const result = await run(s, state, calls, {
      onObserve: n => {
        if (n === 3) s.world.edge = { ...s.world.edge, frontend: s.frontendIdentity, frontendArtifactDigest: s.archiveSha256 };
      },
    });
    assert.equal(result.phases.frontend, 'FAILED');
    assert.match(result.errors.frontend, /changed after approval/u);
    assert.deepEqual(effects(calls), [], 'nothing was published or deployed on a stale approval');
    assert.equal(result.phases.backend, 'NOT_RUN');
    assert.ok(hostLockFree(state));
  } finally {
    cleanup();
  }
});

test('an observation that turns unknown before the lock or under it stops with UNKNOWN and no effect', async () => {
  for (const [name, at] of [
    ['before the phase', 2],
    ['under the lock', 3],
  ]) {
    const { s, state, cleanup } = setup();
    try {
      const calls = [];
      const result = await run(s, state, calls, {
        onObserve: n => {
          if (n === at) s.world.edge = { ...s.world.edge, frontend: null, frontendState: 'unknown' };
        },
      }).catch(error => ({ error }));
      const outcome = result.error ?? result;
      assert.ok(outcome.error || outcome.verdict === 'UNKNOWN' || outcome.verdict === 'FAILED', `${name}: ${JSON.stringify(outcome)}`);
      assert.deepEqual(effects(calls), [], name);
      assert.ok(hostLockFree(state), name);
    } finally {
      cleanup();
    }
  }
});

test('an approval window that expires between the first check and the lock stops before the change', async () => {
  const { s, state, cleanup } = setup();
  try {
    const notAfter = new Date(s.clockState.value + 5_000).toISOString();
    const window = { id: 'w1', notBefore: new Date(s.clockState.value - 60_000).toISOString(), notAfter };
    const first = s.observation();
    const planned = planFromObservations({
      ...first,
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      authSchemas: [schema],
      priorBackend: s.preflightBase.priorBackend,
      intent: 'update',
      window,
      now: s.clock(),
      context: target,
    });
    s.approved = {
      plan: planned.plan,
      planSha256: planned.planSha256,
      approval: { planSha256: planned.planSha256, grants: planned.plan.requiredApprovals },
    };
    s.preflightBase = { ...s.preflightBase, window };
    const calls = [];
    const result = await run(s, state, calls, {
      onObserve: n => {
        if (n === 2) s.clockState.value += 600_000;
      },
    });
    assert.equal(result.verdict, 'FAILED');
    assert.deepEqual(effects(calls), []);
  } finally {
    cleanup();
  }
});

test('a concurrent holder stops the transaction before any stage; the lock is held for the whole transaction', async () => {
  {
    const { s, state, cleanup } = setup();
    const outsider = acquireHostLock(state);
    try {
      const calls = [];
      const result = await run(s, state, calls);
      assert.equal(result.phases.frontend, 'FAILED');
      assert.equal(result.phases.backend, 'NOT_RUN');
      assert.deepEqual(effects(calls), []);
    } finally {
      outsider.release();
      cleanup();
    }
  }
  {
    const { s, state, cleanup } = setup();
    try {
      const contenders = [];
      const hooks = {
        frontend: async () => {
          try {
            acquireHostLock(state).release();
            contenders.push('acquired');
          } catch (error) {
            contenders.push(error instanceof HostLockBusy ? 'busy' : 'other');
          }
          contenders.push(hostLockFree(state) ? 'free' : 'held');
        },
        deploy: async () => {
          contenders.push(hostLockFree(state) ? 'free' : 'held');
        },
      };
      assert.equal((await run(s, state, [], hooks)).verdict, 'VERIFIED');
      assert.deepEqual(contenders, ['busy', 'held', 'free']);
    } finally {
      cleanup();
    }
  }
});

test('native planning runs for approval, locked admission and settle, not lightweight look or completed-phase acknowledgement', async () => {
  const { s, state, cleanup } = setup();
  try {
    const observations = [];
    const p = ports(s, [], { onObserveOptions: (index, options) => observations.push({ index, skip: options.skipSchemaPlan }) });
    const result = await runDeployment({ request: request(s, state, { changes: { backend: true } }), ports: p, clock: s.clock });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(
      observations.map(x => x.skip),
      [false, true, false, false],
      'only preliminary look and redundant post-settle acknowledgement may omit full planning; admission and settle still observe it',
    );
  } finally {
    cleanup();
  }
});

test('an ordinary update never reaches OpenTofu', async () => {
  const { s, state, cleanup } = setup();
  try {
    const calls = [];
    await run(s, state, calls, undefined, { changes: { backend: true } });
    assert.equal(
      calls.some(call => /cloudflare|tofu/u.test(call)),
      false,
    );
  } finally {
    cleanup();
  }
});

test('a contender during the change and the post-change observation is refused; the checkpoint is final only inside the transaction', async () => {
  const { s, state, cleanup } = setup();
  try {
    const during = [];
    const calls = [];
    // observation 1 = first preflight, 2 = look, 3 = preflight under the lock, 4 = the verification after the change.
    const result = await run(s, state, calls, {
      onObserve: n => {
        if (n === 4) {
          try {
            acquireHostLock(state).release();
            during.push('acquired');
          } catch (error) {
            during.push(error instanceof HostLockBusy ? 'busy' : 'other');
          }
        }
      },
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(during, ['busy'], 'the host lock is still held while the result is observed and the checkpoint is recorded');
  } finally {
    cleanup();
  }
});

test('a change that touches state the phase does not own, or does not converge, stops without a checkpoint', async () => {
  {
    const { s, state, cleanup } = setup();
    try {
      const calls = [];
      // the Frontend publication also lets the Backend change underneath: not the Frontend phase's change to launder
      const result = await run(s, state, calls, {
        frontend: async () => {
          s.world.host.backend = { ...s.world.host.backend, writer: { ...s.world.host.backend.writer, authMode: 'legacy' } };
        },
      });
      assert.equal(result.phases.frontend, 'FAILED');
      assert.match(result.errors.frontend, /does not own/u);
      assert.equal(result.phases.backend, 'NOT_RUN');
      assert.equal(calls.includes('ansible:deploy:unlocked'), false);
    } finally {
      cleanup();
    }
  }
  {
    const { s, state, cleanup } = setup();
    try {
      const calls = [];
      const quiet = ports(s, calls);
      quiet.publishFrontend = async () => {
        calls.push('frontend:locked');
      }; // nothing changes
      const result = await runDeployment({ request: request(s, state), ports: quiet, clock: s.clock });
      assert.equal(result.phases.frontend, 'UNKNOWN');
      // The unchanged same-epoch old publication is re-observed and exactly matches the approved plan.
      assert.equal(result.phases.backend, 'VERIFIED');
      assert.equal(result.verdict, 'UNKNOWN');
    } finally {
      cleanup();
    }
  }
  {
    const { s, state, cleanup } = setup('activation');
    try {
      const result = await run(s, state, [], {
        onObserve: () => {
          if (s.world.host.backend.state === 'running') {
            s.world.host.topology.containerHashes = { 'codexia-db': h('8') };
          }
        },
      });
      assert.equal(result.phases.backend, 'FAILED');
      assert.match(result.errors.backend, /does not own: .*topology\.containerHashes/u);
    } finally {
      cleanup();
    }
  }
});

test('the release record the first activation publishes belongs to the Backend phase', async () => {
  const { s, state, cleanup } = setup('activation');
  try {
    const result = await run(s, state, [], {
      onObserve: () => {
        if (s.world.host.backend.state === 'running') s.world.host.topology.releaseRecord = true;
      },
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
  } finally {
    cleanup();
  }
});

test('Backend publication cannot lose an existing release record', async () => {
  const { s, state, cleanup } = setup();
  try {
    const result = await run(s, state, [], {
      onObserve: () => {
        if (s.world.host.backend.writer?.image === s.certificate.image) delete s.world.host.topology.releaseRecord;
      },
    });
    assert.equal(result.phases.backend, 'FAILED');
    assert.match(result.errors.backend, /topology\.releaseRecord/u);
  } finally {
    cleanup();
  }
});

test('host configuration converges only when every admitted stage is observed done', async () => {
  const { s, state, cleanup } = setup('bootstrap');
  try {
    const calls = [];
    const stalled = ports(s, calls);
    const original = stalled.ansible.run;
    stalled.ansible.run = async (stage, details, lock) => {
      await original(stage, details, lock);
      s.world.host.topology = {
        ...s.world.host.topology,
        secrets: { 'codexia-postgres-admin-password': true, 'codexia-postgres-app-password': false },
      };
    };
    const result = await runDeployment({ request: request(s, state), ports: stalled, clock: s.clock });
    assert.equal(result.phases['host-config'], 'UNKNOWN', 'a missing secret is not a success even though the host and database look ready');
    assert.equal(result.verdict, 'UNKNOWN');
  } finally {
    cleanup();
  }
});

test('host configuration rejects a newly observed, unapproved bootstrap checkpoint', async () => {
  const { s, state, cleanup } = setup('bootstrap');
  try {
    s.world.host.H = 'partial';
    s.world.host.database = {
      state: 'initialized',
      authState: 'pending',
      authSchemaSha256: schema,
      schemaPlan: {
        from: digest('4'),
        target: schemaFingerprint,
        steps: 0,
        digest: digest('5'),
        stepsDigest: digest('6'),
        destructive: false,
      },
      clusterId: '123',
      databaseOid: '456',
      setupImage: s.certificate.image,
    };
    s.preflightBase.initializeDatabase = false;
    const { plan, planSha256 } = planFromObservations({
      ...s.observation(),
      ...s.preflightBase,
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      now: s.clock(),
      context: target,
    });
    assert.equal(plan.candidateRoute, 'R4');
    s.approved = { plan, planSha256, approval: { planSha256, grants: plan.requiredApprovals } };
    const edge = ports(s, []);
    const original = edge.ansible.run;
    edge.ansible.run = async (...args) => {
      await original(...args);
      s.world.host.database = {
        ...s.world.host.database,
        authState: 'absent',
        databaseOid: '456',
        bootstrapIntent: { clusterId: '123', databaseOid: '456', image: s.certificate.image },
      };
    };
    const result = await runDeployment({ request: request(s, state), ports: edge, clock: s.clock });
    assert.equal(result.phases['host-config'], 'FAILED');
    assert.match(result.errors['host-config'], /does not own/u);
  } finally {
    cleanup();
  }
});

test('the deploy variables name the approved prior release so the native admission can bind to it', async () => {
  for (const [mode, expected] of [
    ['update', installedImage],
    ['activation', ''],
  ]) {
    const { s, state, cleanup } = setup(mode);
    try {
      let seen = null;
      assert.equal(
        (
          await run(s, state, [], {
            vars: (stage, vars) => {
              if (stage === 'deploy') seen = vars;
            },
          })
        ).verdict,
        'VERIFIED',
      );
      assert.equal(seen.codexia_expected_prior_image, expected, mode);
    } finally {
      cleanup();
    }
  }
});

test('R5 owner setup runs the existing owner-setup operation under the host lock, bound to the exact plan, and verifies the issued grant', async () => {
  const { s, state, cleanup } = setup('r5');
  try {
    // The Frontend already serves the certified candidate; the grant has not been issued yet.
    s.world.edge = {
      deployment: { versionId: 'v1' },
      frontendState: 'running',
      frontend: { ...s.frontendIdentity },
      frontendArtifactDigest: s.archiveSha256,
      backend: null,
      routesReady: true,
      publicProtocolEnabled: false,
    };
    s.world.host.topology = { secretHashes: { 'codexia-auth-secret': h('1') }, systemUnits: { gateState: 'open' } };
    s.world.host.database.ownerSetupCheckpoint = {
      setupMarkerPresent: true,
      grantBindingSha256: null,
    };
    const { planFromObservations } = await import('../preflight/observe.mjs');
    const planned = planFromObservations({
      ...s.observation(),
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      authSchemas: s.preflightBase.authSchemas,
      priorBackend: null,
      intent: 'install',
      window: s.preflightBase.window,
      now: s.clock(),
      context: target,
    });
    assert.equal(planned.plan.candidateRoute, 'R5', JSON.stringify(planned.plan.blockers));
    const approved = {
      plan: planned.plan,
      planSha256: planned.planSha256,
      approval: { planSha256: planned.planSha256, grants: planned.plan.requiredApprovals },
    };
    const seen = [];
    const base = ports(s, []);
    const port = {
      ...base,
      ansible: {
        ...base.ansible,
        playbook: async (name, { extraVarsFile }, lock) => {
          const vars = JSON.parse(fs.readFileSync(extraVarsFile, 'utf8'));
          seen.push({ name, vars, locked: Boolean(lock) });
          s.world.host.database.ownerSetupCheckpoint = {
            setupMarkerPresent: true,
            grantBindingSha256: 'a'.repeat(64),
          };
        },
      },
    };
    const result = await runDeployment({
      request: {
        ...request(s, state, {
          changes: { ownerSetup: true },
          ownerSetup: { accessTeam: 'fixture', accessAudience: 'b'.repeat(64), digest: 'c'.repeat(64) },
        }),
        preflight: { ...s.preflightBase, bootstrapMode: 'owner-setup', approved },
      },
      ports: port,
      clock: s.clock,
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].name, 'prepare-owner-activation.yml');
    assert.equal(seen[0].locked, true);
    for (const key of ['codexia_owner_setup_approved', 'codexia_owner_setup_edge_approved']) assert.equal(seen[0].vars[key], true, key);
    assert.equal(seen[0].vars.codexia_owner_setup_operation, 'owner-setup');
    assert.equal(seen[0].vars.codexia_auth_bootstrap_image, s.certificate.image);
    assert.equal(seen[0].vars.codexia_owner_setup_access_aud, 'b'.repeat(64));
    assert.match(seen[0].vars.codexia_expected_owner_secret_set_sha256, /^[a-f0-9]{64}$/u);
    assert.ok(Number.isInteger(seen[0].vars.codexia_host_lock_holder_pid));
  } finally {
    cleanup();
  }
});

test('R5 starts a setup-only API that is no longer running even though its publication gate stayed open', async () => {
  const { s, state, cleanup } = setup('r5');
  try {
    // The Frontend already serves the certified candidate; the grant has not been issued yet.
    s.world.edge = {
      deployment: { versionId: 'v1' },
      frontendState: 'running',
      frontend: { ...s.frontendIdentity },
      frontendArtifactDigest: s.archiveSha256,
      backend: null,
      routesReady: true,
      publicProtocolEnabled: false,
    };
    s.world.host.topology = { secretHashes: { 'codexia-auth-secret': h('1') }, systemUnits: { gateState: 'open' } };
    s.world.host.database.ownerSetupCheckpoint = {
      setupMarkerPresent: true,
      grantBindingSha256: 'a'.repeat(64),
    };
    // After a VM reboot only the unit remains: no container.
    s.world.host.backend = { state: 'setup', unitSha256: h('2') };
    const { planFromObservations } = await import('../preflight/observe.mjs');
    const planned = planFromObservations({
      ...s.observation(),
      candidateBackend: s.certificate,
      candidateFrontend: { identity: s.frontendIdentity, artifactDigest: s.archiveSha256 },
      authSchemas: s.preflightBase.authSchemas,
      priorBackend: null,
      intent: 'install',
      window: s.preflightBase.window,
      now: s.clock(),
      context: target,
    });
    assert.equal(planned.plan.candidateRoute, 'R5', JSON.stringify(planned.plan.blockers));
    const approved = {
      plan: planned.plan,
      planSha256: planned.planSha256,
      approval: { planSha256: planned.planSha256, grants: planned.plan.requiredApprovals },
    };
    const seen = [];
    const base = ports(s, []);
    const port = {
      ...base,
      ansible: {
        ...base.ansible,
        playbook: async (name, { extraVarsFile }, lock) => {
          const vars = JSON.parse(fs.readFileSync(extraVarsFile, 'utf8'));
          seen.push({ name, vars, locked: Boolean(lock) });
          s.world.host.backend = { state: 'setup', containerSha256: h('3') };
        },
      },
    };
    const result = await runDeployment({
      request: {
        ...request(s, state, {
          changes: { ownerSetup: true },
          ownerSetup: { resume: true },
        }),
        preflight: { ...s.preflightBase, bootstrapMode: 'owner-setup', approved },
      },
      ports: port,
      clock: s.clock,
    });
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].vars.codexia_owner_setup_operation, 'owner-setup-resume');
  } finally {
    cleanup();
  }
});

test('first activation cannot report VERIFIED with the gate still closed after deploy', async () => {
  const { s, state, cleanup } = setup('activation');
  try {
    const result = await run(s, state, [], {
      onObserve: () => {
        if (s.world.host.backend.state === 'running') s.world.host.topology.systemUnits.gateState = 'closed';
      },
    });
    assert.equal(result.phases.backend, 'UNKNOWN', JSON.stringify(result));
    assert.equal(result.verdict, 'UNKNOWN');
  } finally {
    cleanup();
  }
});

test('a stage cannot report VERIFIED if Owner readiness or the certified Auth catalog is lost after the change', async t => {
  for (const mode of ['bootstrap', 'activation', 'update']) {
    const cases = mode === 'activation' ? ['unknown', 'wrong-catalog'] : ['recovery', 'incompatible', 'unprepared', 'wrong-catalog'];
    if (mode !== 'bootstrap') cases.push('wrong-owner', 'unconverged-ingress');
    else cases.push('management-unknown');
    for (const authState of cases) {
      await t.test(`${mode}: ${authState}`, async () => {
        const { s, state, cleanup } = setup(mode);
        try {
          const calls = [];
          const fixturePorts = ports(s, calls);
          const apply = fixturePorts.ansible.run;
          fixturePorts.ansible.run = async (stage, details, lock) => {
            await apply(stage, details, lock);
            if (authState === 'wrong-catalog') {
              // A planned Auth change is only permission to apply it, not evidence of successful convergence.
              s.world.host.database.authSchemaSha256 = digest('7');
              s.world.host.database.schemaPlan = {
                from: digest('4'),
                target: schemaFingerprint,
                steps: 1,
                digest: digest('5'),
                stepsDigest: digest('6'),
                auth: true,
                destructive: false,
              };
            } else if (authState === 'wrong-owner') s.world.host.database.ownerBindingSha256 = digest('8');
            else if (authState === 'unconverged-ingress') s.world.edge.ingressConverged = false;
            else if (authState === 'management-unknown') s.world.host.M = 'unknown';
            else s.world.host.database.authState = authState;
          };
          const result = await runDeployment({ request: request(s, state), ports: fixturePorts, clock: s.clock });
          const phase = mode === 'bootstrap' ? 'host-config' : 'backend';
          if (mode === 'activation') assert.deepEqual(effects(calls), ['ansible:deploy:unlocked']);
          assert.equal(result.phases[phase], 'UNKNOWN', JSON.stringify(result));
          assert.equal(result.verdict, 'UNKNOWN');
        } finally {
          cleanup();
        }
      });
    }
  }
});

test('a just published Frontend is re-observed within a bound, and the unmet condition is named when it never appears', async () => {
  for (const [delayed, verdict] of [
    [2, 'VERIFIED'],
    [Number.POSITIVE_INFINITY, 'UNKNOWN'],
  ]) {
    const { s, state, cleanup } = setup('r5');
    try {
      let stale = 0;
      let before;
      const p = ports(s, []);
      const { publishFrontend, observe } = p;
      p.publishFrontend = async context => {
        before = s.world.edge;
        await publishFrontend(context);
        stale = delayed;
      };
      p.observe = async options => {
        const observation = await observe(options);
        if (stale <= 0) return observation;
        stale -= 1;
        return { ...observation, edge: { ...observation.edge, ...before, routesReady: false } };
      };
      const waits = [];
      const result = await runDeployment({
        request: request(s, state, { changes: { frontend: true } }),
        ports: p,
        clock: s.clock,
        wait: async ms => waits.push(ms),
      });
      assert.equal(result.verdict, verdict, JSON.stringify(result));
      assert.equal(waits.length, Math.min(delayed, 5));
      if (verdict === 'UNKNOWN')
        assert.match(
          result.errors.frontend,
          /did not reach its expected state \(公開経路（Worker route）が揃っていない、.*成果物digest.*\)/u,
        );
    } finally {
      cleanup();
    }
  }
});
