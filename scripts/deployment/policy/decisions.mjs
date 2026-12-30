import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { compareComponentVersions } from '../../release/components/version.mjs';

// Normalized observations are produced by trusted read-only adapters, not by a
// workflow dispatch request. Unknown is distinct from positively observed absence.
export const STATES = Object.freeze({
  M: Object.freeze(['unprepared', 'ready', 'unknown']),
  H: Object.freeze(['absent', 'partial', 'ready', 'drift', 'unknown']),
  D: Object.freeze(['absent', 'pristine', 'compatible', 'incompatible', 'lost', 'unknown']),
  A: Object.freeze(['absent', 'pending', 'unprepared', 'ready', 'legacy', 'incompatible', 'recovery', 'unknown']),
  B: Object.freeze(['absent', 'setup', 'compatible', 'held', 'incompatible', 'fault', 'unknown']),
  F: Object.freeze(['absent', 'compatible', 'incompatible', 'fault', 'unknown']),
  T: Object.freeze(['none', 'resume', 'recover', 'held', 'unknown']),
});
const axes = Object.keys(STATES);
const intents = ['install', 'adopt', 'update', 'maintenance', 'restore'];

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}
function record(value, fields) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(key => Object.hasOwn(value, key))
  );
}
/** A forward API epoch change from the migration baseline (epoch 8) requires its own approval; SQL is independently verified. */
export const isApiEpochStep = (from, to) => Number.isSafeInteger(from) && from >= 8 && Number.isSafeInteger(to) && to > from;

export function validAxes(state) {
  return record(state, axes) && axes.every(key => STATES[key].includes(state[key]));
}

// Ordered lifecycle decision table. Admission evidence and change details are
// checked separately; no R0 result confers permission to mutate.
export function selectRoute(
  state,
  intent,
  frontendAdmission,
  bootstrapResume = false,
  restored = false,
  infrastructurePending = false,
  frontendPending = false,
  bootstrapEdgeRepair = false,
  deferBackendForFrontend = false,
) {
  requireCondition(
    validAxes(state) && intents.includes(intent) && ['allowed', 'denied', 'not-applicable', 'unknown'].includes(frontendAdmission),
    'Invalid normalized deployment observation',
  );
  const { M, H, D, A, B, F, T } = state;
  if (M !== 'ready' || T === 'unknown') return 'R0';
  // An interrupted approved schema change keeps publication closed and the writer stopped. Its residual change is planned and
  // approved again on the ordinary update path; every other interrupted transaction still needs protected recovery.
  if (T === 'held') {
    return intent === 'update' &&
      B === 'held' &&
      H === 'ready' &&
      D === 'compatible' &&
      A === 'ready' &&
      // An interrupted epoch step may still serve the prior Frontend; the Preflight rejects every other difference.
      ['compatible', 'incompatible'].includes(F) &&
      frontendAdmission === 'allowed' &&
      !axes.some(key => state[key] === 'unknown')
      ? 'R8'
      : 'R0';
  }
  if (T !== 'none') return 'R1';
  if (D === 'lost') return intent === 'restore' ? 'R2' : 'R0';
  // A failed DB plan defers only the Backend. A certified same-epoch Frontend can still publish while the
  // installed Backend, current Frontend and owner are positively verified.
  if (
    deferBackendForFrontend &&
    intent === 'update' &&
    H === 'ready' &&
    D === 'unknown' &&
    A === 'ready' &&
    B === 'compatible' &&
    F === 'compatible' &&
    frontendAdmission === 'allowed'
  )
    return 'R8';
  if (axes.some(key => state[key] === 'unknown')) return 'R0';
  if (B === 'held') return 'R0';
  if (intent === 'restore') {
    return restored && H === 'ready' && D === 'compatible' && A === 'ready' && B === 'absent' && F === 'compatible' ? 'R3' : 'R0';
  }
  // A positively absent database has no prior schema or owner to migrate.
  if (
    intent === 'install' &&
    D === 'absent' &&
    A === 'absent' &&
    ['ready', 'partial'].includes(H) &&
    ['absent', 'fault'].includes(B) &&
    F !== 'fault'
  )
    return 'R4';
  if (H === 'absent' && (['compatible', 'incompatible'].includes(D) || B !== 'absent')) return 'R0';
  // A clean database cannot substantiate an existing installed writer or owner.
  if (
    ['absent', 'pristine'].includes(D) &&
    (['ready', 'legacy', 'unprepared'].includes(A) || ['setup', 'compatible', 'incompatible'].includes(B))
  )
    return 'R0';
  if (['compatible', 'incompatible'].includes(B) && ['absent', 'pending', 'unprepared'].includes(A)) return 'R0';
  if (D === 'incompatible' || ['legacy', 'incompatible'].includes(A) || B === 'incompatible') return 'R0';
  if (H === 'drift' || A === 'recovery' || B === 'fault' || F === 'fault') return 'R3';
  if (bootstrapResume && intent === 'install' && ['ready', 'partial'].includes(H) && D === 'compatible' && A === 'absent' && B === 'absent')
    return 'R4';
  // Preflight verified the initial base and found remaining protected-publication work.
  if (
    infrastructurePending &&
    intent === 'install' &&
    ['ready', 'partial'].includes(H) &&
    D === 'compatible' &&
    (A === 'pending' || (['ready', 'unprepared'].includes(A) && bootstrapEdgeRepair)) &&
    B === 'absent' &&
    F === 'absent'
  )
    return 'R4';
  // A registration writer still present on a partial host cannot enter the closed-slot R4 repair.
  if (H === 'partial' && B === 'setup') return 'R0';
  if (['absent', 'partial'].includes(H) || ['absent', 'pristine'].includes(D) || A === 'absent') {
    if (!['install', 'adopt'].includes(intent)) return 'R0';
    if (intent === 'adopt' && ['absent', 'pristine'].includes(D)) return 'R0';
    // Existing owners may be adopted, but a missing owner on an existing
    // database is not permission to create one.
    if (A === 'absent' && (intent === 'adopt' || D === 'compatible')) return 'R0';
    return 'R4';
  }
  if (['pending', 'unprepared'].includes(A) || B === 'setup') {
    return intent === 'install' && ['pending', 'unprepared'].includes(A) && ['absent', 'setup'].includes(B) ? 'R5' : 'R0';
  }
  if (A !== 'ready' || H !== 'ready' || D !== 'compatible') return 'R0';
  if (B === 'absent') {
    // A verified fresh installation may have completed owner preparation before its certified Frontend disappeared or changed.
    // Republish first; only the next observation of the certified Frontend can lead to activation.
    if (intent === 'install' && frontendPending) return 'R5';
    return ['install', 'adopt'].includes(intent) && F === 'compatible' ? 'R6' : 'R0';
  }
  if (F === 'absent') return 'R0';
  if (F === 'incompatible') {
    if (frontendAdmission === 'allowed') return 'R8';
    return 'R0';
  }
  return frontendAdmission === 'allowed' ? 'R8' : 'R0';
}

// A pure decision. Approval binding, evidence freshness and protected admission
// remain the responsibility of the caller and are never replaced by this policy.
export function bootstrapDecision({ mode, plan, initializeDatabase = false, resumeAuthOnly = false }) {
  const route = { bootstrap: 'R4', 'publish-frontend': 'R5', 'owner-setup': 'R5', 'prepare-activation': 'R5' }[mode];
  assert.ok(route, 'Unsupported bootstrap admission mode');
  assert.equal(plan.candidateRoute, route, 'Observed deployment route does not admit this operation');
  const grants = route === 'R4' ? ['bootstrap'] : ['owner-enrollment'];
  if (resumeAuthOnly) {
    assert.ok(
      route === 'R4' && plan.observation.bootstrapResume && !initializeDatabase,
      'Auth-only continuation requires the verified R4 checkpoint and no database initialization request',
    );
  }
  if (initializeDatabase || resumeAuthOnly) {
    assert.equal(route, 'R4', 'Only bootstrap can authorize database initialization or continuation');
    grants.push('database-initialization');
  }
  return { route, grants };
}

// An R5 decision is separate from validating the approved immutable plan.
export function assertOwnerSetupState(state, mode) {
  // Publishing the certified Frontend touches no owner state, so it also recovers an installation whose owner has
  // registered. Owner setup stays limited to no owner (never a second grant), preparation to a registered one.
  const admitted = {
    'publish-frontend': ['pending', 'unprepared', 'ready'],
    'owner-setup': ['pending'],
    'prepare-activation': ['unprepared'],
  };
  assert.ok(admitted[mode]?.includes(state.A), 'Observed owner state does not admit this operation');
  if (state.A === 'ready') assert.equal(state.B, 'absent', 'Prepared owner publication requires the clean Backend slot');
  assert.ok(
    state.H === 'ready' && state.D === 'compatible' && ['absent', 'setup'].includes(state.B),
    'Owner operation requires a ready host, compatible database and no ordinary API writer',
  );
}

export function assertDeploymentCompatibility({
  candidate,
  installed,
  candidateImage,
  installedImage,
  deployedUiEpoch,
  apiEpochUpgradeApproved = false,
}) {
  // An approved step admits the deployed UI on either side of it: the prior one before the switch, the candidate's one
  // when an interrupted step resumes after the certified Frontend was already published.
  const epochStep = apiEpochUpgradeApproved === true && isApiEpochStep(installed.apiEpoch, candidate.apiEpoch);
  if (
    !Number.isSafeInteger(deployedUiEpoch) ||
    deployedUiEpoch <= 0 ||
    (epochStep
      ? ![installed.apiEpoch, candidate.apiEpoch].includes(deployedUiEpoch)
      : installed.apiEpoch !== deployedUiEpoch || candidate.apiEpoch !== deployedUiEpoch)
  ) {
    throw new Error('Push deployment frontend/API epoch mismatch');
  }
  if (candidate.profile !== installed.profile || candidate.platform !== installed.platform) {
    throw new Error('Push deployment profile or platform changed');
  }
  if (candidate.persistenceFormat !== installed.persistenceFormat) {
    throw new Error('Manual persistent-format migration required');
  }
  if (candidateImage === installedImage) {
    if (!isDeepStrictEqual(candidate, installed)) {
      throw new Error('Installed image digest does not have the certified candidate identity');
    }
    return true;
  }
  if (candidate.sourceSha === installed.sourceSha) {
    throw new Error('Push deployment candidate must differ from the installed release');
  }
  if (compareComponentVersions(candidate.version, installed.version) <= 0) {
    throw new Error('Push deployment requires a newer backend version for a different image');
  }
  return false;
}
