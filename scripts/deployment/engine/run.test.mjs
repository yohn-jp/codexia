import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { migrationSetFingerprint } from '../../../packages/persistence-postgres/src/migration-set.ts';
import { frontendOAuthConfigIdentity } from '../../build/frontend/oauth-config.mjs';
import { acquireHostLock, HostLockBusy, hostLockFree } from './lock.mjs';
import { runDeployment } from './run.mjs';
import { planFromObservations } from '../preflight/observe.mjs';

// The canonical entry point exercised with no GitHub variables, real git history, the real Admission, Preflight,
// host lock and phase code. Only the host/edge readers and the Ansible/lifecycle executables are substituted.
const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const h = char => char.repeat(64);
const digest = char => `sha256:${char.repeat(64)}`;
const ledger = [{ version: '0001-initial.sql', checksum: h('b') }];
const settings = { VITE_CODEXIA_OAUTH_ISSUER: 'https://example.test/api/auth', VITE_CODEXIA_OAUTH_CLIENT_ID: 'fixture-public-config',
  VITE_CODEXIA_API_AUDIENCE: 'https://example.test/api', VITE_CODEXIA_OAUTH_DESKTOP_REDIRECT_URI: 'https://example.test/desktop' };
const now = new Date('2026-11-24T00:00:00.000Z');
const schema = digest('c');

function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-git-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q', '-b', 'main');
  const commit = (file, message) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), message + Math.random());
    git('add', '-A'); git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  const base = commit('docs/readme.md', 'base');
  const frontendChange = commit('app/src/main.tsx', 'frontend');
  const backendChange = commit('packages/api/src/server.ts', 'backend');
  return { dir, git, base, frontendChange, backendChange, main: backendChange };
}

function scenario({ frontendSource, backendSource, main, git }) {
  const archive = Buffer.from('certified frontend archive');
  const identity = (sourceSha, extra = {}) => ({ format: 'codexia-backend-identity/v1', version: '0.1.2', sourceSha, profile: 'full',
    platform: 'linux/amd64', migrationFingerprint: migrationSetFingerprint(ledger), persistenceFormat: 1, apiEpoch: 1, ...extra });
  const installedImage = `ghcr.io/yohn-jp/codexia-backend@${digest('a')}`;
  const installedIdentity = identity('a'.repeat(40), { version: '0.1.1' });
  const certificate = { format: 'codexia-backend-deployment-certificate/v1', verifiedMainSha: backendSource, verifiedMainTree: 'c'.repeat(40),
    verifyRun: { event: 'push', branch: 'main', conclusion: 'success', ...target, headSha: backendSource, id: 100, attempt: 1 },
    producer: { event: 'workflow_run', sourceSha: backendSource, sourceTree: 'c'.repeat(40), runId: 101, attempt: 1, artifactId: 102,
      artifactDigest: digest('e'), receipt: { format: 'codexia-backend-build/v1', ...target, event: 'workflow_run', sourceSha: backendSource,
        sourceTree: 'c'.repeat(40), workflowRunId: 101, workflowRunNumber: 4, version: '0.1.2',
        artifacts: { full: { id: 102, digest: digest('e'), producerAttempt: 1, archiveSha256: 'e'.repeat(64) } } } },
    image: `ghcr.io/yohn-jp/codexia-backend@${digest('f')}`, identity: identity(backendSource) };
  const frontendIdentity = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: frontendSource, profile: 'full',
    apiEpoch: 1, oauthConfigIdentity: frontendOAuthConfigIdentity(settings) };
  const archiveSha256 = createHash('sha256').update(archive).digest('hex');
  const world = { backend: { image: installedImage, identity: installedIdentity }, frontend: { ...frontendIdentity, version: '0.1.1' } };
  const observation = () => ({
    host: { format: 'codexia-lifecycle-host/v1', hostId: h('a'), M: 'ready', H: 'ready', observedAt: now.toISOString(), topology: {}, transaction: null,
      database: { state: 'initialized', clusterId: '123', ledger, authState: 'ready', authSchemaSha256: schema, ownerBindingSha256: digest('d') },
      backend: { state: 'running', writer: { image: world.backend.image, identity: world.backend.identity, authMode: 'better-auth' } } },
    edge: { observedAt: now.toISOString(), origin: 'https://example.test', ingressDigest: digest('e'), deployment: { versionId: 'v1' },
      frontendState: 'running', frontend: world.frontend,
      backend: { name: 'codexia', version: world.backend.identity.version, profile: 'full', apiEpoch: 1, standaloneOAuth: true } },
    hostPinSha256: h('f'),
  });
  const candidate = { frontend: { identity: frontendIdentity, artifactDigest: archiveSha256, runId: 1, verifyRunId: 2, artifactId: 3 },
    authSchemas: [schema], priorBackend: { image: installedImage, identity: installedIdentity, verifiedMainSha: 'a'.repeat(40) } };
  const first = observation();
  const planned = planFromObservations({ ...first, candidateBackend: certificate, candidateFrontend: candidate.frontend, authSchemas: [schema],
    priorBackend: candidate.priorBackend, intent: 'update', window: null, now, context: target });
  const approved = { plan: planned.plan, planSha256: planned.planSha256,
    approval: { planSha256: planned.planSha256, grants: planned.plan.requiredApprovals } };
  return { certificate, candidate, approved, world, observation, archive, archiveSha256, frontendIdentity, installedImage, installedIdentity, git, main };
}

function request(s, stateDirectory, overrides = {}) {
  return {
    admission: { target, certificate: s.certificate, installed: { image: s.installedImage, identity: s.installedIdentity },
      expectedMainSha: s.certificate.verifiedMainSha, deployedUiEpoch: 1,
      frontend: { archive: s.archive, certifiedArchiveSha256: s.archiveSha256, identity: s.frontendIdentity, certifiedSourceSha: s.frontendIdentity.sourceSha },
      main: s.main, git: s.git },
    preflight: { mode: 'update', intent: 'update', candidate: s.candidate, approved: s.approved },
    changes: { frontend: true, backend: true }, approvals: [], ansibleStages: ['host', 'secrets', 'base'],
    previousRelease: s.installedImage, stateDirectory, ...overrides };
}

function ports(s, calls, hooks = {}) {
  return {
    observe: async () => { calls.push('observe'); return s.observation(); },
    ansible: { run: async (stage, _target, lock) => {
      calls.push(`ansible:${stage}:${lock ? 'locked' : 'unlocked'}`);
      await hooks[stage]?.(lock);
      if (stage === 'deploy') { s.world.backend = { image: s.certificate.image, identity: s.certificate.identity }; }
    } },
    lifecycle: { journalPresent: async () => false, recover: async () => {}, observeRelease: async () => s.world.backend.image },
    publishFrontend: async ({ lock }) => { calls.push(`frontend:${lock?.held() ? 'locked' : 'unlocked'}`); await hooks.frontend?.(); s.world.frontend = s.frontendIdentity; },
  };
}

const withoutGitHubVariables = async body => {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(GITHUB_|GH_|RUNNER_)/u.test(name)));
  for (const name of Object.keys(saved)) delete process.env[name];
  try { return await body(); } finally { Object.assign(process.env, saved); }
};

function setup(overrides) {
  const repo = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-state-'));
  const s = scenario({ frontendSource: repo.main, backendSource: repo.main, main: repo.main, git: (...a) => repo.git(...a), ...overrides?.(repo) });
  return { repo, state, s, cleanup: () => { fs.rmSync(repo.dir, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); } };
}

test('the canonical entry admits, plans, locks, deploys and re-observes in order without any GitHub variable', async () => {
  const { s, state, cleanup } = setup();
  try {
    const calls = [];
    const result = await withoutGitHubVariables(() => runDeployment({ request: request(s, state), ports: ports(s, calls), now }));
    assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    assert.deepEqual(calls.filter(call => !call.startsWith('observe')), ['frontend:locked', 'ansible:deploy:unlocked']);
    assert.equal(calls[0], 'observe', 'Preflight observation precedes every mutation');
    assert.ok(hostLockFree(state), 'the host lock is released after the transaction');
  } finally { cleanup(); }
});

test('a rejected Admission has no side effect: no observation, no stage, no host lock file', async () => {
  const cases = [
    ['tampered frontend', s => { s.archive = Buffer.from('tampered'); }, /certified digest/u],
    ['mutable Backend tag', s => { s.certificate.image = 'ghcr.io/yohn-jp/codexia-backend:latest'; }, /digest/u],
    ['uncertified main', s => { s.certificate.verifiedMainSha = '9'.repeat(40); }, /main revision|bound to successful/u],
  ];
  for (const [name, mutate, pattern] of cases) {
    const { s, state, cleanup } = setup();
    try {
      mutate(s);
      const calls = [];
      await assert.rejects(runDeployment({ request: request(s, state), ports: ports(s, calls), now }), pattern, name);
      assert.deepEqual(calls, [], name);
      assert.equal(fs.existsSync(path.join(state, 'host.lock')), false, name);
    } finally { cleanup(); }
  }
});

test('Backend and Frontend certified at unrelated sources are refused, still-current distinct sources are admitted', async () => {
  // Frontend certified at the base commit although the Frontend inputs changed afterwards: superseded.
  {
    const { s, state, cleanup } = setup(repo => ({ frontendSource: repo.base }));
    try {
      const calls = [];
      await assert.rejects(runDeployment({ request: request(s, state), ports: ports(s, calls), now }), /Frontend inputs/u);
      assert.deepEqual(calls, []);
    } finally { cleanup(); }
  }
  // Frontend certified at the commit that last changed it, Backend at a later main: both still current.
  {
    const { s, state, cleanup } = setup(repo => ({ frontendSource: repo.frontendChange }));
    try {
      const calls = [];
      const result = await runDeployment({ request: request(s, state), ports: ports(s, calls), now });
      assert.equal(result.verdict, 'VERIFIED', JSON.stringify(result));
    } finally { cleanup(); }
  }
  // Backend certified before a later Backend change: superseded.
  {
    const { s, state, cleanup } = setup(repo => ({ backendSource: repo.frontendChange }));
    try {
      await assert.rejects(runDeployment({ request: request(s, state), ports: ports(s, []), now }), /Backend inputs|main revision|source/u);
    } finally { cleanup(); }
  }
});

test('a plan that no longer matches the fresh observation stops before any lock or stage', async () => {
  const { s, state, cleanup } = setup();
  try {
    s.world.backend = { image: `ghcr.io/yohn-jp/codexia-backend@${digest('9')}`, identity: { ...s.installedIdentity, version: '0.1.0' } };
    const calls = [];
    await assert.rejects(runDeployment({ request: request(s, state), ports: ports(s, calls), now }), /changed after approval|Deployment/u);
    assert.deepEqual(calls.filter(call => !call.startsWith('observe')), []);
  } finally { cleanup(); }
});

test('a concurrent holder stops the transaction before any stage; the lock is held for the whole stage sequence', async () => {
  {
    const { s, state, cleanup } = setup();
    const outsider = acquireHostLock(state);
    try {
      const calls = [];
      const result = await runDeployment({ request: request(s, state), ports: ports(s, calls), now });
      assert.equal(result.phases.frontend, 'FAILED');
      assert.equal(result.phases.backend, 'NOT_RUN');
      assert.deepEqual(calls.filter(call => !call.startsWith('observe')), []);
    } finally { outsider.release(); cleanup(); }
  }
  {
    const { s, state, cleanup } = setup();
    try {
      const contenders = [];
      const hooks = { frontend: async () => { try { acquireHostLock(state).release(); contenders.push('acquired'); } catch (error) { contenders.push(error instanceof HostLockBusy ? 'busy' : 'other'); }
        contenders.push(hostLockFree(state) ? 'free' : 'held'); },
        deploy: async () => { contenders.push(hostLockFree(state) ? 'free' : 'held'); } };
      const result = await runDeployment({ request: request(s, state), ports: ports(s, [], hooks), now });
      assert.equal(result.verdict, 'VERIFIED');
      assert.deepEqual(contenders, ['busy', 'held', 'free']);
    } finally { cleanup(); }
  }
});

test('an ordinary update never reaches OpenTofu and Cloudflare changes need their own approval', async () => {
  const { s, state, cleanup } = setup();
  try {
    const calls = [];
    await runDeployment({ request: request(s, state, { changes: { backend: true } }), ports: ports(s, calls), now });
    assert.equal(calls.some(call => /cloudflare|tofu/u.test(call)), false);
    await assert.rejects(runDeployment({ request: request(s, state, { changes: { cloudflare: true } }), ports: ports(s, []), now }), /own approval/u);
  } finally { cleanup(); }
});
