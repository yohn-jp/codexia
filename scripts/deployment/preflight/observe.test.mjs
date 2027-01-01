import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { selectReleaseSource } from '../../release/components/source-gate.mjs';
import {
  backendExpectedByHost,
  interruptedEpochStep,
  planFromObservations as observeWithContext,
  r4PublicationReady,
  r4PublicationUnmet,
} from './observe.mjs';
import { baseQuadletNames, frontendCandidateSourceEligible, parsePreflightRequest } from './run.mjs';

const context = { repository: 'yohn-jp/codexia', owner: 'yohn-jp', repo: 'codexia', repositoryId: 1450072993, ownerId: 405 };
const planFromObservations = evidence => observeWithContext({ ...evidence, context });

test('R4 publication readiness and its diagnosis come from one decision and require converged Tunnel ingress', () => {
  const host = {
    M: 'ready',
    H: 'ready',
    database: { state: 'initialized', authState: 'pending' },
    transaction: null,
    topology: { systemUnits: { gateState: 'closed' } },
    backend: { state: 'absent' },
  };
  const edge = { routesReady: true, ingressConverged: true, backend: null };
  assert.equal(r4PublicationReady(host, edge), true);
  assert.deepEqual(r4PublicationUnmet(host, edge), []);
  const stale = { ...edge, ingressConverged: false };
  assert.equal(r4PublicationReady(host, stale), false);
  assert.deepEqual(r4PublicationUnmet(host, stale), ['Tunnel ingressが承認済みの構成に収束していない']);
});

test('R4 base observation excludes the separately managed setup and production API slot', () => {
  assert.deepEqual(
    [...baseQuadletNames],
    ['codexia.network', 'codexia-data.network', 'codexia-postgres.volume', 'codexia-data.volume', 'codexia-db.container'],
  );
  assert.equal(baseQuadletNames.includes('codexia-api.container'), false);
});

test('the host observation entrypoint loads from a clean checkout without evidence-reader dependencies', () => {
  const root = mkdtempSync(join(tmpdir(), 'codexia-preflight-import-'));
  try {
    for (const path of [
      'scripts/deployment/preflight/run.mjs',
      'scripts/github/repository.mjs',
      'scripts/deployment/preflight/preservation.mjs',
      'scripts/deployment/preflight/evidence-digest.mjs',
      'scripts/deployment/preflight/edge-failure.mjs',
      'scripts/deployment/preflight/failure-cause.mjs',
      'scripts/deployment/engine/host-observation.mjs',
      'scripts/deployment/engine/host-program.mjs',
      'scripts/deployment/engine/lock.mjs',
      'scripts/deployment/engine/target.mjs',
      'scripts/deployment/host/observe.mjs',
      'scripts/deployment/host/root-operation.mjs',
      'scripts/deployment/host/common.mjs',
      'scripts/deployment/host/db-container.mjs',
      'deploy/ansible/lifecycle.mjs',
      'packages/api/src/auth-schema.ts',
      'packages/api/queries/auth-schema/auth-schema-fingerprint-with-pg-class.sql',
    ]) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(new URL(`../../../${path}`, import.meta.url), target);
    }
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "const entry = await import('./scripts/deployment/preflight/run.mjs'); if (typeof entry.readLifecycleHost !== 'function') process.exit(1);",
      ],
      { cwd: root },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const h = c => c.repeat(64);
const now = new Date('2026-11-24T00:00:00.000Z');
const window = { id: 'maintenance', notBefore: '2026-11-23T23:55:00.000Z', notAfter: '2026-11-24T01:00:00.000Z' };
const schemaFingerprint = `sha256:${h('b')}`;
const schema = `sha256:${h('c')}`;
const image = c => `ghcr.io/yohn-jp/codexia-backend@sha256:${h(c)}`;
function fixture() {
  const identity = {
    format: 'codexia-backend-identity/v1',
    version: '1.0.0',
    sourceSha: 'a'.repeat(40),
    profile: 'full',
    platform: 'linux/amd64',
    migrationFingerprint: schemaFingerprint,
    apiEpoch: 2,
    persistenceFormat: 2,
  };
  const frontend = { format: 'codexia-frontend-identity/v1', version: '1.0.0', sourceSha: 'f'.repeat(40), profile: 'full', apiEpoch: 2 };
  const candidateBackend = { image: image('d'), identity, verifiedMainSha: 'a'.repeat(40) };
  return {
    host: {
      format: 'codexia-lifecycle-host/v1',
      hostId: h('a'),
      M: 'ready',
      H: 'ready',
      observedAt: now.toISOString(),
      topology: {},
      transaction: null,
      database: {
        state: 'initialized',
        clusterId: '123',
        schemaPlan: {
          from: `sha256:${h('1')}`,
          target: schemaFingerprint,
          steps: 0,
          digest: `sha256:${h('2')}`,
          stepsDigest: `sha256:${h('3')}`,
          destructive: false,
          auth: false,
          changes: [],
          operations: [],
        },
        authState: 'ready',
        authSchemaSha256: schema,
        ownerBindingSha256: `sha256:${h('d')}`,
      },
      backend: { state: 'running', writer: { image: image('d'), identity, authMode: 'better-auth' } },
    },
    edge: {
      observedAt: now.toISOString(),
      origin: 'https://example.test',
      ingressDigest: `sha256:${h('e')}`,
      deployment: { versionId: 'version-one' },
      frontendState: 'running',
      frontend,
      frontendArtifactDigest: h('1'),
      backend: { name: 'codexia', version: '1.0.0', profile: 'full', apiEpoch: 2, standaloneOAuth: true },
    },
    hostPinSha256: h('f'),
    candidateBackend,
    candidateFrontend: { identity: frontend, artifactDigest: h('1'), runId: 1, verifyRunId: 2, artifactId: 3 },
    priorBackend: candidateBackend,
    authSchemas: [schema],
    intent: 'update',
    window,
    now,
  };
}
function absentFrontend(f) {
  Object.assign(f.edge, { deployment: null, frontendState: 'absent', frontend: null });
}
function absentBackend(f) {
  f.host.backend = { state: 'absent' };
  f.edge.backend = null;
  f.priorBackend = null;
}

test('a verified R2 restoration can only continue through an explicitly approved R3 plan', () => {
  const f = fixture();
  absentBackend(f);
  f.intent = 'restore';
  f.host.topology.systemUnits = { gateState: 'closed' };
  f.candidateFrontend.identity = { ...f.candidateFrontend.identity, deploymentConfigIdentity: h('8'), deploymentConfigMode: 'candidate' };
  f.edge.frontend = { ...f.candidateFrontend.identity };
  f.edge.routesReady = true;
  Object.assign(f.host.database, { databaseOid: '456', settingsSha256: h('e') });
  const ready = {
    operationId: 'restore-20261124-01',
    evidenceSha256: h('2'),
    release: {
      image: f.candidateBackend.image,
      sourceSha: f.candidateBackend.identity.sourceSha,
      frontendArtifactSha256: f.candidateFrontend.artifactDigest,
    },
    window: f.window,
  };
  f.host.recovery = ready;
  const { plan } = planFromObservations(f);
  assert.equal(plan.candidateRoute, 'R3');
  assert.deepEqual(plan.requiredApprovals, ['maintenance', 'recovery', 'publication']);
  assert.deepEqual(plan.blockers, ['approval-required']);
  assert.equal(plan.observation.binding.backupSha256, ready.evidenceSha256);
  assert.equal(plan.observation.recoveryOperationId, ready.operationId);

  for (const recovery of [
    undefined,
    { ...ready, release: { ...ready.release, image: image('7') } },
    { ...ready, release: { ...ready.release, frontendArtifactSha256: h('3') } },
    { ...ready, window: { ...f.window, id: 'different-approval' } },
  ]) {
    f.host.recovery = recovery;
    assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  }
  f.host.recovery = ready;
  const originalFrontend = f.edge.frontend;
  f.publicBackend = { name: 'codexia', version: '1.0.0', profile: 'full', apiEpoch: 2, standaloneOAuth: true };
  f.runningBackend = {
    state: 'running',
    writer: { image: f.candidateBackend.image, identity: f.candidateBackend.identity, authMode: 'better-auth' },
  };
  for (const changed of [
    { version: '0.9.0', deploymentConfigMode: 'fixture' },
    { version: '0.9.0', deploymentConfigIdentity: h('9') },
  ]) {
    f.edge.frontend = { ...originalFrontend, ...changed };
    assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  }
  // A retained older screen of this product is admitted so that publication replaces it; it stays a pending difference.
  Object.assign(f.edge, { frontend: { ...originalFrontend, version: '0.9.0' }, frontendArtifactDigest: h('7') });
  const older = planFromObservations(f).plan;
  assert.equal(older.candidateRoute, 'R3');
  assert.ok(older.observation.changeAxes.includes('frontend'));
  // A newer screen, or one whose running artifact cannot be observed, is never replaced.
  f.edge.frontend = { ...originalFrontend, version: '9.0.0' };
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  f.edge.frontend = originalFrontend;
  delete f.edge.frontendArtifactDigest;
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  // Once published, the older screen is not a completed recovery.
  Object.assign(f.edge, { frontendArtifactDigest: h('7'), backend: f.publicBackend });
  f.host.backend = f.runningBackend;
  f.host.topology.systemUnits = { gateState: 'open' };
  f.priorBackend = f.candidateBackend;
  assert.equal(planFromObservations(f).plan.observation.recoveryOperationId, undefined);
  f.intent = 'install';
  Object.assign(f.edge, { backend: null, frontendArtifactDigest: f.candidateFrontend.artifactDigest });
  f.host.backend = { state: 'absent' };
  f.host.topology.systemUnits = { gateState: 'closed' };
  assert.ok(planFromObservations(f).plan.blockers.includes('unverified-fresh-installation'));
});
test('the running Worker artifact, not the version label, decides whether the Frontend is converged', () => {
  const f = fixture();
  f.edge.frontendArtifactDigest = h('7');
  const rebuilt = planFromObservations(f).plan;
  assert.equal(rebuilt.route, 'R8');
  assert.equal(rebuilt.noOp, false);
  assert.deepEqual(rebuilt.observation.changeAxes, ['frontend']);
  delete f.edge.frontendArtifactDigest;
  const unobserved = planFromObservations(f).plan;
  assert.equal(unobserved.observation.state.F, 'unknown');
  assert.equal(unobserved.route, 'R0');
});
test('a protected running writer does not need its prior publication certificate', () => {
  const f = fixture();
  const installed = f.priorBackend;
  f.candidateBackend = {
    ...installed,
    image: image('9'),
    identity: { ...installed.identity, sourceSha: '9'.repeat(40), version: '1.0.1' },
  };
  f.priorBackend = null;
  const plan = planFromObservations(f).plan;
  assert.equal(plan.candidateRoute, 'R8');
  assert.ok(!plan.blockers.includes('unverified-installed-backend-identity'));
  assert.deepEqual(plan.observation.changeAxes, ['backend']);
});
test('observed pair: exact no-op, backend-only and frontend-only updates', () => {
  const f = fixture();
  const exact = planFromObservations(f);
  assert.equal(exact.plan.route, 'R8');
  assert.equal(exact.plan.noOp, true);
  assert.equal(exact.plan.authorization, 'pending');
  assert.ok(!JSON.stringify(exact).includes('fixture-public-config'));
  f.candidateBackend = { ...f.candidateBackend, image: image('9'), identity: { ...f.candidateBackend.identity, version: '1.0.1' } };
  assert.deepEqual(planFromObservations(f).plan.observation.changeAxes, ['backend']);
  f.host.backupDestination = false;
  assert.deepEqual(planFromObservations(f).plan.requiredApprovals, ['backup-omission']);
  assert.ok(!planFromObservations(f).plan.blockers.includes('missing-backup-destination'));
  assert.ok(planFromObservations(f).plan.blockers.includes('stale-backend-candidate'));
  const ui = fixture();
  ui.host.backupDestination = false;
  ui.candidateFrontend.identity = { ...ui.candidateFrontend.identity, version: '1.0.1' };
  assert.equal(planFromObservations(ui).plan.route, 'R8');
  assert.deepEqual(planFromObservations(ui).plan.observation.changeAxes, ['frontend']);
  // A zero-step live plan does not schedule a schema operation or create extra database state.
  const zeroDiff = fixture();
  const unchanged = planFromObservations(zeroDiff).plan;
  assert.equal(unchanged.noOp, true);
  assert.ok(!unchanged.observation.changeAxes.includes('database-schema'));
});
test('an unapplied Auth snapshot selects a separately approved R8 without a new image', () => {
  const f = fixture();
  f.host.backend.writer.settingsSha256 = `sha256:${h('2')}`;
  f.host.database.settingsSha256 = h('3');

  const staged = planFromObservations(f);
  assert.equal(staged.plan.candidateRoute, 'R8');
  assert.equal(staged.plan.noOp, false);
  assert.deepEqual(staged.plan.observation.changeAxes, ['auth-settings']);
  assert.deepEqual(staged.plan.requiredApprovals, ['auth-settings']);

  f.host.database.settingsSha256 = h('4');
  assert.notEqual(planFromObservations(f).planSha256, staged.planSha256);
  f.host.backend.writer.settingsSha256 = `sha256:${h('4')}`;
  assert.equal(planFromObservations(f).plan.noOp, true);
});
test('an unconverged Tunnel ingress is never a converged edge outside the approved R4 repair', () => {
  const f = fixture();
  assert.equal(planFromObservations(f).plan.noOp, true);
  f.edge.ingressConverged = false;
  const { plan } = planFromObservations(f);
  assert.equal(plan.noOp, false);
  assert.equal(plan.route, 'R0');
  assert.ok(plan.blockers.includes('unconverged-tunnel-ingress'));
});
test('verified missing logical database selects approved fresh bootstrap, not an epoch transition', () => {
  const f = fixture();
  f.candidateBackend = { ...f.candidateBackend, identity: { ...f.candidateBackend.identity, apiEpoch: 3, version: '2.0.0' } };
  f.candidateFrontend.identity = { ...f.candidateFrontend.identity, apiEpoch: 3, version: '2.0.0' };
  f.host.database = { state: 'missing', authState: 'absent', clusterId: '123' };
  f.host.backend = { state: 'fault', databaseAbsent: true };
  f.edge.backend = null;
  f.priorBackend = null;
  f.intent = 'install';
  const { plan } = planFromObservations(f);
  assert.equal(plan.candidateRoute, 'R4');
  assert.deepEqual(plan.blockers, ['approval-required']);
  assert.deepEqual(plan.requiredApprovals, ['bootstrap', 'database-initialization']);
  assert.equal(plan.observation.state.F, 'incompatible');
  f.intent = 'update';
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  f.intent = 'restore';
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R2');
  f.intent = 'install';
  f.host.database = { state: 'unknown', authState: 'unknown' };
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
});

test('verified empty and partial infrastructure, owner setup, first activation and missing UI', () => {
  const f = fixture();
  absentFrontend(f);
  absentBackend(f);
  f.host.H = 'absent';
  f.host.database = { state: 'absent', authState: 'absent' };
  f.intent = 'install';
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R4');
  assert.deepEqual(planFromObservations(f).plan.blockers, ['approval-required']);
  f.host.H = 'partial';
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R4');
  assert.deepEqual(planFromObservations(f).plan.blockers, ['approval-required']);
  f.host.H = 'ready';
  f.host.database = { ...fixture().host.database, authState: 'pending' };
  f.host.backend = { state: 'setup' };
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R5');
  assert.deepEqual(planFromObservations(f).plan.blockers, ['approval-required']);
  f.host.backend = { state: 'absent' };
  f.host.database.authState = 'ready';
  assert.equal(planFromObservations(f).plan.route, 'R0');
  assert.ok(planFromObservations(f).plan.blockers.includes('unverified-fresh-installation'));
  f.edge = { ...fixture().edge, backend: null };
  const unverified = planFromObservations(f).plan;
  assert.ok(unverified.blockers.includes('unverified-fresh-installation'));
  f.host.database.databaseOid = '456';
  f.host.database.bootstrapIntent = { clusterId: '123', databaseOid: '999', image: f.candidateBackend.image };
  assert.ok(planFromObservations(f).plan.blockers.includes('unverified-fresh-installation'));
  f.host.database.bootstrapIntent.databaseOid = '456';
  const activation = planFromObservations(f).plan;
  assert.equal(activation.candidateRoute, 'R6');
  assert.equal(activation.route, 'R0');
  assert.deepEqual(activation.blockers, ['approval-required']);
  assert.equal(activation.observation.binding.backupSha256, null);
  const ui = fixture();
  absentFrontend(ui);
  ui.priorBackend = null;
  assert.equal(planFromObservations(ui).plan.candidateRoute, 'R0');
  assert.ok(planFromObservations(ui).plan.blockers.includes('state-or-intent-not-admitted'));
  assert.equal(planFromObservations(ui).plan.requiresPreservation, false);
});
test('an interrupted first initialization resumes only through the recorded intent of this database and image', () => {
  const f = fixture();
  absentFrontend(f);
  absentBackend(f);
  f.host.H = 'ready';
  f.host.database = { state: 'unconverged', authState: 'absent', clusterId: '123', databaseOid: '456' };
  f.intent = 'install';
  const unexplained = planFromObservations(f).plan;
  assert.equal(unexplained.observation.state.D, 'incompatible');
  assert.equal(unexplained.candidateRoute, 'R0');
  f.host.database.bootstrapIntent = { clusterId: '123', databaseOid: '999', image: f.candidateBackend.image };
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  f.host.database.bootstrapIntent = { clusterId: '123', databaseOid: '456', image: image('9') };
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  f.host.database.bootstrapIntent = { clusterId: '123', databaseOid: '456', image: f.candidateBackend.image };
  const resumed = planFromObservations(f).plan;
  assert.equal(resumed.observation.state.D, 'pristine');
  assert.equal(resumed.candidateRoute, 'R4');
  assert.ok(resumed.requiredApprovals.includes('database-initialization'));
});
test('a database schema change is an approved axis of an ordinary update, never an unknown database', () => {
  const f = fixture();
  f.candidateBackend = {
    image: image('9'),
    verifiedMainSha: 'b'.repeat(40),
    identity: { ...f.candidateBackend.identity, version: '1.1.0', sourceSha: 'b'.repeat(40), migrationFingerprint: `sha256:${h('9')}` },
  };
  f.host.database.schemaPlan.steps = 2;
  const plan = planFromObservations(f).plan;
  assert.equal(plan.observation.state.D, 'compatible');
  assert.equal(plan.observation.state.B, 'compatible');
  assert.equal(plan.candidateRoute, 'R8');
  assert.ok(plan.observation.changeAxes.includes('database-schema'));
  assert.ok(plan.requiredApprovals.includes('database-schema-change'));
  assert.ok(!plan.blockers.includes('incompatible-ordinary-update'));
  assert.equal(plan.requiresPreservation, false, 'the update transaction makes and verifies the pre-change backup itself');
  assert.ok(!plan.blockers.includes('missing-preservation-evidence'));
  assert.deepEqual(plan.blockers, ['approval-required']);
  // A different candidate source with a zero live plan needs no DDL approval.
  const withoutSteps = structuredClone(f);
  withoutSteps.host.database.schemaPlan = {
    digest: `sha256:${h('7')}`,
    from: `sha256:${h('1')}`,
    target: f.candidateBackend.identity.migrationFingerprint,
    steps: 0,
    stepsDigest: `sha256:${h('8')}`,
    destructive: false,
  };
  const zero = planFromObservations(withoutSteps).plan;
  assert.ok(!zero.observation.changeAxes.includes('database-schema'));
  assert.ok(!zero.requiredApprovals.includes('database-schema-change'));
  withoutSteps.host.database.schemaPlan.steps = 2;
  assert.ok(planFromObservations(withoutSteps).plan.requiredApprovals.includes('database-schema-change'));
  withoutSteps.host.backupDestination = false;
  withoutSteps.host.database.schemaPlan.destructive = true;
  const destructive = planFromObservations(withoutSteps).plan;
  assert.ok(destructive.requiredApprovals.includes('backup-omission'));
  assert.ok(destructive.requiredApprovals.includes('database-schema-change'));
  assert.deepEqual(destructive.blockers, ['approval-required']);
  withoutSteps.host.database.schemaPlan = null;
  const unavailable = planFromObservations(withoutSteps).plan;
  assert.ok(unavailable.blockers.includes('database-schema-plan-unverified'));
  assert.equal(unavailable.route, 'R0');
  // Without a direct observation plan, compatibility is unknown.
  f.host.database.schemaPlan = null;
  const unknown = planFromObservations(f).plan;
  assert.equal(unknown.observation.state.D, 'unknown');
  assert.equal(unknown.candidateRoute, 'R0');
  // An ordinary update with no schema change needs no schema approval.
  const same = planFromObservations(fixture()).plan;
  assert.ok(!same.requiredApprovals.includes('database-schema-change'));
});
test('an interrupted schema change is held and resumes only on the ordinary update path, also by a corrected release', () => {
  const f = fixture();
  const target = `sha256:${h('9')}`;
  f.candidateBackend = {
    image: image('9'),
    verifiedMainSha: 'b'.repeat(40),
    identity: { ...f.candidateBackend.identity, version: '1.1.0', sourceSha: 'b'.repeat(40), migrationFingerprint: target },
  };
  const prior = f.priorBackend;
  f.host.backend = { state: 'held', priorImage: prior.image, identity: prior.identity };
  f.host.transaction = {
    format: 'codexia-deploy-transaction/v2',
    phase: 'pending',
    sha256: h('5'),
    schemaChange: {
      from: schemaFingerprint,
      target,
      image: f.candidateBackend.image,
      priorImage: prior.image,
      backupRunId: '00000000-0000-4000-8000-000000000001',
    },
  };
  f.host.database.schemaPlan = {
    digest: `sha256:${h('7')}`,
    from: `sha256:${h('1')}`,
    target,
    steps: 3,
    stepsDigest: `sha256:${h('8')}`,
    destructive: false,
  };
  const plan = planFromObservations(f).plan;
  assert.deepEqual([plan.observation.state.T, plan.observation.state.B, plan.observation.state.D], ['held', 'held', 'compatible']);
  assert.equal(plan.candidateRoute, 'R8');
  assert.ok(plan.requiredApprovals.includes('database-schema-change'), 'the residual change is approved again');
  assert.deepEqual(plan.blockers, ['approval-required']);
  // Another residual plan is another database observation, hence another reviewed plan and approval.
  const residual = structuredClone(f);
  residual.host.database.schemaPlan.digest = `sha256:${h('6')}`;
  assert.notEqual(planFromObservations(residual).planSha256, planFromObservations(f).planSha256);
  // A corrected candidate is admitted beside the interrupted release; its new direct plan and approval are its own.
  const corrected = structuredClone(f);
  corrected.host.transaction.schemaChange.target = `sha256:${h('8')}`;
  corrected.host.transaction.schemaChange.image = image('8');
  corrected.host.database.schemaPlan = { ...corrected.host.database.schemaPlan, target: `sha256:${h('8')}`, steps: 2 };
  assert.deepEqual(planFromObservations(corrected).plan.blockers, ['approval-required']);
  assert.equal(planFromObservations(corrected).plan.candidateRoute, 'R8');
  // A held writer without a protected matching prior identity never resumes.
  const alreadyApplied = structuredClone(f);
  alreadyApplied.host.database.schemaPlan.steps = 0;
  const finish = planFromObservations(alreadyApplied).plan;
  assert.equal(finish.candidateRoute, 'R8', 'a fully applied schema still needs the held transaction finalized');
  assert.ok(finish.requiredApprovals.includes('database-schema-change'));
  const uncertified = structuredClone(f);
  delete uncertified.host.backend.identity;
  assert.equal(planFromObservations(uncertified).plan.route, 'R0');
  const mismatched = structuredClone(f);
  mismatched.host.transaction.schemaChange.from = `sha256:${h('4')}`;
  assert.equal(planFromObservations(mismatched).plan.candidateRoute, 'R8');
  mismatched.host.backend.priorImage = image('4');
  assert.ok(planFromObservations(mismatched).plan.blockers.includes('unverified-installed-backend-identity'));
  // The same journal without the held backend, or a held backend for other intents, is protected recovery, not an update.
  const running = structuredClone(f);
  running.host.backend = { state: 'running', writer: { image: prior.image, identity: prior.identity, authMode: 'better-auth' } };
  assert.equal(planFromObservations(running).plan.observation.state.T, 'recover');
  assert.equal(planFromObservations(running).plan.candidateRoute, 'R1');
  assert.equal(planFromObservations({ ...f, intent: 'install' }).plan.candidateRoute, 'R0');
});
test('an API epoch step is an R8 update and a missing backup needs a separate approval', () => {
  const f = fixture();
  const prior = {
    ...f.priorBackend,
    image: image('9'),
    identity: { ...f.priorBackend.identity, version: '0.9.0', sourceSha: '9'.repeat(40), apiEpoch: 15 },
  };
  f.priorBackend = prior;
  f.candidateBackend.identity.apiEpoch = 17;
  f.candidateFrontend.identity.apiEpoch = 17;
  f.host.backend.writer = { image: prior.image, identity: prior.identity, authMode: 'better-auth' };
  f.edge.backend = { ...f.edge.backend, apiEpoch: 15, version: '0.9.0' };
  f.edge.frontend = { ...f.edge.frontend, apiEpoch: 15, version: '0.9.0', sourceSha: '9'.repeat(40) };
  const { plan } = planFromObservations(f);
  assert.equal(plan.candidateRoute, 'R8');
  assert.deepEqual(plan.observation.changeAxes, ['backend', 'frontend', 'api-epoch']);
  assert.deepEqual(plan.requiredApprovals, ['api-epoch-upgrade']);
  assert.deepEqual(plan.blockers, ['approval-required']);
  const noDestination = structuredClone(f);
  noDestination.host.backupDestination = false;
  const omitted = planFromObservations(noDestination).plan;
  assert.equal(omitted.candidateRoute, 'R8');
  assert.deepEqual(omitted.requiredApprovals, ['backup-omission', 'api-epoch-upgrade']);
  assert.deepEqual(omitted.blockers, ['approval-required']);
  // An intermediate screen is not either of the two certified epochs.
  const mismatched = structuredClone(f);
  mismatched.edge.frontend.apiEpoch = 16;
  assert.ok(planFromObservations(mismatched).plan.blockers.includes('unsupported-api-epoch-change'));

  // Held after the candidate was proven: both the old and the already switched screen resume forward.
  const held = structuredClone(f);
  held.host.backend = { state: 'held', priorImage: prior.image, identity: prior.identity };
  held.host.topology.systemUnits = { ...held.host.topology.systemUnits, gateState: 'closed' };
  held.edge.backend = null;
  // A staged Auth change is deployed on its own first: a held step cannot compare it against a stopped writer.
  const settings = structuredClone(f);
  settings.host.backend.writer.settingsSha256 = `sha256:${h('2')}`;
  settings.host.database.settingsSha256 = h('3');
  assert.ok(planFromObservations(settings).plan.blockers.includes('api-epoch-with-auth-settings'));

  held.host.transaction = {
    format: 'codexia-deploy-transaction/v2',
    phase: 'pending',
    sha256: h('9'),
    apiEpochUpgrade: {
      from: 15,
      to: 17,
      image: f.candidateBackend.image,
      frontendPending: true,
      priorImage: prior.image,
      backupRunId: '00000000-0000-4000-8000-000000000001',
    },
  };
  // Recovery is offered only for this candidate's epoch step, and not once it is held.
  const interrupted = { transaction: held.host.transaction, backend: { state: 'running' } };
  assert.equal(interruptedEpochStep(interrupted, 17), true);
  assert.equal(interruptedEpochStep(interrupted, 18), false);
  assert.equal(interruptedEpochStep(held.host, 17), false);
  const committed = { transaction: { ...held.host.transaction, phase: 'committed' }, backend: { state: 'running' } };
  assert.equal(interruptedEpochStep(committed, 17), true);
  assert.equal(interruptedEpochStep(committed, 18), false);
  assert.equal(interruptedEpochStep({ transaction: { phase: 'pending' }, backend: { state: 'running' } }, 17), false);
  for (const served of [15, 17]) {
    held.edge.frontend.apiEpoch = served;
    const resumed = planFromObservations(held).plan;
    assert.deepEqual(
      [resumed.observation.state.T, resumed.observation.state.B, resumed.observation.state.D],
      ['held', 'held', 'compatible'],
    );
    assert.equal(resumed.candidateRoute, 'R8', String(served));
    assert.deepEqual(resumed.requiredApprovals, ['api-epoch-upgrade']);
    assert.ok(!resumed.observation.changeAxes.includes('database-schema'));
  }
});
test('noncompatible epoch, persistence and auth changes are observed but never admitted', () => {
  const f = fixture();
  const prior = { ...f.priorBackend, image: image('9'), identity: { ...f.priorBackend.identity, version: '0.9.0', apiEpoch: 3 } };
  f.priorBackend = prior;
  f.host.backend.writer = { image: prior.image, identity: prior.identity, authMode: 'better-auth' };
  f.edge.backend = { ...f.edge.backend, apiEpoch: 3, version: '0.9.0' };
  f.edge.frontend = { ...f.edge.frontend, apiEpoch: 3, version: '0.9.0' };
  f.candidateBackend.identity = { ...f.candidateBackend.identity, apiEpoch: 2 };
  f.candidateFrontend.identity = { ...f.candidateFrontend.identity, apiEpoch: 2 };
  // Advancing from before the data-migration baseline is also forbidden.
  const beforeBaseline = structuredClone(f);
  beforeBaseline.candidateBackend.identity.apiEpoch = 17;
  beforeBaseline.candidateFrontend.identity.apiEpoch = 17;
  assert.ok(planFromObservations(beforeBaseline).plan.blockers.includes('unsupported-api-epoch-change'));
  const blocked = planFromObservations(f).plan;
  assert.equal(blocked.candidateRoute, 'R0');
  assert.equal(blocked.route, 'R0');
  assert.ok(blocked.blockers.includes('unsupported-api-epoch-change'));
  assert.deepEqual(blocked.observation.changeAxes, ['backend', 'frontend', 'api-epoch']);
  f.preservationReceipt = { verified: true };
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R0');
  const legacy = fixture();
  legacy.host.backend.writer = { image: prior.image, identity: { ...prior.identity, persistenceFormat: 1 }, authMode: 'legacy' };
  legacy.priorBackend = { ...prior, identity: legacy.host.backend.writer.identity };
  legacy.host.database = { ...legacy.host.database, authState: 'legacy', authSchemaSha256: null };
  legacy.edge.backend = { ...f.edge.backend, standaloneOAuth: false };
  legacy.edge.frontend = f.edge.frontend;
  const migration = planFromObservations(legacy).plan;
  assert.equal(migration.candidateRoute, 'R0');
  assert.ok(migration.observation.changeAxes.includes('persistence-format'));
  assert.ok(!migration.observation.changeAxes.includes('database-schema'));
  assert.equal(migration.observation.state.D, 'incompatible');
  assert.ok(migration.observation.changeAxes.includes('auth-mode'));
  const changed = fixture();
  changed.host.database.authSchemaSha256 = `sha256:${h('6')}`;
  assert.equal(planFromObservations(changed).plan.candidateRoute, 'R0');
  assert.ok(planFromObservations(changed).plan.observation.changeAxes.includes('auth-schema'));
  // Pending auth SQL explains the observed Auth difference; the direct plan binds the changes.
  const migrating = structuredClone(changed);
  migrating.host.database.schemaPlan = {
    ...changed.host.database.schemaPlan,
    auth: true,
    steps: 1,
    destructive: false,
  };
  assert.ok(!planFromObservations(migrating).plan.observation.changeAxes.includes('auth-schema'));
  // The observer also reports the catalog while the owner needs recovery: an uncertified one is not recoverable (R3).
  changed.host.database.authState = 'recovery';
  const recovering = planFromObservations(changed).plan;
  assert.equal(recovering.observation.state.A, 'incompatible');
  assert.equal(recovering.candidateRoute, 'R0');
  changed.host.database.authSchemaSha256 = schema;
  assert.equal(planFromObservations(changed).plan.candidateRoute, 'R3');
});
test('unknown edge, contradictory identity, unverified publication and recovery never authorize changes', () => {
  for (const change of [
    f => {
      f.edge = null;
    },
    f => {
      f.edge.frontendState = 'unknown';
    },
    f => {
      f.edge.backend.version = '0.1.0';
    },
    f => {
      f.edge.ingressDigest = null;
    },
    f => {
      f.priorBackend = null;
      f.candidateBackend = { ...f.candidateBackend, image: image('9'), identity: { ...f.candidateBackend.identity, version: '1.0.1' } };
    },
    f => {
      f.host.transaction = { phase: 'pending' };
    },
    // A different image of the installed source is not a release the ordinary admission accepts, even with a newer version.
    f => {
      f.candidateBackend = { ...f.candidateBackend, image: image('9'), identity: { ...f.candidateBackend.identity, version: '1.0.1' } };
    },
  ]) {
    const f = fixture();
    change(f);
    assert.equal(planFromObservations(f).plan.route, 'R0');
  }
  // A transaction record outside the producer's phases is untrusted input: unknown (R0), never a resumable R1.
  const surprise = fixture();
  surprise.host.transaction = { phase: 'surprise' };
  assert.equal(planFromObservations(surprise).plan.candidateRoute, 'R0');
  const stale = fixture();
  stale.host.observedAt = '2026-11-23T23:00:00.000Z';
  assert.throws(() => planFromObservations(stale), /Stale/);
});

test('candidate pair must be Full, epoch compatible and carry an approved schema and archive identity', () => {
  for (const change of [
    f => {
      f.candidateFrontend.identity = { ...f.candidateFrontend.identity, apiEpoch: 3 };
    },
    f => {
      f.candidateBackend.identity = { ...f.candidateBackend.identity, profile: 'core' };
    },
    f => {
      f.authSchemas = [];
    },
    f => {
      f.candidateFrontend.artifactDigest = 'unverified';
    },
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => planFromObservations(f));
  }
});

test('dispatch accepts only artifact references and explicit intent, not fabricated observations or approvals', () => {
  const request = {
    backendPublisherRunId: 123,
    frontend: { runId: 2, verifyRunId: 3, artifactId: 4, artifactDigest: h('a') },
    intent: 'maintenance',
    window,
  };
  assert.deepEqual(parsePreflightRequest(JSON.stringify(request)), request);
  for (const extra of [
    { priorBackendPublisherRunId: 122 },
    { host: {} },
    { edge: {} },
    { preservationReceipt: {} },
    { approval: {} },
    { transition: {} },
    { frontend: { ...request.frontend, artifactDigest: 'unverified' } },
    { intent: 'guess' },
    { window: { ...window, notAfter: window.notBefore } },
  ])
    assert.throws(() => parsePreflightRequest(JSON.stringify({ ...request, ...extra })));
});

test('each present observation must have its own fresh canonical timestamp', () => {
  for (const side of ['host', 'edge']) {
    for (const observedAt of [undefined, '2026-11-24T00:00:01.000Z', '2026-11-23T23:54:59.000Z', '2026-11-24T00:00:00Z']) {
      const f = fixture();
      f[side].observedAt = observedAt;
      assert.throws(() => planFromObservations(f), /timestamp|Stale or future/u, `${side}: ${observedAt}`);
    }
  }
  const f = fixture();
  f.host.observedAt = '2026-11-23T23:59:00.000Z';
  assert.equal(planFromObservations(f).plan.observation.observedAt, f.host.observedAt);
});

test('frontend evidence binds immutable deployment and archive identity', () => {
  const baseline = fixture();
  const before = planFromObservations(baseline);
  const changed = fixture();
  changed.edge.deployment = { versionId: 'version-older' };
  changed.edge.frontend = { ...changed.edge.frontend, version: '0.9.0' };
  const after = planFromObservations(changed);
  assert.ok(after.plan.observation.changeAxes.includes('frontend'));
  assert.notEqual(after.plan.observation.binding.frontendSha256, before.plan.observation.binding.frontendSha256);
});

test('protected lifecycle refuses stale, missing or fixture-only frontend configuration proof', () => {
  const expected = h('d');
  const request = { ...context, configIdentity: expected };
  const good = fixture();
  good.candidateFrontend.identity = {
    ...good.candidateFrontend.identity,
    deploymentConfigIdentity: expected,
    deploymentConfigMode: 'candidate',
  };
  const admissible = observeWithContext({ ...good, context: request });
  assert.equal(admissible.evidence.candidate.frontend.deploymentConfigIdentity, expected);
  assert.equal(admissible.evidence.candidate.frontend.deploymentConfigMode, 'candidate');
  for (const altered of [
    { deploymentConfigIdentity: h('e') },
    { deploymentConfigMode: 'fixture' },
    { deploymentConfigIdentity: undefined },
    { deploymentConfigMode: undefined },
  ]) {
    const bad = fixture();
    bad.candidateFrontend.identity = { ...good.candidateFrontend.identity, ...altered };
    assert.throws(
      () => observeWithContext({ ...bad, context: request }),
      /not certified for the protected repository configuration|Frontend deployment configuration identity is invalid/u,
    );
  }
  const nextConfig = { ...context, configIdentity: h('e') };
  assert.throws(() => observeWithContext({ ...good, context: nextConfig }), /not certified for the protected repository configuration/u);
});

test('manual configuration-only recertification accepts exact current main but never a foreign or stale candidate', () => {
  const main = 'a'.repeat(40);
  const config = 'c'.repeat(64);
  // For this existing main revision the ordinary component impact gate
  // correctly reports no Frontend change, independent of configuration input.
  const git = (...args) => {
    if (args[0] === 'rev-list') return `${main}\n`;
    if (args[0] === 'diff-tree') return 'docs/requirements/REQUIREMENT-REGISTER.sdoc\0';
    throw new Error('Unexpected source selection operation');
  };
  const identity = { sourceSha: main, deploymentConfigIdentity: config, deploymentConfigMode: 'candidate' };
  assert.equal(frontendCandidateSourceEligible(identity, main, config, selectReleaseSource, git), true);
  assert.equal(frontendCandidateSourceEligible(identity, main, 'd'.repeat(64), selectReleaseSource, git), false);
  assert.throws(
    () => frontendCandidateSourceEligible({ ...identity, sourceSha: 'b'.repeat(40) }, main, config, selectReleaseSource, git),
    /first-parent history/u,
  );
  assert.equal(
    frontendCandidateSourceEligible({ ...identity, deploymentConfigMode: 'fixture' }, main, config, selectReleaseSource, git),
    false,
  );
  assert.equal(
    frontendCandidateSourceEligible({ ...identity, deploymentConfigIdentity: undefined }, main, config, selectReleaseSource, git),
    false,
  );
});

test('a public Backend is expected only for a running writer or a residual API slot over a verified absent database', () => {
  const writer = { state: 'running', writer: { image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}` } };
  assert.equal(backendExpectedByHost({ backend: writer }), true);
  assert.equal(
    backendExpectedByHost({ backend: { state: 'fault', databaseAbsent: true }, topology: { containers: { 'codexia-api': true } } }),
    true,
  );
  for (const host of [
    null,
    {},
    { backend: { state: 'absent' } },
    { backend: { state: 'setup' } },
    { backend: { state: 'held' } },
    { backend: { state: 'fault', databaseAbsent: true }, topology: { containers: { 'codexia-api': false } } },
    { backend: { state: 'fault', databaseAbsent: true }, topology: {} },
    { backend: { state: 'fault' }, topology: { containers: { 'codexia-api': true } } },
  ]) {
    assert.equal(backendExpectedByHost(host), false, JSON.stringify(host));
  }
});

test('prepared owner Frontend recovery requires the exact fresh installation and protected ingress', () => {
  const f = fixture();
  f.intent = 'install';
  absentBackend(f);
  absentFrontend(f);
  const database = f.host.database;
  Object.assign(database, {
    databaseOid: '456',
    setupImage: f.candidateBackend.image,
    bootstrapIntent: { clusterId: '123', databaseOid: '456', image: f.candidateBackend.image },
  });
  f.host.topology.systemUnits = { gateState: 'closed' };
  Object.assign(f.edge, { routesReady: true });
  const admitted = () => {
    const { plan } = planFromObservations(f);
    assert.equal(plan.candidateRoute, 'R5');
    assert.deepEqual(plan.blockers, ['approval-required']);
    assert.deepEqual(plan.requiredApprovals, ['owner-enrollment']);
  };
  admitted();
  Object.assign(f.edge, fixture().edge, {
    backend: null,
    routesReady: true,
    frontend: { ...f.candidateFrontend.identity, version: '0.9.0', apiEpoch: 1 },
  });
  admitted();
  // No recovery through a missing route, unverified owner, or active publication.
  f.edge.routesReady = false;
  assert.ok(planFromObservations(f).plan.blockers.includes('unverified-bootstrap-publication'));
  f.edge.routesReady = true;
  f.host.topology.systemUnits.gateState = 'open';
  assert.ok(planFromObservations(f).plan.blockers.includes('unverified-bootstrap-publication'));
  f.host.topology.systemUnits.gateState = 'closed';
  database.bootstrapIntent.image = image('e');
  assert.ok(planFromObservations(f).plan.blockers.includes('unverified-fresh-installation'));
  database.bootstrapIntent.image = f.candidateBackend.image;
  f.edge.frontend = f.candidateFrontend.identity;
  assert.equal(planFromObservations(f).plan.candidateRoute, 'R6');
});

test('removed operator-configured OIDC settings block every route before any change', () => {
  const f = fixture();
  f.host.topology = { ...f.host.topology, legacyOperatorOidc: true };
  const { plan } = planFromObservations(f);
  assert.equal(plan.route, 'R0');
  assert.ok(plan.blockers.includes('legacy-operator-oidc'));
});
