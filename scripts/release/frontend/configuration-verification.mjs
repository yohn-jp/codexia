import assert from 'node:assert/strict';
import { validateVerificationPlan } from '../../ci/impact/plan.mjs';
import { assertVerificationRunJobs } from '../components/policy.mjs';

export function assertFrontendConfigurationCertification(run, rawPlan, sourceSha, identity, jobs) {
  const plan = validateVerificationPlan(rawPlan);
  assert.ok(/^[a-f0-9]{40}$/u.test(sourceSha) && /^[a-f0-9]{64}$/u.test(identity), 'Invalid configuration certification target');
  assert.ok(
    run?.event === 'workflow_dispatch' &&
      run.head_branch === 'main' &&
      run.head_sha === sourceSha &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      plan.event === 'workflow_dispatch' &&
      plan.mode === 'full' &&
      plan.sha === sourceSha &&
      plan.configurationIdentity === identity,
    'Manual frontend certification is not bound to an exact repository configuration',
  );
  assertVerificationRunJobs(jobs, run);
  return plan;
}
