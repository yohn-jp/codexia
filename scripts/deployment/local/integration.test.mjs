import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { migrationSetFingerprint } from '../../../packages/persistence-postgres/src/migration-set.ts';
import { zipOf } from '../engine/zip-fixture.mjs';
import { readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { runDeployment } from '../engine/run.mjs';
import { withHostLock, hostLockFree } from '../engine/lock.mjs';
import { changeInfrastructure, importObservedResources, readSensitiveOutputs, withPrivateDirectory } from '../engine/tofu.mjs';
import { createCloudflareObserver, loadContract, plannedImports } from './cloudflare-observer.mjs';
import { ansibleRunner, initialFrontendPublisher, lifecyclePort, normalFrontendPublisher } from '../engine/ports.mjs';
import { planFromObservations } from '../preflight/observe.mjs';
import { createGrantApprover } from './approvals.mjs';
import { EXIT, runLocalBootstrap } from './session.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { approvalDigest } from './approvals.mjs';

// The guided session driven end to end: the real Local Bootstrap session, the real engine (Admission, Preflight,
// host lock, phases), the real Ansible/lifecycle/Frontend adapters. The only substitutes are executables at the
// process boundary (`ansible-playbook` mutating a world file) and the Cloudflare edge client that records uploads.
const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const h = c => c.repeat(64); const digest = c => `sha256:${c.repeat(64)}`;
const ledger = [{ version: '0001-initial.sql', checksum: h('b') }];
const schema = digest('c');
const installedImage = `ghcr.io/yohn-jp/codexia-backend@${digest('a')}`;
const identity = (sourceSha, extra = {}) => ({ format: 'codexia-backend-identity/v1', version: '0.1.2', sourceSha, profile: 'full',
  platform: 'linux/amd64', migrationFingerprint: migrationSetFingerprint(ledger), persistenceFormat: 1, apiEpoch: 1, ...extra });

const fakeAnsible = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const stage = (/codexia_stage=(\\w+)/.exec(args.join(' ')) ?? [])[1] ?? args.find(arg => arg.startsWith('deploy/ansible/')).split('/').pop();
const vars = JSON.parse(fs.readFileSync(args[args.indexOf('--extra-vars') + 1].slice(1), 'utf8'));
fs.appendFileSync(process.env.WORLD + '.calls', JSON.stringify({ stage, locked: fs.existsSync('/proc/self/fd/9'), vars }) + '\\n');
const world = JSON.parse(fs.readFileSync(process.env.WORLD, 'utf8'));
const ledger = ${JSON.stringify(ledger)};
if (stage === 'prepare-owner-activation.yml' && vars.codexia_owner_setup_operation === 'owner-setup' && !process.env.NO_HANDOFF) {
  world.host.database = { ...world.host.database, ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: 'a'.repeat(64), pendingHandoff: false, encryptedHandoffPresent: true } };
}
if (stage === 'prepare-owner-activation.yml' && vars.codexia_owner_setup_operation === 'prepare-activation') {
  // The canonical operation closes the setup-only writer and fixes the owner subject; it never issues a grant.
  if (world.host.database.authState !== 'unprepared') process.exit(7);
  world.host.database = { ...world.host.database, authState: 'ready', settingsSha256: 'd'.repeat(64) }; world.host.backend = { state: 'absent' };
}
if (stage === 'connector') {
  world.host = { ...world.host, H: 'ready' };
  if (process.env.SETUP_IMAGE) { world.host.backend = { state: 'setup' }; world.host.topology = { ...world.host.topology, secretHashes: { 'codexia-auth-secret': 'a'.repeat(64) } };
    world.edge = { ...world.edge, routesReady: true, publicProtocolEnabled: false }; }
}
if (stage === 'bootstrap') {
  world.host = { ...world.host, H: 'partial', topology: { hostReadyExceptConnector: true, ...world.host.topology, secrets: { 'codexia-postgres-admin-password': true, 'codexia-postgres-app-password': true } },
    database: { ...world.host.database, state: 'initialized', clusterId: '123', ledger, authSchemaSha256: ${JSON.stringify(schema)}, ownerBindingSha256: ${JSON.stringify(digest('d'))}, authState: 'pending' } };
  // After first-time base the next operation is the Owner-setup route (R5), which needs the setup image and its checkpoint.
  if (process.env.SETUP_IMAGE) world.host.database = { ...world.host.database, setupImage: process.env.SETUP_IMAGE,
    ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: null, pendingHandoff: false, encryptedHandoffPresent: false } };
}
if (stage === 'deploy') {
  const certificate = JSON.parse(fs.readFileSync(vars.codexia_deployment_certificate_file, 'utf8'));
  world.host.backend = { state: 'running', writer: { image: certificate.image, identity: certificate.identity, authMode: 'better-auth' } };
  world.edge.backend = { name: 'codexia', version: certificate.identity.version, profile: 'full', apiEpoch: 1, standaloneOAuth: true };
  fs.writeFileSync(process.env.STATE + '/deployed-release.json', JSON.stringify({ image: certificate.image }));
}
fs.writeFileSync(process.env.WORLD, JSON.stringify(world));
`;

function scenario(kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-int-'));
  const gitEnv = { PATH: process.env.PATH, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv });
  git('init', '-q', '-b', 'main');
  const commit = (file, message) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), message + Math.random()); git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD').trim(); };
  commit('docs/readme.md', 'base'); commit('app/src/main.tsx', 'frontend'); const main = commit('packages/api/src/server.ts', 'backend');
  const state = path.join(dir, 'state'); fs.mkdirSync(state, { mode: 0o700 });
  const world = path.join(dir, 'world.json');
  const binary = path.join(dir, 'ansible-playbook'); fs.writeFileSync(binary, fakeAnsible, { mode: 0o700 });
  const archiveFiles = { 'index.html': '<html>certified</html>', '_headers': '/*\n  X-Test: 1\n', '_redirects': '/ /index.html 200\n' };
  const frontendIdentity = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: main, profile: 'full', apiEpoch: 1 };
  const archive = zipOf({ ...archiveFiles, 'desktop/update-identity.json': JSON.stringify(frontendIdentity) });
  const archiveSha256 = createHash('sha256').update(archive).digest('hex');
  const certificate = { format: 'codexia-backend-deployment-certificate/v1', verifiedMainSha: main, verifiedMainTree: 'c'.repeat(40),
    verifyRun: { event: 'push', branch: 'main', conclusion: 'success', ...target, headSha: main, id: 100, attempt: 1 },
    producer: { event: 'workflow_run', sourceSha: main, sourceTree: 'c'.repeat(40), runId: 101, attempt: 1, artifactId: 102, artifactDigest: digest('e'),
      receipt: { format: 'codexia-backend-build/v1', ...target, event: 'workflow_run', sourceSha: main, sourceTree: 'c'.repeat(40), workflowRunId: 101, workflowRunNumber: 4, version: '0.1.2',
        artifacts: { full: { id: 102, digest: digest('e'), producerAttempt: 1, archiveSha256: 'e'.repeat(64) } } } },
    image: `ghcr.io/yohn-jp/codexia-backend@${digest('f')}`, identity: identity(main) };
  const oldIdentity = identity('a'.repeat(40), { version: '0.1.1' });
  const database = { state: 'initialized', clusterId: '123', ledger, authState: 'ready', authSchemaSha256: schema, ownerBindingSha256: digest('d') };
  const old = { ...frontendIdentity, version: '0.1.1' };
  const worlds = {
    r8: { host: { H: 'ready', database, backend: { state: 'running', writer: { image: installedImage, identity: oldIdentity, authMode: 'better-auth' } } },
      edge: { deployment: { versionId: 'v1' }, frontendState: 'running', frontend: old, backend: { name: 'codexia', version: '0.1.1', profile: 'full', apiEpoch: 1, standaloneOAuth: true } } },
    r5: { host: { H: 'ready', database: { ...database, authState: 'pending', setupImage: certificate.image, databaseOid: '456',
      bootstrapIntent: { clusterId: '123', databaseOid: '456', image: certificate.image },
      ownerSetupCheckpoint: { setupMarkerPresent: true, grantBindingSha256: null, pendingHandoff: false, encryptedHandoffPresent: false } },
    backend: { state: 'setup' }, topology: { secretHashes: { 'codexia-auth-secret': h('1') } } },
      edge: { deployment: null, frontendState: 'absent', frontend: null, backend: null, routesReady: true, publicProtocolEnabled: false } },
    r4: { host: { H: 'absent', database: { state: 'absent', authState: 'absent' }, backend: { state: 'absent' }, topology: {} },
      edge: { deployment: null, frontendState: 'absent', frontend: null, backend: null } },
  };
  fs.writeFileSync(world, JSON.stringify(worlds[kind]));
  if (kind === 'r8') fs.writeFileSync(path.join(state, 'deployed-release.json'), JSON.stringify({ image: installedImage }));
  const readWorld = () => JSON.parse(fs.readFileSync(world, 'utf8'));
  const calls = () => (fs.existsSync(world + '.calls') ? fs.readFileSync(world + '.calls', 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  const uploads = [];
  const edge = { stage: async input => { uploads.push(input); return { versionId: 'v2', tag: 't' }; }, deployNormalVersion: async () => {
    const value = readWorld(); value.edge = { ...value.edge, deployment: { versionId: 'v2' }, frontend: frontendIdentity, ...(kind === 'r5' || kind === 'r4' ? { frontendState: 'running', routesReady: true, publicProtocolEnabled: false } : {}) }; fs.writeFileSync(world, JSON.stringify(value)); } };
  edge.deployForOwnerEnrollment = edge.deployNormalVersion;
  edge.observeLifecycle = async () => (await observeWorld()).edge;
  const baseEnvironment = { PATH: process.env.PATH, WORLD: world, STATE: state };
  const observeWorld = async () => {
    const value = readWorld(); const at = new Date().toISOString();
    return { host: { format: 'codexia-lifecycle-host/v1', hostId: h('a'), M: 'ready', observedAt: at, transaction: null, topology: {}, ...value.host },
      edge: { observedAt: at, origin: 'https://example.test', ingressDigest: digest('e'), ...value.edge }, hostPinSha256: h('f'), authSchemaQuery: 'select 1' };
  };
  const notices = [];
  const ui = { notice: line => notices.push(line), approve: async () => false };
  const release = { summary: { sourceSha: main, backendImage: certificate.image, frontendSha256: archiveSha256 }, cleanup: async () => {},
    admission: { certificate, expectedMainSha: main, main, git, frontend: { archive, certifiedArchiveSha256: archiveSha256, identity: frontendIdentity, certifiedSourceSha: main, producer: { artifactDigest: archiveSha256, runId: 1, producerAttempt: 1, artifactId: 2 } },
      bootstrapRelease: { archiveSha256: h('b') }, verifyRelease: async () => ({ archiveSha256: h('b'), sourceSha: main, ...target }) } };
  const deps = { clock: () => new Date(), ui, target, stateDirectory: state, windowMinutes: 60, allow: { update: [], rotate: [], delete: [] },
    checkEnvironment: async () => [{ id: 'fixture', status: 'OK', detail: 'ok' }], acquireRelease: async () => release,
    cloudflare: { select: async () => ({ accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32) }), token: async () => 't'.repeat(40),
      verifyAuthorPolicy: async expected => {
        const observed = { id: '11111111-1111-4111-8111-111111111111', name: 'Shared author policy', conditionsSha256: 'c'.repeat(64) };
        if (expected && JSON.stringify(expected) !== JSON.stringify(observed)) throw new Error('author policy changed');
        return observed;
      }, close: async () => ({ revoked: [], unknown: [] }) },
    observeWorld, authSchemas: [schema], priorBackend: kind === 'r8' ? { image: installedImage, identity: oldIdentity, verifiedMainSha: 'a'.repeat(40) } : null,
    createPlan: input => planFromObservations(input), engine: { runDeployment, withHostLock, changeInfrastructure, importObservedResources, withPrivateDirectory },
    ports: { observe: observeWorld, ansible: ansibleRunner({ binary, repositoryRoot: dir, inventory: path.join(dir, 'inventory.yml'), baseEnvironment }),
      lifecycle: lifecyclePort({ stateDirectory: state, quadletDirectory: path.join(dir, 'q'), lifecycleScript: path.join(dir, 'lifecycle.mjs'), target, baseEnvironment }),
      publishFrontend: ({ admitted, lock }) => (admitted.mode === 'bootstrap'
        ? initialFrontendPublisher({ edge, observeEdge: async () => (await observeWorld()).edge, producer: admitted.frontend.producer, recordRelease: async () => {}, assertCurrentSource: async () => {} })
        : normalFrontendPublisher({ edge, observeEdge: async () => ({ backend: readWorld().edge.backend, deployment: readWorld().edge.deployment }) }))({ admitted, lock }) } };
  return { dir, deps, env: baseEnvironment, notices, calls, uploads, readWorld, archiveFiles, archive, state, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const approvePlan = (s, sink) => async request => { sink.push(request); return true; };

test('an ordinary update (R8) runs through the real engine, uploads exactly the certified archive and does not run OpenTofu', async () => {
  const s = scenario('r8');
  try {
    const requests = [];
    s.deps.ui.approve = approvePlan(s, requests);
    s.deps.infrastructure = { observer: () => assert.fail('R8 must not observe or change Cloudflare infrastructure') };
    const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.equal(status, EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(s.calls().map(call => call.stage), ['deploy']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].id, 'r8');
    // the Worker upload is the certified archive's own files
    assert.equal(s.uploads.length, 1);
    const certified = await readArtifactFiles(s.archive);
    assert.deepEqual([...s.uploads[0].assets.keys()].sort(), [...certified.keys()].sort());
    for (const [name, bytes] of s.uploads[0].assets) assert.ok(bytes.equals(certified.get(name)), name);
    assert.ok(hostLockFree(s.state));
    // rerun on the converged state: nothing runs again
    const before = s.calls().length; s.uploads.length = 0;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    assert.equal(s.calls().length, before);
    assert.equal(s.uploads.length, 0);
  } finally { s.cleanup(); }
});

const r4Infrastructure = (s, { outputs }) => {
  s.deps.infrastructure = { observer: () => ({ observe: async t => ({ target: t, existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tunnel-1' }, absent: [] }), plannedImports: () => [] }),
    variables: {}, contract: { resources: {} }, config: () => ({}), prepare: async () => {},
    connectorPin: { version: '2026.11.0', sha256: h('1'), unitSha256: h('2') } };
  s.deps.rememberProbe = probe => { s.probe = probe; };
  s.deps.engine = { ...s.deps.engine, changeInfrastructure: async () => ({ status: 'NOOP' }), importObservedResources: async () => ({ status: 'NOOP' }),
    readSensitiveOutputs: async (lock, config, { names }) => { assert.ok(lock.held()); assert.deepEqual(names, ['tunnel_id', 'tunnel_token', 'service_token_credentials']); return outputs; } };
};
const outputsOf = { tunnel_id: 'tunnel-1', tunnel_token: 'tunnel-secret-token', service_token_credentials: { probe: { client_id: 'probe-id', client_secret: 'probe-secret' } } };

test('R4 runs host configuration (connector deferred), then approved Cloudflare convergence and connector install, and stops before Frontend/activation', async () => {
  const s = scenario('r4');
  try {
    const approvals = [];
    s.deps.ui.approve = async request => { approvals.push(request.id); return true; };
    r4Infrastructure(s, { outputs: outputsOf });
    const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.equal(status, EXIT.OK, s.notices.join('\n'));
    const calls = s.calls();
    assert.deepEqual(calls.map(call => call.stage), ['bootstrap', 'connector']);
    assert.equal(calls[0].vars.codexia_connector_deferred, true, 'the host stage defers the connector (it needs the IaC credential)');
    assert.equal(calls[1].locked, true, 'the connector stage runs under the host lock');
    assert.equal(calls[1].vars.codexia_connector_approved, true);
    assert.equal(calls[1].vars.codexia_connector_token, 'tunnel-secret-token', 'the credential comes from the approved State output');
    assert.deepEqual(s.probe, { clientId: 'probe-id', clientSecret: 'probe-secret' }, 'the probe credential is handed over in memory');
    assert.deepEqual(approvals, ['r4', 'connector-install']);
    assert.equal(s.uploads.length, 0, 'no Frontend publication under the R4 approval');
    assert.equal(s.readWorld().host.backend.state, 'absent', 'no activation under the R4 approval');
    assert.equal(s.readWorld().host.H, 'ready');
    assert.ok(hostLockFree(s.state));
    assert.ok(s.notices.some(line => /次の段階は新しい実観測と別承認/u.test(line)));
  } finally { s.cleanup(); }
});

test('an interrupted R4 (connector refused) resumes: the rerun converges the remaining stage without redoing approved work', async () => {
  const s = scenario('r4');
  try {
    r4Infrastructure(s, { outputs: outputsOf });
    s.deps.ui.approve = async request => request.id !== 'connector-install';
    const diagnostics = createDiagnostics({ command: 'run' });
    s.deps.diagnostics = diagnostics;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION, s.notices.join('\n'));
    const records = diagnostics.records();
    assert.ok(records.some(entry => entry.id === 'phase.cloudflare' && entry.status === 'VERIFIED'));
    const stopped = records.find(entry => entry.id === 'session');
    assert.equal(stopped.reason, 'NOT_APPROVED');
    assert.match(stopped.impact, /host-config, cloudflare/u);
    assert.doesNotMatch(stopped.impact, /変更は行っていない/u);
    assert.ok(s.notices.some(line => /部分完了: .*host-config, cloudflare/u.test(line)));
    assert.deepEqual(s.calls().map(call => call.stage), ['bootstrap']);
    assert.equal(s.readWorld().host.H, 'partial');
    assert.ok(hostLockFree(s.state));
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.equal(s.calls().at(-1).stage, 'connector');
    assert.equal(s.readWorld().host.H, 'ready');
  } finally { s.cleanup(); }
});

test('a missing connector credential in the State stops without re-issuing anything', async () => {
  const s = scenario('r4');
  try {
    r4Infrastructure(s, { outputs: { tunnel_id: 'tunnel-1' } });
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.deepEqual(s.calls().map(call => call.stage), ['bootstrap']);
    assert.ok(s.notices.some(line => /CONNECTOR_CREDENTIAL/u.test(line)));
  } finally { s.cleanup(); }
});

test('a refused or mismatched approval changes nothing and leaves the host lock free', async () => {
  const s = scenario('r8');
  try {
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 0);
    // a non-interactive grant for a different digest is refused as well
    s.deps.ui.approve = createGrantApprover([`r8@${'0'.repeat(64)}`], { notice: line => s.notices.push(line) });
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.ok(s.notices.some(line => line.includes('--approve r8@')));
    assert.equal(s.calls().length, 0);
    assert.equal(s.uploads.length, 0);
    assert.ok(hostLockFree(s.state));
  } finally { s.cleanup(); }
});

test('the exact grant printed for the plan approves it non-interactively; a changed artifact invalidates it', async () => {
  const s = scenario('r8');
  try {
    let printed = null;
    s.deps.ui.approve = async request => { printed = `${request.id}@${approvalDigest(request.id, request.binding)}`; return false; };
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.match(printed, /^r8@[a-f0-9]{64}$/u);
    s.deps.ui.approve = createGrantApprover([printed]);
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
  } finally { s.cleanup(); }
});

test('an unknown host observation is never approved or run', async () => {
  const s = scenario('r8');
  try {
    const value = s.readWorld(); value.host.H = 'unknown'; fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(value));
    s.deps.ui.approve = async () => assert.fail('an unknown state must not reach approval');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 0);
  } finally { s.cleanup(); }
});

const fakeTofu = `#!${process.execPath}
const fs = require('node:fs');
const cwd = process.cwd(); const args = process.argv.slice(2);
const log = line => fs.appendFileSync(cwd + '/tofu.log', line + '\\n');
log(args.join(' '));
const applied = fs.existsSync(cwd + '/applied');
if (args[0] === 'init') process.exit(0);
if (args[0] === 'state' && args[1] === 'pull') { process.stdout.write(applied ? JSON.stringify({ serial: 1, lineage: 'l', resources: [{ mode: 'managed', type: 'terraform_data', name: 'a', instances: [{ attributes: { id: 'real-a' } }] }] }) : ''); process.exit(0); }
if (args[0] === 'plan') process.exit(applied ? 0 : 2);
if (args[0] === 'show') { process.stdout.write(JSON.stringify({ format_version: '1.2', variables: { account_id: { value: 'a'.repeat(32) }, zone_id: { value: 'b'.repeat(32) } },
  resource_changes: [{ address: 'terraform_data.a', mode: 'managed', change: { actions: ['create'], before: null, after: { v: fs.existsSync(cwd + '/variant') ? 2 : 1 } } }] })); process.exit(0); }
if (args[0] === 'apply') { fs.writeFileSync(cwd + '/applied', ''); process.exit(0); }
process.exit(1);
`;

test('Cloudflare convergence creates only what was observed absent, only after its own approval, under the host lock', async () => {
  const s = scenario('r8');
  try {
    const home = path.join(s.dir, 'home'); const creds = path.join(home, '.config/codexia-opentofu');
    fs.mkdirSync(creds, { recursive: true, mode: 0o700 });
    for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(creds, name), 'secret\n', { mode: 0o600 });
    const work = path.join(s.dir, 'hcl'); fs.mkdirSync(work);
    const tofuBinary = path.join(work, 'tofu'); fs.writeFileSync(tofuBinary, fakeTofu, { mode: 0o700 });
    const approvals = [];
    const { convergeCloudflare } = await import('./session.mjs');
    const t = { accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32) };
    const observation = { target: t, existing: {}, absent: ['terraform_data.a'] };
    const deps = { ...s.deps, ui: { notice: s.deps.ui.notice, approve: async request => { approvals.push(request); return false; } },
      infrastructure: { variables: {}, contract: { resources: { 'terraform_data.a': {} } },
        observer: () => ({ observe: async () => observation, plannedImports: () => [] }), prepare: async () => {},
        config: token => ({ serviceHome: home, socketDirectory: '/run/pg', cliConfigFile: path.join(work, 'cli.tfrc'), tofuBinary, workingDirectory: work, token }) } };
    await assert.rejects(convergeCloudflare({ deps, target: t }), /承認されなかった/u);
    assert.ok(!fs.existsSync(path.join(work, 'applied')), 'a refused approval never applies');
    assert.equal(approvals[0].id, 'cloudflare-change');
    assert.match(approvals[0].binding.planDigest, /^[a-f0-9]{64}$/u, 'the approval is bound to the saved Plan digest');
    assert.deepEqual(approvals[0].binding.authorPolicy,
      { id: '11111111-1111-4111-8111-111111111111', name: 'Shared author policy', conditionsSha256: 'c'.repeat(64) },
      'the existing exact Plan approval is also bound to the observed author-policy conditions');
    assert.ok(approvals[0].details.some(line => line.includes('conditions sha256')));
    // an approval for one Plan never authorises a different one: the Plan changes after review and the digest differs
    const approvedDigest = approvals[0].binding.planDigest;
    fs.writeFileSync(path.join(work, 'variant'), '');
    deps.ui.approve = async request => request.binding.planDigest === approvedDigest;
    await assert.rejects(convergeCloudflare({ deps, target: t }), /承認されなかった/u);
    assert.ok(!fs.existsSync(path.join(work, 'applied')), 'a changed Plan is stopped under the lock and nothing is applied');
    fs.rmSync(path.join(work, 'variant'));
    deps.ui.approve = async request => request.binding.planDigest === approvedDigest;
    assert.equal(await convergeCloudflare({ deps, target: t }), 'APPLIED');
    assert.ok(fs.existsSync(path.join(work, 'applied')));
    assert.ok(hostLockFree(s.state));
    const log = fs.readFileSync(path.join(work, 'tofu.log'), 'utf8');
    assert.ok(log.indexOf('plan') < log.indexOf('apply'), 'the saved plan is reviewed before apply');
    assert.doesNotMatch(log, /t{40}/u, 'the token is never an argument');
    fs.rmSync(path.join(work, 'applied'));
    let verification = 0;
    deps.cloudflare.verifyAuthorPolicy = async expected => {
      const observed = { id: '11111111-1111-4111-8111-111111111111', name: 'Shared author policy',
        conditionsSha256: verification++ === 0 ? 'c'.repeat(64) : 'd'.repeat(64) };
      if (expected && JSON.stringify(expected) !== JSON.stringify(observed)) throw new Error('author policy changed');
      return observed;
    };
    deps.ui.approve = async () => true;
    await assert.rejects(convergeCloudflare({ deps, target: t }), /author policy changed/u);
    assert.ok(!fs.existsSync(path.join(work, 'applied')), 'a policy change while approval was pending prevents apply');
    assert.ok(hostLockFree(s.state));
  } finally { s.cleanup(); }
});

const recipientA = `age1${'q'.repeat(58)}`; const recipientB = `age1${'p'.repeat(58)}`;
const printedGrant = async (s, recipient) => {
  let printed = null;
  s.deps.ownerAgeRecipient = recipient;
  s.deps.ui.approve = async request => { printed = `${request.id}@${approvalDigest(request.id, request.binding)}`; return false; };
  await runLocalBootstrap({ command: 'run', deps: s.deps });
  return printed;
};

test('R5 end to end: initial Frontend publication, re-observation, a separate recipient-bound approval, the existing owner-setup playbook, and handoff verification', async () => {
  const s = scenario('r5');
  try {
    // Operation 1: the Frontend is absent. Only the Frontend is published; no playbook runs and no owner grant is issued.
    const first = [];
    s.deps.ui.approve = async request => { first.push(request.id); return true; };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(first, ['r5']);
    assert.equal(s.uploads.length, 1);
    assert.equal(s.calls().length, 0, 'the Frontend publication runs no owner-setup');
    assert.equal(s.readWorld().edge.frontendState, 'running');
    assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.encryptedHandoffPresent, false);

    // Operation 2: re-observed as R5 owner registration. The approval names the recipient.
    const grantA = await printedGrant(s, recipientA);
    assert.match(grantA, /^r5-owner-setup@[a-f0-9]{64}$/u);
    const details = [];
    s.deps.ui.approve = async request => { details.push(...request.details); return false; };
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.ok(details.some(line => line.includes(recipientA)), 'the approval screen shows the recipient');

    // A's approval cannot be replayed for recipient B: stopped before the playbook, no side effect.
    s.deps.ownerAgeRecipient = recipientB;
    s.deps.ui.approve = createGrantApprover([grantA], { notice: line => s.notices.push(line) });
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 0);
    assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.encryptedHandoffPresent, false);
    assert.ok(hostLockFree(s.state));

    // Refused approval and a missing recipient also change nothing.
    s.deps.ui.approve = async () => false;
    s.deps.ownerAgeRecipient = recipientA;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    s.deps.ownerAgeRecipient = undefined; s.deps.ui.approve = async () => assert.fail('no recipient: must not reach approval');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 0);

    // The playbook runs but the host does not show the encrypted handoff: never reported as success.
    s.deps.ownerAgeRecipient = recipientA; s.deps.ui.approve = createGrantApprover([grantA]);
    s.env.NO_HANDOFF = '1';
    assert.notEqual(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, 'no observed handoff must not be success');
    assert.equal(s.calls().length, 1);
    assert.ok(hostLockFree(s.state));
    delete s.env.NO_HANDOFF; 

    // A's own approval proceeds through the existing path: the playbook, under the engine host lock, for recipient A.
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    const calls = s.calls();
    assert.equal(calls.at(-1).stage, 'prepare-owner-activation.yml');
    assert.equal(calls.at(-1).locked, true);
    assert.equal(calls.at(-1).vars.codexia_owner_setup_age_recipient, recipientA);
    assert.equal(calls.at(-1).vars.codexia_owner_setup_operation, 'owner-setup');
    assert.equal(s.readWorld().host.database.ownerSetupCheckpoint.encryptedHandoffPresent, true);
    assert.ok(hostLockFree(s.state));
  } finally { s.cleanup(); }
});

// ---- Adopting an existing Cloudflare Tunnel (R4): base → settle → import → connector, with the real engine functions ----
// Real: session, engine (Admission, Preflight, host lock, settle), Cloudflare observer, OpenTofu import/plan/output
// transactions and the connector installation. Substituted at the process boundary: `ansible-playbook`, `tofu` (a stateful
// stand-in keeping its State in the working directory) and the Cloudflare REST API (a fake `fetch`).
const adoptRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../');
const adoptJson = name => JSON.parse(fs.readFileSync(path.join(adoptRoot, 'deploy/cloudflare', `${name}.json`), 'utf8'));
const ADOPT = { account: 'a'.repeat(32), zone: 'b'.repeat(32), tunnel: '11111111-2222-4333-8444-555555555555', author: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  product: 'codexia.example.test', management: 'ssh.example.test', repo: 1450072993 };

function existingCloudflareWorld() {
  const probes = adoptJson('identity-probes'); const publics = adoptJson('public-protocol-paths'); const ui = adoptJson('ui-routes');
  const cname = { type: 'CNAME', content: `${ADOPT.tunnel}.cfargotunnel.com`, proxied: true };
  const apps = [{ id: 'app-product', domain: ADOPT.product, type: 'self_hosted' }, { id: 'app-management', domain: ADOPT.management, type: 'self_hosted' },
    ...Object.keys(probes).map(key => ({ id: `app-probe-${key}`, domain: `${ADOPT.product}${probes[key].path}`, type: 'self_hosted' })),
    ...Object.keys(publics).map(key => ({ id: `app-public-${key}`, domain: `${ADOPT.product}${publics[key].path}`, type: 'self_hosted' }))];
  const routes = [...ui.routes.map(item => ({ script: 'codexia-frontend', pattern: `${ADOPT.product}${item}` })),
    ...ui.originRoutes.map(item => ({ script: null, pattern: `${ADOPT.product}${item}` }))].map((route, index) => ({ id: `route-${index}`, ...route }));
  return { tunnels: [{ id: ADOPT.tunnel, name: 'codexia', config_src: 'cloudflare', deleted_at: null }], tags: [{ name: `codexia-${ADOPT.repo}` }],
    policies: [{ id: 'pol-probe', name: `Codexia ${ADOPT.repo} identity-probe` }, { id: 'pol-ssh', name: `Codexia SSH (${ADOPT.repo})` },
      { id: 'pol-public', name: `Codexia ${ADOPT.repo} public-protocol` }, { id: ADOPT.author, name: 'Shared author policy' }],
    apps, workers: [{ id: 'worker-1', name: 'codexia-frontend', subdomain: { enabled: false, previews_enabled: false } }], routes,
    tokens: [{ id: 'tok-probe', name: `codexia-${ADOPT.repo}-probe` }],
    dns: { [ADOPT.product]: [{ id: 'dns-product', name: ADOPT.product, ...cname }], [ADOPT.management]: [{ id: 'dns-management', name: ADOPT.management, ...cname }] } };
}

const adoptFetch = data => async url => {
  const u = new URL(url); const p = u.pathname.replace('/client/v4', '');
  const body = items => new Response(JSON.stringify({ success: true, errors: [], messages: [], result: items, result_info: { page: 1, total_pages: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  const map = { [`/accounts/${ADOPT.account}/cfd_tunnel`]: data.tunnels, [`/accounts/${ADOPT.account}/access/tags`]: data.tags, [`/accounts/${ADOPT.account}/access/policies`]: data.policies,
    [`/accounts/${ADOPT.account}/access/apps`]: data.apps, [`/accounts/${ADOPT.account}/workers/workers`]: data.workers, [`/accounts/${ADOPT.account}/access/service_tokens`]: data.tokens,
    [`/zones/${ADOPT.zone}/workers/routes`]: data.routes };
  if (p in map) return body(map[p]);
  if (p === `/zones/${ADOPT.zone}/dns_records`) return body(data.dns[u.searchParams.get('name')] ?? []);
  return new Response('{}', { status: 404 });
};

const statefulTofu = `#!${process.execPath}
const fs = require('node:fs');
const cwd = process.cwd(); const args = process.argv.slice(2); const file = cwd + '/fake-state.json';
const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { serial: 0, resources: [] });
fs.appendFileSync(cwd + '/tofu.log', args.join(' ') + '\\n');
if (args[0] === 'init') process.exit(0);
if (args[0] === 'state' && args[1] === 'pull') { const state = read(); process.stdout.write(state.resources.length ? JSON.stringify({ ...state, serial: state.serial || 1 }) : ''); process.exit(0); }
if (args[0] === 'import') {
  const [address, id] = args.slice(-2); const match = /^([a-z0-9_]+)\\.([A-Za-z0-9_-]+)(?:\\["(.*)"\\])?$/.exec(address); const state = read();
  state.resources.push({ mode: 'managed', type: match[1], name: match[2], instances: [{ ...(match[3] === undefined ? {} : { index_key: match[3] }), attributes: { id: id.split('/').at(-1) } }] });
  fs.writeFileSync(file, JSON.stringify(state)); process.exit(0);
}
if (args[0] === 'plan') process.exit(0);
if (args[0] === 'output') { process.stdout.write(fs.readFileSync(cwd + '/outputs.json', 'utf8')); process.exit(0); }
process.exit(1);
`;

test('adopting an existing Tunnel: base → settle → approved import of the observed resources → connector from the State credential, through the real engine', async () => {
  const s = scenario('r4');
  s.env.SETUP_IMAGE = `ghcr.io/yohn-jp/codexia-backend@sha256:${'f'.repeat(64)}`; // the converged base leaves the Owner-setup precondition for the next route
  try {
    const home = path.join(s.dir, 'home'); const creds = path.join(home, '.config/codexia-opentofu');
    fs.mkdirSync(creds, { recursive: true, mode: 0o700 });
    for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(creds, name), 'secret\n', { mode: 0o600 });
    const work = path.join(s.dir, 'hcl'); fs.mkdirSync(work);
    const tofuBinary = path.join(work, 'tofu'); fs.writeFileSync(tofuBinary, statefulTofu, { mode: 0o700 });
    fs.writeFileSync(path.join(work, 'outputs.json'), JSON.stringify({ tunnel_id: { value: ADOPT.tunnel }, tunnel_token: { value: 'tunnel-secret-token' },
      service_token_credentials: { value: { probe: { client_id: 'probe-id', client_secret: 'probe-secret' } } } }));
    const world = existingCloudflareWorld();
    const variables = { repository_id: ADOPT.repo, author_policy_id: ADOPT.author, product_hostname: ADOPT.product, management_hostname: ADOPT.management,
      tunnel_name: 'codexia', worker_name: 'codexia-frontend', service_token_purposes: ['probe'] };
    const contract = loadContract();
    const config = { serviceHome: home, socketDirectory: '/run/pg', cliConfigFile: path.join(work, 'cli.tfrc'), tofuBinary, workingDirectory: work };
    s.deps.cloudflare.select = async () => ({ accountId: ADOPT.account, zoneId: ADOPT.zone });
    s.deps.infrastructure = { variables: {}, contract, prepare: async () => {}, config: token => ({ ...config, token }),
      connectorPin: { version: '2026.11.0', sha256: h('1'), unitSha256: h('2') },
      observer: token => ({ observe: createCloudflareObserver({ token, fetch: adoptFetch(world), contract, hcl: { directory: path.join(adoptRoot, 'deploy/opentofu/cloudflare') }, variables }).observe,
        plannedImports: ({ observation, state }) => plannedImports({ observation, state, contract }) }) };
    s.deps.rememberProbe = probe => { s.probe = probe; };
    s.deps.engine = { ...s.deps.engine, readSensitiveOutputs };
    const approvals = [];
    s.deps.ui.approve = async request => { approvals.push(request); return true; };
    const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.equal(status, EXIT.OK, s.notices.join('\n'));
    // base then connector, in order; the connector runs under the host lock with the State's credential, delivered by file
    assert.deepEqual(s.calls().map(call => call.stage), ['bootstrap', 'connector']);
    assert.equal(s.calls()[1].locked, true);
    assert.equal(s.calls()[1].vars.codexia_connector_token, 'tunnel-secret-token');
    assert.deepEqual(s.probe, { clientId: 'probe-id', clientSecret: 'probe-secret' });
    // the import is its own approval, bound to exactly the observed resources, and every one was imported through `tofu import`
    assert.deepEqual(approvals.map(request => request.id), ['r4', 'cloudflare-adopt', 'connector-install']);
    const adopt = approvals.find(request => request.id === 'cloudflare-adopt');
    assert.ok(adopt.binding.imports.some(item => item.includes(ADOPT.tunnel)));
    const log = fs.readFileSync(path.join(work, 'tofu.log'), 'utf8').split('\n').filter(Boolean);
    const imported = log.filter(line => line.startsWith('import'));
    assert.equal(imported.length, adopt.binding.imports.length);
    assert.ok(imported.some(line => line.endsWith(`${ADOPT.account}/${ADOPT.tunnel}`)));
    assert.ok(log.some(line => line.startsWith('plan')), 'the residual difference is planned (and found converged)');
    assert.ok(!log.some(line => line.startsWith('apply')), 'adopting existing resources applies nothing');
    assert.doesNotMatch(log.join('\n'), /tunnel-secret-token/u);
    assert.ok(hostLockFree(s.state));
    // Re-observe and re-run through the real session and engine, approving everything that is asked (no denial involved).
    // The adopted Cloudflare resources and the connector are already converged, so the next operation is the Owner route R5.
    const tofuLogBefore = fs.readFileSync(path.join(work, 'tofu.log'), 'utf8');
    const callsBefore = s.calls().length; const approvalsBefore = approvals.length; s.notices.length = 0;
    s.deps.ui.approve = async request => { approvals.push(request); return true; };
    const rerun = await runLocalBootstrap({ command: 'run', deps: s.deps });
    const rerunText = s.notices.join('\n');
    assert.equal(rerun, EXIT.OK, rerunText);
    assert.match(rerunText, /経路: R5 /u, 'the converged host moves on to the next route instead of repeating R4');
    assert.match(rerunText, /結果: VERIFIED/u);
    assert.match(rerunText, /次の段階は新しい実観測と別承認で開始する/u, 'the following operation stays separately approved');
    assert.deepEqual(approvals.slice(approvalsBefore).map(request => request.id), ['r5'], 'only the R5 stage approval is requested: no R4, cloudflare-adopt or connector-install');
    assert.equal(s.calls().length, callsBefore, 'no Ansible stage (base, connector) is placed again');
    assert.equal(fs.readFileSync(path.join(work, 'tofu.log'), 'utf8'), tofuLogBefore, 'no re-import, plan or apply runs against the converged State');
    assert.ok(hostLockFree(s.state));
  } finally { s.cleanup(); }
});

test('after the owner registers (A=unprepared) the same entry prepares activation under its own approval, never re-issues a grant, then reaches R6', async () => {
  const s = scenario('r5');
  try {
    s.deps.ui.approve = async () => true; s.deps.ownerAgeRecipient = recipientA;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n')); // Frontend publication
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n')); // owner-setup (grant handoff)
    assert.deepEqual(s.calls().map(call => call.vars.codexia_owner_setup_operation), ['owner-setup']);

    // The Owner registers over the setup-only HTTPS route: the host now observes a consumed grant with exactly one owner (A=unprepared).
    const registered = s.readWorld(); registered.host.database.authState = 'unprepared'; fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(registered));
    const ids = []; let planned = null;
    s.deps.ui.approve = async request => { ids.push(request.id); planned ??= request; return false; };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.deepEqual(ids, ['r5-prepare-activation'], 'a registered owner gets the preparation gate, not the grant issuing gate');
    assert.equal(s.calls().length, 1, 'declining runs nothing');
    assert.ok(!s.notices.some(line => /--owner-age-recipient/u.test(line) && /停止\[OWNER_RECIPIENT\]/u.test(line)), 'no recipient is asked for');

    // An approval of the owner-setup gate cannot be replayed for the preparation.
    s.deps.ui.approve = createGrantApprover([`r5-owner-setup@${approvalDigest('r5-owner-setup', planned.binding)}`], { notice: () => {} });
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION);
    assert.equal(s.calls().length, 1);

    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    const calls = s.calls();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].vars.codexia_owner_setup_operation, 'prepare-activation');
    assert.equal(calls[1].vars.codexia_owner_setup_edge_approved, false);
    assert.equal(calls[1].vars.codexia_owner_setup_age_recipient, undefined, 'no grant recipient: nothing is issued');
    assert.equal(calls[1].locked, true);
    assert.equal(s.readWorld().host.database.authState, 'ready');
    assert.equal(s.readWorld().host.backend.state, 'absent');
    assert.ok(hostLockFree(s.state));

    // Re-run on the prepared host: observed A=ready/B=absent is R6, never R5 again, and a second prepare never runs.
    const ids2 = [];
    s.deps.ui.approve = async request => { ids2.push(request.id); return false; };
    s.notices.length = 0;
    await runLocalBootstrap({ command: 'run', deps: s.deps });
    assert.deepEqual(ids2, ['r6'], s.notices.join('\n'));
    assert.equal(s.calls().length, 2);

    // R6 under its own approval activates the certified Backend once; a re-run neither prepares, issues nor deploys again.
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(s.calls().map(call => call.stage), ['prepare-owner-activation.yml', 'prepare-owner-activation.yml', 'deploy']);
    assert.equal(s.readWorld().host.backend.state, 'running');
    s.notices.length = 0;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.equal(s.calls().length, 3, 'the activated installation never returns to registration or activation');
    assert.ok(hostLockFree(s.state));
  } finally { s.cleanup(); }
});

test('public protocol: only a converged runtime may take the approved transition; R5 and earlier never; the same OpenTofu transaction applies it and the edge is re-observed', async () => {
  const protocol = { enabled: false, requested: false };
  const deploy = s => {
    s.deps.infrastructure = { variables: {}, contract: { resources: {} }, config: () => ({}), prepare: async () => {},
      observer: () => ({ observe: async t => ({ target: t, existing: {}, absent: [] }), plannedImports: () => [] }) };
    s.deps.protocol = { enabled: () => protocol.enabled, request: () => { protocol.requested = true; }, paths: () => ['/mcp'] };
    const converge = [];
    s.deps.engine = { ...s.deps.engine, importObservedResources: async () => ({ status: 'NOOP' }),
      changeInfrastructure: async (lock, config, input) => {
        assert.ok(lock.held(), 'the transition runs under the engine host lock');
        converge.push({ update: [...input.allow.update] });
        assert.equal(protocol.requested, true, 'the desired value is requested before the plan');
        const world = s.readWorld(); world.edge = { ...world.edge, publicProtocolEnabled: true }; fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(world));
        protocol.enabled = true;
        return { status: 'APPLIED' };
      } };
    return converge;
  };

  // R5 (Owner registration pending): the transition is refused with no side effect and no approval.
  const early = scenario('r5');
  try {
    const converge = deploy(early); early.deps.enablePublicProtocol = true;
    early.deps.ui.approve = async () => assert.fail('R5 must not reach the public-protocol approval');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: early.deps }), EXIT.NEEDS_ACTION);
    assert.ok(early.notices.some(line => /PROTOCOL_NOT_ADMITTED/u.test(line)));
    assert.equal(converge.length, 0); assert.equal(protocol.requested, false);
  } finally { early.cleanup(); }

  // A converged runtime: refused approval changes nothing; the approval then applies exactly the ingress update.
  const s = scenario('r8');
  try {
    // converge the runtime first so that the plan is a no-op
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    const converge = deploy(s); s.deps.enablePublicProtocol = true;
    const asked = [];
    s.deps.ui.approve = async request => { asked.push(request); return false; };
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.NEEDS_ACTION, s.notices.join('\n'));
    assert.deepEqual(asked.map(request => request.id), ['public-protocol']);
    assert.equal(converge.length, 0, 'a refused approval applies nothing');
    s.deps.ui.approve = async () => true;
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK, s.notices.join('\n'));
    assert.deepEqual(converge, [{ update: ['cloudflare_zero_trust_tunnel_cloudflared_config.codexia'] }]);
    assert.equal(s.readWorld().edge.publicProtocolEnabled, true);
    // already enabled by observation: nothing is asked or applied again
    s.deps.ui.approve = async () => assert.fail('an enabled protocol is not re-approved');
    assert.equal(await runLocalBootstrap({ command: 'run', deps: s.deps }), EXIT.OK);
    assert.equal(converge.length, 1);
    assert.ok(hostLockFree(s.state));
  } finally { s.cleanup(); }
});
