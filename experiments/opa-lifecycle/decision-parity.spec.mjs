import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { STATES, selectRoute, createDeploymentPlan } from '../../scripts/deployment/preflight/plan.mjs';
import { admitBootstrap } from '../../scripts/deployment/bootstrap/admission.mjs';
import { compareComponentVersions } from '../../scripts/release/components/version.mjs';

const policyFile = 'scripts/deployment/policy/decisions.rego';
const policySha256 = createHash('sha256').update(readFileSync(policyFile)).digest('hex');
const samples = [];
function opaDecision(input) {
  const start = performance.now();
  const result = spawnSync(process.env.OPA_BIN || 'opa', [
    'eval', '--strict-builtin-errors', '--format=json',
    '--data', policyFile, '--stdin-input', 'data.codexia.deployment.policy.decision',
  ], {
    input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000,
  });
  assert.equal(result.status, 0, 'OPA failed (no raw input or provider stderr logged)');
  const value = JSON.parse(result.stdout).result?.[0]?.expressions?.[0]?.value;
  assert.ok(value && typeof value === 'object', 'Rego decision undefined');
  samples.push(performance.now() - start);
  return value;
}

const ready = Object.freeze({
  M: 'ready', H: 'ready', D: 'compatible', A: 'ready',
  B: 'compatible', F: 'compatible', T: 'none',
});
function routeInput(state, intent = 'update', frontendAdmission = 'allowed', flags = {}) {
  return {
    state: { ...ready, ...state }, intent, frontendAdmission,
    bootstrapResume: flags.bootstrapResume ?? false,
    restored: flags.restored ?? false,
  };
}
const routes = [
  routeInput({ M: 'unknown' }),
  routeInput({ T: 'resume' }),
  routeInput({ D: 'lost' }, 'restore', 'unknown'),
  routeInput({ H: 'drift' }, 'maintenance'),
  routeInput({ H: 'partial', D: 'absent', A: 'absent', B: 'absent', F: 'absent' }, 'install', 'not-applicable'),
  routeInput({ A: 'pending', B: 'setup' }, 'install', 'not-applicable'),
  routeInput({ B: 'absent' }, 'install'),
  routeInput({}, 'update'),
  routeInput({ H: 'ready', D: 'compatible', A: 'absent', B: 'absent' }, 'install', 'unknown', { bootstrapResume: true }),
  routeInput({ D: 'compatible', A: 'ready', B: 'absent', F: 'compatible' }, 'restore', 'allowed', { restored: true }),
];
let seed = 0x74cf4521;
function random() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed >>> 0;
}
for (let i = 0; i < 1024; i++) {
  const state = Object.fromEntries(Object.entries(STATES).map(([axis, choices]) =>
    [axis, choices[random() % choices.length]]));
  const intent = ['install','adopt','update','maintenance','restore'][random() % 5];
  const frontendAdmission = ['allowed','denied','not-applicable','unknown'][random() % 4];
  routes.push({
    state, intent, frontendAdmission,
    bootstrapResume: (random() & 1) === 1,
    restored: (random() & 1) === 1,
  });
}

let routeBenchmark = null;
test('OPA R0-R8 route decisions agree with the existing canonical Node decision on 1034 observations', () => {
  // Same cases on the same runner. OPA is batched, including a single native
  // process startup; Node has no startup. Neither cost models live host probes.
  const nativeStarted = performance.now();
  const expected = routes.map(request => selectRoute(
    request.state, request.intent, request.frontendAdmission,
    request.bootstrapResume, request.restored,
  ));
  const nativeTotalMs = performance.now() - nativeStarted;
  const opaStarted = performance.now();
  const verdict = opaDecision({ kind: 'route-batch', examples: routes });
  const opaBatchMs = performance.now() - opaStarted;
  assert.equal(verdict.valid, true);
  assert.equal(verdict.routes.length, routes.length);
  const encountered = new Set();
  for (const [i, request] of routes.entries()) {
    const reference = expected[i];
    assert.equal(verdict.routes[i], reference, 'policy disagrees at route index ' + i + ': ' + JSON.stringify(request));
    encountered.add(reference);
  }
  assert.deepEqual([...encountered].sort(), ['R0','R1','R2','R3','R4','R5','R6','R8']);
  routeBenchmark = {
    observations: routes.length,
    nativeNodeTotalMs: Number(nativeTotalMs.toFixed(3)),
    opaBatchTotalMs: Number(opaBatchMs.toFixed(3)),
    note: 'OPA is one process per 1,034-input batch; Node in-process. Neither includes runtime observation.',
  };
});

test('OPA invalid route input fails closed rather than treating it as an authorized R0', () => {
  const result = spawnSync(process.env.OPA_BIN || 'opa', [
    'eval', '--strict-builtin-errors', '--format=json', '--data', policyFile,
    '--stdin-input', 'data.codexia.deployment.policy.decision',
  ], { input: JSON.stringify({ kind: 'route', state: { M: 'ready' }, intent: 'update' }),
    encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).result?.[0]?.expressions?.[0]?.value, undefined);
});

const hash = 'a'.repeat(64);
const moment = new Date('2026-11-24T06:00:00.000Z');
const observedAt = '2026-11-24T05:59:00.000Z';
function approvedPlan(state = {}, overrides = {}) {
  const request = {
    observation: {
      state: { M:'ready', H:'partial', D:'absent', A:'absent', B:'absent', F:'absent', T:'none', ...state },
      observedAt,
      binding: { environment:'codexia-production', hostPinSha256:hash, hostId:hash,
        databaseSha256:hash, authSha256:hash, backendSha256:hash,
        frontendSha256:hash, ingressSha256:hash, transactionSha256:hash,
        infrastructureSha256:hash, backupSha256:null },
      frontendAdmission:'not-applicable', changeAxes:[],
    },
    target:{backendCertificateSha256:hash, frontendArtifactSha256:hash, identitySha256:hash},
    intent:'install', ...overrides,
  };
  const planned = createDeploymentPlan({ ...request, now: new Date(observedAt) });
  return {
    ...planned,
    current: { ...request, observation: { ...request.observation, observedAt: moment.toISOString() } },
    now: moment,
  };
}

test('OPA R4/R5 grants match real Bootstrap Admission for approved plans', () => {
  const cases = [
    { mode:'bootstrap', initializeDatabase:true, plan:approvedPlan() },
    { mode:'bootstrap', initializeDatabase:false, plan:approvedPlan() },
    { mode:'owner-setup', plan:approvedPlan({H:'ready',D:'compatible',A:'pending'}) },
    { mode:'publish-frontend', plan:approvedPlan({H:'ready',D:'compatible',A:'pending'}) },
    { mode:'prepare-activation', plan:approvedPlan({H:'ready',D:'compatible',A:'unprepared',B:'setup'}) },
    { mode:'prepare-activation', plan:approvedPlan({H:'ready',D:'compatible',A:'pending'}) },
    { mode:'owner-setup', plan:approvedPlan({H:'ready',D:'compatible',A:'unprepared',B:'setup'}) },
  ];
  for (const {mode, initializeDatabase = false, plan:fixture} of cases) {
    const input = { kind:'bootstrap', mode, initializeDatabase, resumeAuthOnly:false,
      plan: fixture.plan };
    let referenceAllow = true;
    try {
      admitBootstrap({ ...fixture, mode, initializeDatabase });
    } catch {
      referenceAllow = false;
    }
    const value = opaDecision(input);
    assert.equal(value.allow, referenceAllow,
      'R4/R5 decision mismatch: ' + mode + ' / ' + fixture.plan.candidateRoute);
    if (referenceAllow) assert.deepEqual([...value.grants].sort(), [...fixture.plan.requiredApprovals].sort());
  }
});

test('OPA release compatibility rejects epoch/schema/source/version drift without parsing certificates', () => {
  const installed = {
    apiEpoch:1, version:'0.1.1', sourceSha:'a'.repeat(40), profile:'full',
    platform:'linux/amd64', persistenceFormat:1, migrationFingerprint:'sha256:'+'a'.repeat(64),
  };
  const candidate = { ...installed, version:'0.1.2', sourceSha:'b'.repeat(40) };
  const example = (update = {}, installedChanges = {}) => {
    const c = { ...candidate, ...update };
    const old = { ...installed, ...installedChanges };
    return {
      kind:'compatibility', candidate:c, installed:old,
      candidateImage:'image-b', installedImage:'image-a', deployedUiEpoch:1,
      newerVersion: compareComponentVersions(c.version, old.version) > 0,
    };
  };
  for (const [input, accept] of [
    [example(), true],
    [example({ apiEpoch:2 }), false],
    [example({ profile:'core' }), false],
    [example({ platform:'linux/arm64' }), false],
    [example({ persistenceFormat:2 }), false],
    [example({ migrationFingerprint:'sha256:'+'9'.repeat(64) }), false],
    [example({ sourceSha:installed.sourceSha }), false],
    [example({ version:installed.version }), false],
    [{ ...example(), deployedUiEpoch:2 }, false],
    [{ ...example(), candidateImage:'image-a', candidate:installed }, true],
    [{ ...example(), candidateImage:'image-a' }, false],
  ]) {
    const verdict = opaDecision(input);
    assert.equal(verdict.allow, accept, JSON.stringify(input));
  }
});

test('record bounded adoption metrics and policy hash independently of lifecycle', () => {
  const ordered = [...samples].sort((a,b) => a-b);
  const output = {
    format:'codexia-deployment-decision-experiment/v1',
    sourceSha:process.env.CODEXIA_SOURCE_SHA ?? null,
    regoSha256:policySha256,
    observations:routes.length,
    routeBenchmark,
    evaluations:ordered.length,
    medianCliMs:Number(ordered[Math.floor(ordered.length/2)].toFixed(3)),
    inputTrust:'normalized and validated by existing production actors; no release authority from this test',
  };
  if (process.env.OPA_DECISION_REPORT) writeFileSync(process.env.OPA_DECISION_REPORT,
    JSON.stringify(output,null,2)+'\n');
  process.stdout.write(JSON.stringify(output)+'\n');
});
