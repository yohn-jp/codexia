import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REQUIRED_VERIFICATION_JOBS } from '../../ci/impact/contract.mjs';
import { createVerificationPlan } from '../../ci/impact/plan.mjs';
import { assertFrontendConfigurationCertification } from './configuration-verification.mjs';

const sha = 'a'.repeat(40);
const identity = 'd'.repeat(64);
const run = {
  id: 11,
  run_attempt: 1,
  head_sha: sha,
  head_branch: 'main',
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
};
const plan = createVerificationPlan({
  files: null,
  event: 'workflow_dispatch',
  sha,
  configurationIdentity: identity,
});

test('manual certification rejects stale, forged, PR and ordinary push inputs before evaluating job evidence', () => {
  for (const [source, proof, config] of [
    [{ ...run, event: 'pull_request' }, plan, identity],
    [{ ...run, event: 'push' }, plan, identity],
    [{ ...run, head_branch: 'feature' }, plan, identity],
    [{ ...run, conclusion: 'failure' }, plan, identity],
    [{ ...run, status: 'in_progress' }, plan, identity],
    [run, plan, 'e'.repeat(64)],
    [run, { ...plan, configurationIdentity: 'e'.repeat(64) }, identity],
    [run, { ...plan, sha: 'f'.repeat(40) }, identity],
    [run, createVerificationPlan({ files: null, event: 'workflow_dispatch', sha }), identity],
  ])
    assert.throws(() => assertFrontendConfigurationCertification(source, proof, sha, config, []));
});

test('accepted manual Verify has every exact-source job and detects any skipped browser shard', () => {
  const jobs = REQUIRED_VERIFICATION_JOBS.map(name => ({
    name,
    run_id: run.id,
    run_attempt: 1,
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
  }));
  assert.equal(assertFrontendConfigurationCertification(run, plan, sha, identity, jobs).configurationIdentity, identity);
  const weakened = jobs.map(job => (job.name === 'browser-full-writing' ? { ...job, conclusion: 'skipped' } : job));
  assert.throws(() => assertFrontendConfigurationCertification(run, plan, sha, identity, weakened), /did not succeed/u);
});
