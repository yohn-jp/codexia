import { isDeepStrictEqual } from 'node:util';
import { STATES, selectRoute, validAxes } from '../policy/decisions.mjs';
import { digestEvidence } from './evidence-digest.mjs';

export { STATES, selectRoute };

const systems = Object.freeze({
  R0: null,
  R1: 'recovery',
  R2: 'recovery',
  R3: 'recovery',
  R4: 'bootstrap',
  R5: 'bootstrap',
  R6: 'bootstrap',
  R8: 'update',
});
const hashPattern = /^[a-f0-9]{64}$/u;
const changes = Object.freeze([
  'backend',
  'frontend',
  'api-epoch',
  'oauth-contract',
  'database-schema',
  'persistence-format',
  'auth-schema',
  'auth-mode',
  'auth-settings',
  'infrastructure',
]);
const mutationApprovals = Object.freeze({
  R0: [],
  R1: ['recovery'],
  R2: ['recovery'],
  R3: ['maintenance'],
  R4: ['bootstrap'],
  R5: ['owner-enrollment'],
  R6: ['first-install', 'database-use', 'publication'],
  R8: [],
});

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
function timestamp(value) {
  const ms = Date.parse(value);
  requireCondition(
    typeof value === 'string' && Number.isFinite(ms) && new Date(ms).toISOString() === value,
    'Invalid deployment timestamp',
  );
  return ms;
}
export function assertFreshObservationTime(value, { now = new Date(), maxAgeMs = 5 * 60_000 } = {}) {
  requireCondition(
    Number.isSafeInteger(maxAgeMs) && maxAgeMs > 0 && now instanceof Date && Number.isFinite(now.getTime()),
    'Invalid observation freshness policy',
  );
  const observed = timestamp(value);
  requireCondition(observed <= now.getTime() && now.getTime() - observed <= maxAgeMs, 'Stale or future deployment observation');
  return observed;
}
function validateObservation(observation) {
  const fields = ['state', 'observedAt', 'binding', 'frontendAdmission', 'changeAxes'];
  if (Object.hasOwn(observation ?? {}, 'bootstrapResume')) fields.push('bootstrapResume');
  if (Object.hasOwn(observation ?? {}, 'bootstrapEdgeRepair')) fields.push('bootstrapEdgeRepair');
  if (Object.hasOwn(observation ?? {}, 'recoveryOperationId')) fields.push('recoveryOperationId');
  requireCondition(record(observation, fields), 'Invalid deployment observation envelope');
  requireCondition(validAxes(observation.state), 'Invalid deployment state');
  timestamp(observation.observedAt);
  const { binding, changeAxes, bootstrapResume } = observation;
  if (fields.includes('recoveryOperationId')) {
    requireCondition(
      typeof observation.recoveryOperationId === 'string' &&
        /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(observation.recoveryOperationId) &&
        hashPattern.test(binding?.backupSha256 ?? ''),
      'Invalid protected recovery evidence',
    );
  }
  if (fields.includes('bootstrapResume')) {
    const resumeFields = Object.hasOwn(bootstrapResume ?? {}, 'checkpoint')
      ? ['clusterId', 'databaseOid', 'image', 'checkpoint']
      : ['clusterId', 'databaseOid', 'image'];
    requireCondition(
      record(bootstrapResume, resumeFields) &&
        typeof bootstrapResume.clusterId === 'string' &&
        /^[1-9][0-9]{0,19}$/u.test(bootstrapResume.clusterId) &&
        typeof bootstrapResume.databaseOid === 'string' &&
        /^[1-9][0-9]{0,9}$/u.test(bootstrapResume.databaseOid) &&
        typeof bootstrapResume.image === 'string' &&
        /^ghcr\.io\/[a-z0-9-]+\/codexia-backend@sha256:[a-f0-9]{64}$/u.test(bootstrapResume.image) &&
        (!Object.hasOwn(bootstrapResume, 'checkpoint') || bootstrapResume.checkpoint === 'empty-auth-schema'),
      'Invalid bootstrap continuation evidence',
    );
  }
  if (fields.includes('bootstrapEdgeRepair')) {
    const proof = observation.bootstrapEdgeRepair;
    const { M, H, D, A, B, F, T } = observation.state;
    requireCondition(
      typeof proof === 'boolean' &&
        M === 'ready' &&
        ['ready', 'partial'].includes(H) &&
        D === 'compatible' &&
        ['ready', 'unprepared'].includes(A) &&
        B === 'absent' &&
        F === 'absent' &&
        T === 'none' &&
        changeAxes.includes('infrastructure'),
      'Invalid protected edge-only bootstrap evidence',
    );
  }
  // Digests refer to verified redacted evidence held by the existing owning
  // components. No credential, raw probe response or arbitrary text belongs here.
  requireCondition(
    record(binding, [
      'environment',
      'hostPinSha256',
      'hostId',
      'databaseSha256',
      'authSha256',
      'backendSha256',
      'frontendSha256',
      'ingressSha256',
      'transactionSha256',
      'infrastructureSha256',
      'backupSha256',
    ]) &&
      binding.environment === 'codexia-production' &&
      typeof binding.hostPinSha256 === 'string' &&
      hashPattern.test(binding.hostPinSha256) &&
      Object.keys(binding)
        .filter(key => !['environment', 'hostPinSha256'].includes(key))
        .every(key => binding[key] === null || (typeof binding[key] === 'string' && hashPattern.test(binding[key]))),
    'Invalid deployment evidence binding',
  );
  requireCondition(
    Array.isArray(changeAxes) && changeAxes.every(key => changes.includes(key)) && new Set(changeAxes).size === changeAxes.length,
    'Invalid deployment change axes',
  );
}
function validateTarget(target) {
  requireCondition(
    record(target, ['backendCertificateSha256', 'frontendArtifactSha256', 'identitySha256']) &&
      Object.values(target).every(value => typeof value === 'string' && hashPattern.test(value)),
    'Invalid candidate evidence binding',
  );
}
function validateWindow(window) {
  requireCondition(
    record(window, ['id', 'notBefore', 'notAfter']) &&
      typeof window.id === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(window.id) &&
      timestamp(window.notBefore) < timestamp(window.notAfter),
    'Invalid deployment window',
  );
}

// These are prerequisites of changing the DB/Backend, not of publishing a compatible Frontend.
const backendOnlyBlockers = new Set([
  'database-schema-plan-unverified',
  'destructive-schema-change-without-backup',
  'missing-backup-destination',
]);
// Ordinary missing backup is a separately approvable risk; it is not itself a hard deferral.
const mustDeferBackend = reason => backendOnlyBlockers.has(reason) && reason !== 'missing-backup-destination';

/** A verified same-epoch UI may proceed while the Backend is deferred; retain the actual reasons. */
export function deferredBackendReasons(plan) {
  return plan?.candidateRoute === 'R8'
    ? plan.evidenceBlockers.filter(reason => mustDeferBackend(reason) && !plan.blockers.includes(reason))
    : [];
}
export const deferredBackend = plan => deferredBackendReasons(plan).length > 0;

// This is a planning interface, not an approval issuer. The caller must supply
// evidence from existing authenticated release and state observers. A digest
// establishes identity, not the authenticity of evidence.
export function createDeploymentPlan({
  observation,
  target,
  intent,
  window = null,
  now = new Date(),
  maxAgeMs = 5 * 60_000,
  evidenceBlockers = [],
}) {
  validateObservation(observation);
  validateTarget(target);
  assertFreshObservationTime(observation.observedAt, { now, maxAgeMs });
  if (window !== null) validateWindow(window);
  const knownBlockers = [
    'unverified-installed-backend-identity',
    'stale-backend-candidate',
    'stale-or-conflicting-frontend-candidate',
    'recovery-plan-required',
    'unverified-fresh-installation',
    'unverified-bootstrap-publication',
    'unconverged-tunnel-ingress',
    ...backendOnlyBlockers,
    'unsupported-api-epoch-change',
    'legacy-operator-oidc',
  ];
  requireCondition(
    Array.isArray(evidenceBlockers) &&
      evidenceBlockers.every(reason => knownBlockers.includes(reason)) &&
      new Set(evidenceBlockers).size === evidenceBlockers.length,
    'Invalid external evidence blockers',
  );
  const restored = intent === 'restore' && observation.recoveryOperationId !== undefined;
  const frontendDeferralBlockedAxes = ['api-epoch', 'auth-settings', 'oauth-contract', 'persistence-format', 'auth-schema', 'auth-mode'];
  const incompatibleOrdinaryUpdateAxes = ['oauth-contract', 'persistence-format', 'auth-schema', 'auth-mode'];
  const deferBackendForFrontend =
    intent === 'update' &&
    evidenceBlockers.includes('database-schema-plan-unverified') &&
    observation.changeAxes.includes('frontend') &&
    !observation.changeAxes.some(axis => frontendDeferralBlockedAxes.includes(axis));
  const candidateRoute = selectRoute(
    observation.state,
    intent,
    observation.frontendAdmission,
    observation.bootstrapResume !== undefined,
    restored,
    observation.changeAxes.includes('infrastructure'),
    observation.changeAxes.includes('frontend'),
    observation.bootstrapEdgeRepair !== undefined && intent === 'install',
    deferBackendForFrontend,
  );
  const { binding, state } = observation;
  // An API epoch step is never admitted without a verified pre-change backup.
  const epochUpgrade = candidateRoute === 'R8' && observation.changeAxes.includes('api-epoch');
  // Same-epoch Frontend publication needs a known running Backend, not an actionable DB maintenance plan.
  // Keep the DB blocker in the evidence so the final result cannot claim complete convergence.
  const frontendOnly =
    candidateRoute === 'R8' &&
    state.B === 'compatible' &&
    state.F === 'compatible' &&
    !epochUpgrade &&
    observation.changeAxes.includes('frontend') &&
    !observation.changeAxes.some(axis => frontendDeferralBlockedAxes.includes(axis)) &&
    evidenceBlockers.some(mustDeferBackend);
  const backupOmission =
    candidateRoute === 'R8' && !epochUpgrade && !frontendOnly && evidenceBlockers.includes('missing-backup-destination');
  const blockers = evidenceBlockers
    .filter(reason => !(backupOmission && reason === 'missing-backup-destination') && !(frontendOnly && backendOnlyBlockers.has(reason)))
    .sort();
  if (candidateRoute === 'R0') blockers.push('state-or-intent-not-admitted');
  // A held step stops the writer whose settings an Auth change is compared with, so the two are never combined.
  if (epochUpgrade && observation.changeAxes.includes('auth-settings')) blockers.push('api-epoch-with-auth-settings');
  // All positive paths need a pinned host and edge observation; the adapter
  // represents verified absence by hashing the observation, not by null.
  if (
    !binding.hostId ||
    !binding.ingressSha256 ||
    !binding.infrastructureSha256 ||
    !binding.databaseSha256 ||
    !binding.authSha256 ||
    !binding.backendSha256 ||
    !binding.frontendSha256 ||
    !binding.transactionSha256
  )
    blockers.push('incomplete-state-evidence');
  const changeAxes = changes.filter(key => observation.changeAxes.includes(key));
  const schemaChange = changeAxes.includes('database-schema');
  if (candidateRoute === 'R8' && changeAxes.some(key => incompatibleOrdinaryUpdateAxes.includes(key)))
    blockers.push('incompatible-ordinary-update');
  const requiresPreservation =
    ['R3', 'R2'].includes(candidateRoute) ||
    (candidateRoute === 'R4' &&
      state.D === 'compatible' &&
      ['ready', 'unprepared'].includes(state.A) &&
      !(intent === 'install' && observation.bootstrapEdgeRepair === true)) ||
    (candidateRoute === 'R6' && intent === 'adopt');
  if (requiresPreservation && !binding.backupSha256) blockers.push('missing-preservation-evidence');
  if (
    ['R1', 'R2', 'R3', 'R5', 'R6'].includes(candidateRoute) &&
    (window === null ||
      timestamp(window.notAfter) < now.getTime() ||
      (candidateRoute === 'R3' && timestamp(window.notBefore) > now.getTime()))
  )
    blockers.push('missing-or-expired-window');
  const requiredApprovals =
    candidateRoute === 'R6' && intent === 'adopt' ? ['database-adoption', 'publication'] : [...mutationApprovals[candidateRoute]];
  if (candidateRoute === 'R3' && restored) requiredApprovals.push('recovery', 'publication');
  // The pre-change backup of a schema change is made and verified (encrypted, off-VM admission) by the update transaction
  // itself after the writer stops and before the DDL; no earlier receipt can stand in for it.
  // A physical schema change is an explicit, separately approved change of an otherwise ordinary update.
  if (backupOmission) requiredApprovals.push('backup-omission');
  // The Preflight blocks every epoch difference other than a forward advance.
  if (epochUpgrade) requiredApprovals.push('api-epoch-upgrade');
  if (schemaChange && !frontendOnly) requiredApprovals.push('database-schema-change');
  if (candidateRoute === 'R8' && !frontendOnly && changeAxes.includes('auth-settings')) requiredApprovals.push('auth-settings');
  if (candidateRoute === 'R4' && (observation.bootstrapResume || ['absent', 'pristine'].includes(state.D))) {
    requiredApprovals.push('database-initialization');
  }
  const candidateSystem = systems[candidateRoute];
  if (requiredApprovals.length) blockers.push('approval-required');
  const route = blockers.length ? 'R0' : candidateRoute;
  const plan = {
    format: 'codexia-deployment-plan/v1',
    observation: { ...observation, changeAxes, binding: requiresPreservation || restored ? binding : { ...binding, backupSha256: null } },
    evidenceBlockers: [...evidenceBlockers].sort(),
    target,
    intent,
    window,
    candidateRoute,
    candidateSystem,
    route,
    system: route === 'R0' ? null : candidateSystem,
    requiredApprovals,
    blockers,
    noOp: route === 'R8' && changeAxes.length === 0,
    authorization: 'pending',
    requiredAcceptance: ['identity', 'health', 'access-boundary', 'single-writer', 'data-and-auth'],
    requiresPreservation,
  };
  return { plan, planSha256: digestEvidence(plan) };
}

// Revalidate the first mutation admission after acquiring the production queue
// and host lock. Subsequent checkpoint validation is owned by the executor;
// a changed source is never treated as a retry of this initial snapshot.
// This binds the plan to its own evidence only: the plan is regenerated at its
// own observation time, so freshness is NOT judged here. Every mutation start
// must use assertDeploymentPlanApproval with a fresh `current` observation.
export function assertDeploymentPlanBinding({ plan, planSha256, approval, now = new Date() }) {
  const evidenceReady = value =>
    value?.candidateRoute !== 'R0' && Array.isArray(value?.blockers) && value.blockers.every(reason => reason === 'approval-required');
  requireCondition(
    plan?.format === 'codexia-deployment-plan/v1' &&
      evidenceReady(plan) &&
      typeof planSha256 === 'string' &&
      hashPattern.test(planSha256) &&
      digestEvidence(plan) === planSha256,
    'Deployment plan is blocked or altered',
  );
  requireCondition(
    record(approval, ['planSha256', 'grants']) &&
      approval.planSha256 === planSha256 &&
      Array.isArray(approval.grants) &&
      isDeepStrictEqual([...approval.grants].sort(), [...plan.requiredApprovals].sort()),
    'Approval does not match exact deployment plan and required grants',
  );
  // The original plan must have been correctly generated from its own evidence.
  const expected = createDeploymentPlan({ ...plan, now: new Date(plan.observation.observedAt) });
  requireCondition(expected.planSha256 === planSha256, 'Deployment plan does not match route contract');
  if (plan.window !== null)
    requireCondition(
      timestamp(plan.window.notBefore) <= now.getTime() && now.getTime() <= timestamp(plan.window.notAfter),
      'Outside approved deployment window',
    );
  return planSha256;
}

export function assertDeploymentPlanApproval({ plan, planSha256, approval, current, now = new Date(), maxAgeMs = 5 * 60_000 }) {
  assertDeploymentPlanBinding({ plan, planSha256, approval, now });
  const refreshed = createDeploymentPlan({ ...current, now, maxAgeMs });
  const evidenceReady = refreshed.plan.candidateRoute !== 'R0' && refreshed.plan.blockers.every(reason => reason === 'approval-required');
  requireCondition(
    evidenceReady &&
      isDeepStrictEqual(
        { ...plan, observation: { ...plan.observation, observedAt: null } },
        { ...refreshed.plan, observation: { ...refreshed.plan.observation, observedAt: null } },
      ),
    'Deployment source, candidate, intent or evidence changed after approval',
  );
  return planSha256;
}
