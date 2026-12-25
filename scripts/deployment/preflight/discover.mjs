import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { selectLatestPlanArtifact } from '../../ci/evidence/artifact-selection.mjs';
import { downloadArtifact, extractJsonEntry, readArtifactFiles } from '../../ci/evidence/download-artifacts.mjs';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateActionsInventory, paginateGitHubArray } from '../../github/paginate-actions.mjs';
import { actionsRepository, matchesRunRepository } from '../../github/repository.mjs';
import { selectReleaseSource } from '../../release/components/source-gate.mjs';
import { assertFrontendConfigurationCertification } from '../../release/frontend/configuration-verification.mjs';
import { assertFrontendIdentity } from '../../release/frontend/verify-compatibility.mjs';
import { selectExactMainVerifyRun } from '../../verification/artifacts/frontend.mjs';
import { parseFrontendArtifactName } from '../../verification/artifacts/frontend-artifact-name.mjs';
import { emittedDeploymentCertificate } from '../handoff/verify-push.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;

// An artifact is only a locator. readLifecycleCandidate independently verifies
// both producers, the archive, the Verify source, OCI contents and compatibility.
export async function discoverPublication(
  component,
  { main, history, currentSource, runs, releases, artifacts, jobs, verify, inspectFrontend, context = actionsRepository() },
) {
  for (const [dispatchIndex, workflowSha] of history.entries()) {
    if (!currentSource(component, workflowSha, main)) break;
    const matches = await runs(component, workflowSha);
    // The release workflow's main dispatch SHA is distinct from a frontend
    // archive's certified component source. Unrelated later main merges may
    // retain the same tested frontend bytes.
    const candidates = [];
    for (const run of matches) {
      assert.equal(run.head_sha, workflowSha);
      assert.equal(run.path, `.github/workflows/${component}-release.yml`);
      assert.equal(run.event, 'workflow_run');
      assert.equal(run.head_branch, 'main');
      assert.ok(matchesRunRepository(run, context), 'Release producer repository mismatch');
      assert.ok(positive(run.id) && positive(run.run_attempt));
      if (run.status !== 'completed') throw new Error('Release producer is still running');
      if (component === 'backend') {
        if (emittedDeploymentCertificate(await releases(), run, workflowSha)) {
          assert.equal(run.conclusion, 'success');
          candidates.push(run.id);
        }
      } else {
        const inventory = await artifacts(run.id);
        const producers = (await jobs(run.id)).filter(job => job.name === 'Build and verify UI assets');
        if (!producers.length || producers.every(job => job.conclusion === 'skipped')) continue;
        assert.equal(producers.length, 1);
        const producer = producers[0];
        assert.equal(producer.conclusion, 'success');
        assert.ok(positive(producer.run_attempt));
        const archives = inventory.flatMap(item => {
          const identity = parseFrontendArtifactName(item.name);
          if (identity?.attempt !== producer.run_attempt) return [];
          const { sourceSha } = identity;
          // Both revisions must be on the trusted main first-parent chain,
          // with no intervening component change or conflicting producer.
          const sourceIndex = history.indexOf(sourceSha);
          if (sourceIndex < dispatchIndex || !currentSource(component, sourceSha, main)) return [];
          return [{ archive: item, sourceSha }];
        });
        assert.equal(archives.length, 1, 'Missing or ambiguous certified UI archive');
        const { archive, sourceSha } = archives[0];
        assert.equal(archive.expired, false);
        assert.ok(positive(archive.id));
        assert.match(archive.digest, /^sha256:[a-f0-9]{64}$/u);
        const inspected = inspectFrontend ? await inspectFrontend(archive, sourceSha) : null;
        if (inspectFrontend && !inspected) continue; // A different certified config remains in history.
        candidates.push({
          runId: run.id,
          artifactId: archive.id,
          artifactDigest: archive.digest.slice(7),
          sourceSha,
          verificationMode: inspected?.mode,
        });
      }
    }
    if (candidates.length > 1) {
      // For equal source/config pairs, the newest completed producer supersedes
      // earlier attempts. Identity and digest are still checked independently
      // at protected readLifecycleCandidate before any mutation.
      if (!inspectFrontend || new Set(candidates.map(candidate => candidate.runId)).size !== candidates.length) {
        throw new Error(`Ambiguous certified ${component} producers`);
      }
      candidates.sort((a, b) => b.runId - a.runId);
    }
    if (candidates.length) {
      if (component === 'backend') return candidates[0];
      const { sourceSha, verificationMode, ...selected } = candidates[0];
      return { ...selected, verifyRunId: await verify(sourceSha, verificationMode) };
    }
  }
  throw new Error(`No certified ${component} artifact matches current production source`);
}

export async function discoverRequest(env, fetchImpl = fetch) {
  const context = actionsRepository(env);
  const { owner, repo } = context;
  const hasWindow = Boolean(env.CODEXIA_WINDOW_ID || env.CODEXIA_WINDOW_START || env.CODEXIA_WINDOW_END);
  if (hasWindow) {
    assert.ok(env.CODEXIA_WINDOW_START && env.CODEXIA_WINDOW_END, 'Both approved window timestamps are required');
    if (env.CODEXIA_PREFLIGHT_INTENT === 'restore') {
      assert.ok(env.CODEXIA_WINDOW_ID, 'Restoration requires the existing approved window ID');
    }
  }
  const github = createGitHubOctokit({ ...context, token: env.GH_TOKEN, fetchImpl, timeout: 30_000 });
  const actions = github.rest.actions;
  const pages = (endpoint, parameters, key) => paginateActionsInventory(github, endpoint, { owner, repo, ...parameters }, key);
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 60_000 });
  const main = env.GITHUB_SHA;
  let releaseInventory;
  const releases = () => {
    releaseInventory ??= paginateGitHubArray(github, github.rest.repos.listReleases, { owner, repo });
    return releaseInventory;
  };
  const readers = {
    releases,
    main,
    context,
    history: git('rev-list', '--first-parent', main).trim().split('\n'),
    currentSource: (component, source) => selectReleaseSource(component, source, main, git, null).affected,
    runs: (component, source) =>
      pages(
        actions.listWorkflowRuns,
        { workflow_id: `${component}-release.yml`, head_sha: source, branch: 'main', event: 'workflow_run' },
        'workflow_runs',
      ),
    artifacts: id => pages(actions.listWorkflowRunArtifacts, { run_id: id }, 'artifacts'),
    jobs: id => pages(actions.listJobsForWorkflowRun, { run_id: id, filter: 'latest' }, 'jobs'),
    inspectFrontend: env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY
      ? async (archive, expectedSource) => {
          const files = await readArtifactFiles(await downloadArtifact(archive, context.repository, env.GH_TOKEN, fetchImpl));
          const bytes = files.get('desktop/update-identity.json');
          assert.ok(bytes, 'Frontend candidate archive is missing its signed-off identity');
          const identity = assertFrontendIdentity(JSON.parse(bytes.toString('utf8')));
          assert.equal(identity.sourceSha, expectedSource, 'Frontend candidate source is inconsistent');
          return identity.deploymentConfigIdentity === env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY
            ? { mode: identity.deploymentConfigMode }
            : null;
        }
      : undefined,
    verify: async (source, mode) => {
      if (mode === 'candidate' && env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY) {
        const manual = await pages(
          actions.listWorkflowRuns,
          { workflow_id: 'verify.yml', head_sha: source, branch: 'main', event: 'workflow_dispatch' },
          'workflow_runs',
        );
        for (const run of manual.sort((a, b) => b.id - a.id)) {
          if (
            run.head_sha !== source ||
            run.head_branch !== 'main' ||
            !matchesRunRepository(run, context) ||
            run.status !== 'completed' ||
            run.conclusion !== 'success'
          )
            continue;
          const [inventory, verificationJobs] = await Promise.all([
            pages(actions.listWorkflowRunArtifacts, { run_id: run.id }, 'artifacts'),
            pages(actions.listJobsForWorkflowRun, { run_id: run.id, filter: 'latest' }, 'jobs'),
          ]);
          const artifact = selectLatestPlanArtifact(inventory, verificationJobs, { runId: run.id, sourceSha: source });
          const plan = JSON.parse(
            await extractJsonEntry(await downloadArtifact(artifact, context.repository, env.GH_TOKEN, fetchImpl), 'ci-plan.json'),
          );
          try {
            assertFrontendConfigurationCertification(run, plan, source, env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY, verificationJobs);
            return run.id;
          } catch (error) {
            if (plan.configurationIdentity === env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY) throw error;
          }
        }
      }
      const pushRuns = await pages(
        actions.listWorkflowRuns,
        { workflow_id: 'verify.yml', head_sha: source, branch: 'main', event: 'push' },
        'workflow_runs',
      );
      const run = selectExactMainVerifyRun(pushRuns, {
        ...context,
        sourceSha: source,
      });
      assert.equal(run.status, 'completed');
      return run.id;
    },
  };
  const [backendPublisherRunId, frontend] = await Promise.all(
    ['backend', 'frontend'].map(component => discoverPublication(component, readers)),
  );
  const window = hasWindow
    ? {
        id: env.CODEXIA_WINDOW_ID || `preflight-${env.GITHUB_RUN_ID}`,
        notBefore: env.CODEXIA_WINDOW_START,
        notAfter: env.CODEXIA_WINDOW_END,
      }
    : null;
  return {
    backendPublisherRunId,
    frontend,
    intent: env.CODEXIA_PREFLIGHT_INTENT,
    window,
    ...(env.CODEXIA_PRIOR_PUBLISHER ? { priorBackendPublisherRunId: Number(env.CODEXIA_PRIOR_PUBLISHER) } : {}),
  };
}
