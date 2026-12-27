import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { assertFrontendReleaseAdmission } from '../../release/frontend/verify-compatibility.mjs';
import { assertOwnerSetupState, bootstrapDecision } from '../policy/decisions.mjs';
import { initialPublicationBoundaryReady } from '../preflight/observe.mjs';
import { assertDeploymentPlanApproval, assertFreshObservationTime } from '../preflight/plan.mjs';

const stages = ['host', 'secrets', 'base', 'auth-runtime'];

export function admitBootstrap({
  mode,
  plan,
  planSha256,
  current,
  topology,
  initializeDatabase = false,
  resumeAuthOnly = false,
  now = new Date(),
}) {
  const { route, grants } = bootstrapDecision({ mode, plan, initializeDatabase, resumeAuthOnly });
  assertFreshObservationTime(current.observation.observedAt, { now });
  assert.ok(
    Date.parse(plan?.observation?.observedAt) <= Date.parse(current.observation.observedAt),
    'Invalid approved observation timestamp',
  );
  assertDeploymentPlanApproval({ plan, planSha256, approval: { planSha256, grants }, current, now });

  const state = plan.observation.state;
  if (route === 'R5') {
    assertOwnerSetupState(state, mode);
    return { route, stages: [], installIntent: false };
  }
  if (plan.observation.bootstrapEdgeRepair !== undefined) {
    assert.ok(!initializeDatabase && !resumeAuthOnly, 'Protected edge-only repair does not admit database or owner changes');
    return { route, stages: [], installIntent: false };
  }
  if (plan.observation.bootstrapResume) return { route, stages: ['auth-runtime'], installIntent: true };
  const needsHost = topology?.hostReady !== true;
  const needsSecrets = ['codexia-postgres-admin-password', 'codexia-postgres-app-password'].some(
    secret => topology?.secrets?.[secret] !== true,
  );
  const needsBase = state.H !== 'ready' || state.D !== 'compatible';
  const needsAuth = state.A === 'absent';
  const required = [needsHost, needsSecrets, needsBase, needsAuth];
  return {
    route,
    stages: stages.filter((_, index) => required[index]),
    installIntent: needsAuth && plan.intent === 'install' && initializeDatabase,
  };
}

export function ownerSetupFrontendBindings(identity, origin) {
  assert.ok(identity && identity.format === 'codexia-frontend-identity/v1', 'Certified frontend identity is required');
  const { iosClientId } = JSON.parse(readFileSync(new URL('../../../deploy/product-contract.json', import.meta.url), 'utf8'));
  return {
    codexia_owner_setup_expected_origin: origin,
    codexia_owner_setup_expected_ios_client_id: iosClientId,
  };
}

/** R5 has its own exact-plan admission; the ordinary release gate is unchanged. */
export function initialFrontendNeedsPublication(edge, candidate, artifactDigest) {
  assert.ok(initialPublicationBoundaryReady(edge), 'Initial frontend requires protected canonical ingress and no ordinary API writer');
  if (edge.frontendState === 'absent') {
    assert.equal(edge.deployment, null, 'Frontend absence must be positively observed');
    return true;
  }
  assert.ok(edge.frontendState === 'running' && edge.deployment && edge.frontend, 'Existing frontend identity must be observed');
  // Admission first: a newer or conflicting screen is never replaced, even when its artifact differs.
  const newer = assertFrontendReleaseAdmission(edge.frontend, candidate);
  return newer || edge.frontendArtifactDigest !== artifactDigest;
}

export function assertInitialFrontendReady(edge, candidate, artifactDigest) {
  assert.equal(
    initialFrontendNeedsPublication(edge, candidate, artifactDigest),
    false,
    'The canonical frontend must serve the certified candidate',
  );
  assert.ok(isDeepStrictEqual(edge.frontend, candidate), 'Live frontend differs from the certified identity');
}
