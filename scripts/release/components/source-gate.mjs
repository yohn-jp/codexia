#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectLatestPlanArtifact } from '../../ci/evidence/artifact-selection.mjs';
import { extractJsonEntry } from '../../ci/evidence/download-artifacts.mjs';
import { validateVerificationPlan } from '../../ci/impact/plan.mjs';
import { deploymentConfigIdentity } from '../../deployment/bootstrap/config-identity.mjs';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateActionsInventory, paginateGitHubArray } from '../../github/paginate-actions.mjs';
// A completed, exact-source Verify main run authorizes one component release.
// Evaluate only after Verify completes. Only a net change to the same component supersedes a source.
import { actionsRepository, assertArtifactRunRepository, deploymentRepository, matchesRunRepository } from '../../github/repository.mjs';
import { downloadArtifact } from '../../github/transfer.mjs';
import { assertFrontendConfigurationCertification } from '../frontend/configuration-verification.mjs';
import { assertComponentReleaseBinding } from './record.mjs';
import { selectReleaseSource } from './source-selection.mjs';

export function verifiedReleaseEvent(payload, env, checkoutSha, { allowFrontendCandidate = false } = {}) {
  const run = payload?.workflow_run;
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_run', 'Release requires a completed Verify event');
  assert.equal(env.GITHUB_REF, 'refs/heads/main', 'Release event must run on main');
  const context = actionsRepository(env);
  assert.equal(run?.path, '.github/workflows/verify.yml', 'Unexpected verification workflow');
  assert.ok(
    run?.event === 'push' || (allowFrontendCandidate && run?.event === 'workflow_dispatch'),
    'Only exact main push verification may authorize privileged releases',
  );
  assert.equal(run?.head_branch, 'main', 'Release verification must come from main');
  assert.equal(run?.status, 'completed', 'Release verification is not complete');
  assert.equal(run?.conclusion, 'success', 'Unsuccessful verification cannot authorize release');
  assert.ok(matchesRunRepository(run, context), 'Verification repository mismatch');
  assert.ok(Number.isSafeInteger(run?.id) && run.id > 0, 'Invalid verification run ID');
  assert.ok(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0, 'Invalid verification run attempt');
  assert.match(run.head_sha ?? '', /^[a-f0-9]{40}$/u, 'Invalid verified commit');
  assert.equal(env.CODEXIA_SOURCE_SHA, run.head_sha, 'Release source SHA differs from verification event');
  assert.equal(String(env.CODEXIA_VERIFY_RUN_ID), String(run.id), 'Release verification run ID mismatch');
  assert.equal(checkoutSha, run.head_sha, 'Release checkout differs from verification source');
  return run;
}

// A main push that was verified with a different or absent environment
// configuration may prove source correctness but cannot authorize the current
// production frontend. Only a new configuration-bound Verify can do that.
export function frontendPushConfigMatches(plan, env) {
  if (plan?.event !== 'push' || !/^[a-f0-9]{64}$/u.test(plan.configurationIdentity ?? '')) return false;
  try {
    return (
      plan.configurationIdentity ===
      deploymentConfigIdentity(actionsRepository(env), env.CODEXIA_PUBLIC_ORIGIN, env.CODEXIA_MANAGEMENT_HOSTNAME)
    );
  } catch {
    return false;
  }
}

export { selectReleaseSource } from './source-selection.mjs';

/**
 * The newest first-parent source with a component publication record, other than the candidate itself so that a retry of
 * its own publication stays eligible. record.mjs writes these records only after the publication succeeded.
 */
export async function lastPublishedSource(component, releases, source, history, context, readTagRef) {
  const prefix = `${component}-v`;
  let latest = null;
  for (const release of releases) {
    if (release.draft || !release.tag_name.startsWith(prefix)) continue;
    const version = release.tag_name.slice(prefix.length);
    if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u.test(version)) continue;
    const position = history.indexOf(release.target_commitish);
    assert.ok(position >= 0, `${release.tag_name} is outside the first-parent history of main`);
    if (release.target_commitish !== source && (latest === null || position < latest.position)) latest = { position, version, release };
  }
  if (latest === null) return null;
  const { release, version } = latest;
  const sourceSha = release.target_commitish;
  assertComponentReleaseBinding(release, await readTagRef(release.tag_name), { component, version, sourceSha }, context);
  return sourceSha;
}

/**
 * Read the ci-plan produced by the latest successful plan job of one Verify run. The caller decides which run it trusts
 * and what the plan must certify.
 */
export async function readRunPlan({ run, runId, sourceSha, jobs, artifacts, repository, token, fetchImpl }) {
  const planArtifact = selectLatestPlanArtifact(artifacts, jobs, { runId, sourceSha });
  assertArtifactRunRepository(planArtifact, run);
  return JSON.parse(await extractJsonEntry(await downloadArtifact(planArtifact, repository, token, fetchImpl), 'ci-plan.json'));
}

async function readVerifiedPlan(run, runId, repository, token) {
  assert.ok(token, 'Release requires Actions read permission');
  assert.ok(Number.isSafeInteger(runId) && runId > 0, 'Invalid trusted Verify run ID');
  const { owner, repo } = deploymentRepository(repository);
  const github = createGitHubOctokit({ token });
  const [jobs, artifacts] = await Promise.all([
    paginateActionsInventory(github, github.rest.actions.listJobsForWorkflowRun, { owner, repo, run_id: runId, filter: 'latest' }, 'jobs'),
    paginateActionsInventory(github, github.rest.actions.listWorkflowRunArtifacts, { owner, repo, run_id: runId }, 'artifacts'),
  ]);
  const plan = validateVerificationPlan(await readRunPlan({ run, runId, sourceSha: run.head_sha, jobs, artifacts, repository, token }));
  assert.equal(plan.event, run.event);
  assert.equal(plan.sha, run.head_sha);
  return { plan, jobs };
}

const main = async () => {
  const [component, ...rest] = process.argv.slice(2);
  assert.ok(['frontend', 'backend', 'backend-deployment'].includes(component) && rest.length === 0, 'Specify a release gate');
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 60_000 });
  const checkoutSha = git('rev-parse', 'HEAD').trim();
  if (component === 'backend-deployment') {
    assert.equal(checkoutSha, process.env.CODEXIA_VERIFIED_MAIN_SHA, 'Deployment checkout differs from the certified main revision');
    const currentMain = git('rev-parse', 'refs/remotes/origin/main').trim();
    const current = selectReleaseSource('backend', checkoutSha, currentMain, git, null).affected;
    appendFileSync(process.env.GITHUB_OUTPUT, `current=${current}\n`);
    if (!current) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `Skipped certified backend ${checkoutSha} because main ${currentMain} has newer backend inputs.\n`,
      );
    }
    return;
  }
  const run = verifiedReleaseEvent(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')), process.env, checkoutSha, {
    allowFrontendCandidate: component === 'frontend',
  });
  const runId = Number(process.env.CODEXIA_VERIFY_RUN_ID);
  const manualFrontend = component === 'frontend' && run.event === 'workflow_dispatch';
  // Publication records are read before main is fetched, so every recorded source is already part of the fetched history.
  let releases = [];
  let github;
  if (!manualFrontend) {
    assert.ok(process.env.GH_TOKEN, 'Release requires publication record access');
    github = createGitHubOctokit({ token: process.env.GH_TOKEN });
    const { owner, repo } = deploymentRepository(process.env.GITHUB_REPOSITORY);
    releases = await paginateGitHubArray(github, github.rest.repos.listReleases, { owner, repo }, { maxItems: 9_999 });
  }
  git('fetch', '--no-tags', 'origin', 'refs/heads/main');
  const remoteMain = git('rev-parse', 'FETCH_HEAD').trim();
  // For manual recertification the plan artifact is required and errors must not
  // turn into a permissive source-selection fallback.
  const verified =
    component !== 'frontend'
      ? null
      : manualFrontend
        ? await readVerifiedPlan(run, runId, process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN)
        : await readVerifiedPlan(run, runId, process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN).catch(() => null);
  if (manualFrontend) {
    assert.equal(checkoutSha, remoteMain, 'Configuration recertification requires current protected main');
    const expectedIdentity = deploymentConfigIdentity(
      actionsRepository(process.env),
      process.env.CODEXIA_PUBLIC_ORIGIN,
      process.env.CODEXIA_MANAGEMENT_HOSTNAME,
    );
    assertFrontendConfigurationCertification(run, verified.plan, checkoutSha, expectedIdentity, verified.jobs);
    appendFileSync(process.env.GITHUB_OUTPUT, `affected=true\nsource-sha=${checkoutSha}\nverify-run-id=${runId}\n`);
    console.log(
      JSON.stringify({ component, candidateOnly: true, sourceSha: checkoutSha, configIdentity: expectedIdentity, verifyRunId: runId }),
    );
    return;
  }
  if (component === 'frontend' && !frontendPushConfigMatches(verified?.plan, process.env)) {
    appendFileSync(process.env.GITHUB_OUTPUT, `affected=false\nsource-sha=${checkoutSha}\nverify-run-id=${runId}\n`);
    console.log(
      JSON.stringify({
        component,
        affected: false,
        reason: 'configuration-only recertification required',
        sourceSha: checkoutSha,
        verifyRunId: runId,
      }),
    );
    return;
  }
  const history = git('rev-list', '--first-parent', remoteMain).trim().split('\n');
  const published = await lastPublishedSource(
    component,
    releases,
    checkoutSha,
    history,
    actionsRepository(process.env),
    async tag => (await github.rest.git.getRef({ ...deploymentRepository(process.env.GITHUB_REPOSITORY), ref: `tags/${tag}` })).data,
  );
  // Without any publication record the component is unpublished and the candidate stays eligible.
  const { affected, successor } = selectReleaseSource(component, checkoutSha, remoteMain, git, published);
  if (affected) {
    assert.ok(process.env.GH_TOKEN, 'Release requires Actions read permission');
    execFileSync(process.execPath, ['scripts/release/components/verify-source.mjs'], {
      cwd: root,
      env: { ...process.env, CODEXIA_COMMIT_RELEASE: '1', CODEXIA_VERIFY_RUN_ATTEMPT: String(run.run_attempt) },
      stdio: 'inherit',
      timeout: 120_000,
    });
  }
  const output = `affected=${String(affected)}\nsource-sha=${checkoutSha}\nverify-run-id=${runId}\n`;
  appendFileSync(process.env.GITHUB_OUTPUT, output);
  console.log(
    JSON.stringify({
      component,
      affected,
      sourceSha: checkoutSha,
      verifyRunId: runId,
      publishedSource: published,
      ...(successor ? { skipped: 'superseded by a newer component change', successor } : {}),
    }),
  );
};
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
