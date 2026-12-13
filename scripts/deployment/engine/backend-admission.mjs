import assert from 'node:assert/strict';
import { selectReleaseSource } from '../../release/components/source-selection.mjs';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import { assertDeploymentPlanApproval } from '../preflight/plan.mjs';

// Exact-plan admission of the first Backend activation, adoption and restored publication. These are pure checks of
// reviewed plans against fresh observations; the GitHub Actions adapter (activate-backend.mjs) and the common
// engine call the same functions.
const hash = /^[a-f0-9]{64}$/u;

export function assertManualActivationSource(certified, dispatch, liveMain, git) {
  assert.equal(git('rev-parse', 'HEAD').trim(), dispatch, 'Deployment checkout differs from the reviewed dispatch revision');
  assert.equal(liveMain, dispatch, 'The reviewed dispatch revision differs from live main');
  assert.ok(
    selectReleaseSource('backend', certified, liveMain, git, null).affected,
    'The certified publication has been superseded by newer Backend inputs',
  );
}

export function assertBackendOnly(plan) {
  const state = plan?.observation?.state;
  assert.ok(
    plan?.candidateRoute === 'R6' && plan.intent === 'install' && state?.B === 'absent' && state.F === 'compatible',
    'Backend-only first activation requires R6 with a clean API slot and compatible deployed Frontend',
  );
}

export function assertAdoptedBackendOnly(plan) {
  const s = plan?.observation?.state;
  assert.ok(
    plan?.candidateRoute === 'R6' &&
      plan.intent === 'adopt' &&
      s?.M === 'ready' &&
      s.H === 'ready' &&
      s.D === 'compatible' &&
      s.A === 'ready' &&
      s.B === 'absent' &&
      s.F === 'compatible' &&
      s.T === 'none' &&
      /^[a-f0-9]{64}$/u.test(plan.observation.binding.backupSha256 ?? ''),
    'Existing-owner R6 adoption requires verified compatible database, owner and preservation evidence',
  );
}

export function assertRestoredBackendOnly(plan) {
  const state = plan?.observation?.state;
  assert.ok(
    plan?.candidateRoute === 'R3' &&
      plan.intent === 'restore' &&
      state?.B === 'absent' &&
      state.F === 'compatible' &&
      typeof plan.observation.recoveryOperationId === 'string',
    'Restored Backend publication requires an approved R3 plan for a clean API slot and compatible Frontend',
  );
}

function backendAdmissionEvidence({ plan, current, host }) {
  const { clusterId, databaseOid, ownerBindingSha256, settingsSha256 } = host.database;
  assert.ok(
    host.hostId === current.observation.binding.hostId &&
      hash.test(host.hostId) &&
      /^[1-9][0-9]{0,19}$/u.test(clusterId) &&
      /^[1-9][0-9]{0,9}$/u.test(databaseOid) &&
      /^sha256:[a-f0-9]{64}$/u.test(ownerBindingSha256) &&
      hash.test(settingsSha256),
    'Backend activation requires the exact host, PostgreSQL database and verified owner settings',
  );
  const { secretHashes } = host.topology ?? {};
  assert.ok(
    secretHashes && Object.values(secretHashes).length > 0 && Object.values(secretHashes).every(value => hash.test(value)),
    'Backend activation requires observed Podman credential identities',
  );
  return {
    hostId: host.hostId,
    clusterId,
    databaseOid,
    ownerBindingSha256,
    settingsSha256,
    secretSetSha256: digestEvidence(secretHashes),
    notBeforeMs: Date.parse(plan.window.notBefore),
    notAfterMs: Date.parse(plan.window.notAfter),
  };
}

export function admitBackendActivation({ deployment, current, host, flags, now = new Date() }) {
  const { plan } = deployment;
  assertBackendOnly(plan);
  assert.ok(flags.initialInstall === true && flags.databaseUse === true, 'First installation and database use require protected approvals');
  assertDeploymentPlanApproval({ ...deployment, current, now });
  return backendAdmissionEvidence({ plan, current, host });
}

export function admitBackendAdoption({ deployment, current, host, flags, now = new Date() }) {
  const { plan } = deployment;
  assertAdoptedBackendOnly(plan);
  assert.ok(
    flags.databaseAdoption === true && flags.initialInstall !== true && flags.databaseInitialization !== true,
    'Existing database adoption requires distinct protected approval without initialization',
  );
  assertDeploymentPlanApproval({ ...deployment, current, now });
  return { ...backendAdmissionEvidence({ plan, current, host }), preservationSha256: plan.observation.binding.backupSha256 };
}

export function admitBackendRecovery({ deployment, current, host, now = new Date() }) {
  const { plan } = deployment;
  assertRestoredBackendOnly(plan);
  assertDeploymentPlanApproval({ ...deployment, current, now });
  const {
    recoveryOperationId: operationId,
    binding: { backupSha256: evidenceSha256 },
  } = plan.observation;
  assert.ok(
    host.recovery?.operationId === operationId && host.recovery.evidenceSha256 === evidenceSha256,
    'Live protected recovery evidence differs from the reviewed plan',
  );
  return { ...backendAdmissionEvidence({ plan, current, host }), operationId, evidenceSha256 };
}
