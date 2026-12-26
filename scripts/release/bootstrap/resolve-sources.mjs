#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveProducerJobAttempts, selectLatestJobArtifact } from '../../ci/evidence/artifact-selection.mjs';
import { assertCertifiedSources } from '../../deployment/engine/admission.mjs';
import { selectPushDeploymentCertificateAsset } from '../../deployment/handoff/verify-push.mjs';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateActionsInventory, paginateGitHubArray } from '../../github/paginate-actions.mjs';
import { actionsRepository, assertArtifactRunRepository, matchesRunRepository } from '../../github/repository.mjs';
import { parseFrontendArtifactName } from '../../verification/artifacts/frontend-artifact-name.mjs';
import { componentReleaseAffected } from '../components/impact.mjs';
import { selectReleaseSource } from '../components/source-selection.mjs';

/**
 * Which certified Backend and Frontend a Bootstrap Release of the protected `main` describes, without any production Access,
 * Environment, SSH or running Backend and without a manual run/artifact ID.
 *
 * Publication uses actual main-push sources, not each commit landed by the merge queue. Resolve only producers
 * on the first-parent range starting at the last change to the component's inputs. The same admission rule as
 * the consumer still checks the selected source, and the existing publication and artifact verifiers remain.
 */
export class SourceResolutionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SourceResolutionError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new SourceResolutionError(code, message);
};

const SHA1 = /^[a-f0-9]{40}$/u;
const BACKEND_WORKFLOW = '.github/workflows/backend-release.yml';
const FRONTEND_WORKFLOW = '.github/workflows/frontend-release.yml';
const VERIFY_WORKFLOW = '.github/workflows/verify.yml';

function changedPaths(commit, git) {
  return git('diff-tree', '--root', '--diff-merges=first-parent', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', commit, '--')
    .split('\0')
    .filter(Boolean);
}

// Prefer the contiguous range starting at the last input change for each component.
function componentSourceRanges(main, git) {
  assert.match(main ?? '', SHA1, 'The release main is invalid');
  const ranges = { backend: [], frontend: [] };
  const waiting = new Set(Object.keys(ranges));
  for (const commit of git('rev-list', '--first-parent', main).trim().split('\n')) {
    const files = changedPaths(commit, git);
    for (const component of waiting) {
      ranges[component].push(commit);
      if (files.length && componentReleaseAffected(component, files)) waiting.delete(component);
    }
    if (waiting.size === 0) return { backend: ranges.backend.reverse(), frontend: ranges.frontend.reverse() };
  }
  fail('SOURCE_NOT_FOUND', 'main の履歴に Backend または Frontend の入力変更がない');
}

/** A change followed by a revert can make earlier certified inputs current again.
 * Only after the contiguous range is exhausted, check older input-equivalent intervals locally.
 * All commits in one interval have identical component inputs; the gate proves the newest one's net equality.
 * Non-equivalent intervals never require a GitHub inventory lookup.
 */
function* previousEquivalentRanges(component, main, first, git) {
  let range = [];
  for (const commit of git('rev-list', '--first-parent', first).trim().split('\n').slice(1)) {
    range.push(commit);
    const files = changedPaths(commit, git);
    if (files.length && componentReleaseAffected(component, files)) {
      if (selectReleaseSource(component, range[0], main, git, null).affected) yield range.reverse();
      range = [];
    }
  }
  if (range.length && selectReleaseSource(component, range[0], main, git, null).affected) yield range.reverse();
}

const newestFirst = (a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0) || b.id - a.id;

async function regenerationHint({ github, sources, component, context }) {
  for (const source of sources) {
    const verify = (await github.runs('verify.yml', source))
      .filter(
        run =>
          run.path === VERIFY_WORKFLOW &&
          run.event === 'push' &&
          run.head_branch === 'main' &&
          run.head_sha === source &&
          matchesRunRepository(run, context),
      )
      .sort(newestFirst)[0];
    if (verify?.conclusion === 'success' && component === 'Backend')
      return `Backend source ${source} の認定証明書を持つ backend-v* Release が存在しない。backend-release.yml の完了を確認し、公開が失敗した場合はその run の失敗 job を再実行する（gh run rerun <run-id> --failed）。Verify は再実行しない。公開済みの Release に証明書が無い場合は後から追加できないため、Backend 入力を変える新しい main source を公開する`;
    if (verify?.conclusion === 'success')
      return `${component} source ${source} の認定成果物が存在しない。release workflow の完了を確認し、未生成・期限切れの場合だけ Verify run ${verify.id} を再実行する（gh run rerun ${verify.id}）`;
    if (verify)
      return `${component} source ${source} の main push Verify run ${verify.id} が成功していない。完了と認定成果物を確認してから再実行`;
  }
  return `${component} の現行入力を含む保護 main の範囲（${sources[0]} 以降）に main push Verify run が見つからない`;
}

/**
 * The successful backend-release.yml publication bound to a certified Backend source. A run whose publication job did not succeed is not a
 * candidate (the change-impact gate may skip a run). `override` (the dispatch input) must be one of the candidates.
 */
async function findBackendPublisher({ github, releases, workflowSha, sources, context, override }) {
  for (const run of (await github.runs('backend-release.yml', workflowSha)).sort(newestFirst)) {
    if (
      run.path !== BACKEND_WORKFLOW ||
      run.event !== 'workflow_run' ||
      run.head_branch !== 'main' ||
      run.head_sha !== workflowSha ||
      run.status !== 'completed' ||
      run.conclusion !== 'success' ||
      !matchesRunRepository(run, context) ||
      (override !== undefined && run.id !== override)
    )
      continue;
    const publication = (await github.jobs(run.id)).filter(job => job?.name === 'Publish immutable GHCR image');
    if (publication.length !== 1 || publication[0].conclusion !== 'success') continue;
    const published = await releases();
    for (const sourceSha of sources) {
      try {
        selectPushDeploymentCertificateAsset(published, run, { sourceSha });
        return { run, sourceSha };
      } catch {
        // A candidate outside the approved first-parent prefix has no release authority.
      }
    }
  }
  return null;
}

/** The unexpired Frontend artifact of a successful build. A later production job failure does not revoke the certified archive. */
async function findFrontendArtifact({ github, workflowSha, sources, context, override }) {
  for (const run of (await github.runs('frontend-release.yml', workflowSha)).sort(newestFirst)) {
    if (
      run.path !== FRONTEND_WORKFLOW ||
      run.event !== 'workflow_run' ||
      run.head_branch !== 'main' ||
      run.head_sha !== workflowSha ||
      run.status !== 'completed' ||
      !matchesRunRepository(run, context)
    )
      continue;
    const jobs = await resolveProducerJobAttempts(await github.jobs(run.id), run, github.attemptJobs, ['Build and verify UI assets']);
    const build = jobs.filter(job => job?.name === 'Build and verify UI assets');
    if (build.length !== 1 || build[0].conclusion !== 'success') continue;
    const artifacts = (await github.artifacts(run.id)).sort(newestFirst);
    for (const artifact of artifacts) {
      const identity = parseFrontendArtifactName(artifact.name);
      if (
        !identity ||
        !sources.includes(identity.sourceSha) ||
        identity.attempt > 999_999 ||
        identity.attempt !== build[0].run_attempt ||
        identity.attempt > run.run_attempt ||
        (override !== undefined && artifact.id !== override) ||
        artifact.expired !== false ||
        !/^sha256:[a-f0-9]{64}$/u.test(artifact.digest ?? '') ||
        artifact.workflow_run?.id !== run.id ||
        artifact.workflow_run?.head_sha !== workflowSha
      )
        continue;
      try {
        if (
          selectLatestJobArtifact(artifact.name, 'Build and verify UI assets', artifacts, jobs, {
            runId: run.id,
            sourceSha: workflowSha,
          }).id !== artifact.id
        )
          continue;
        assertArtifactRunRepository(artifact, run);
      } catch {
        continue;
      }
      return { run, artifact, attempt: identity.attempt, sourceSha: identity.sourceSha };
    }
  }
  return null;
}

async function resolveProducer(find, { github, releases, sources, context, override, component, main, git }) {
  // Adding an earlier equivalent source can make an already observed producer eligible.
  // Re-evaluate that same inventory; do not repeat API requests for each added interval.
  const inventory = new Map();
  const cached = (method, ...args) => {
    const key = JSON.stringify([method, ...args]);
    if (!inventory.has(key)) inventory.set(key, github[method](...args));
    return inventory.get(key);
  };
  const lookup = {
    runs: (workflow, sha) => cached('runs', workflow, sha),
    jobs: id => cached('jobs', id),
    artifacts: id => cached('artifacts', id),
    attemptJobs: (id, attempt) => cached('attemptJobs', id, attempt),
  };
  const search = async eligible => {
    for (let index = eligible.length - 1; index >= 0; index -= 1) {
      const workflowSha = eligible[index];
      // A workflow_run can be scheduled after its content was certified. Both SHAs must have current component inputs.
      const producer = await find({ github: lookup, releases, workflowSha, sources: eligible.slice(0, index + 1), context, override });
      if (producer) return { source: producer.sourceSha, producer };
    }
    return null;
  };
  let eligible = sources;
  let result = await search(eligible);
  if (result) return result;
  for (const range of previousEquivalentRanges(component.toLowerCase(), main, sources[0], git)) {
    // A publication of the older source can also have run at a later equivalent main.
    eligible = [...range, ...eligible];
    result = await search(eligible);
    if (result) return result;
  }
  if (override !== undefined)
    fail('PRODUCER_MISMATCH', `${component} の指定 ID ${override} は現行入力に対する保護 main の認定成果物ではない`);
  fail('PRODUCER_NOT_FOUND', await regenerationHint({ github, sources, component, context }));
}

export async function resolveBootstrapSources({ main, git, github, context, backendPublisherRunId, frontendArtifactId }) {
  const sources = componentSourceRanges(main, git);
  let inventory;
  const releases = () => {
    inventory ??= github.releases();
    return inventory;
  };
  const { source: backendSource, producer: backend } = await resolveProducer(findBackendPublisher, {
    github,
    releases,
    sources: sources.backend,
    context,
    override: backendPublisherRunId,
    component: 'Backend',
    main,
    git,
  });
  const { source: frontendSource, producer: frontend } = await resolveProducer(findFrontendArtifact, {
    github,
    sources: sources.frontend,
    context,
    override: frontendArtifactId,
    component: 'Frontend',
    main,
    git,
  });
  assertCertifiedSources({ backendSourceSha: backendSource, frontendSourceSha: frontendSource, main, git });
  return {
    backendSource,
    frontendSource,
    backendPublisherRunId: backend.run.id,
    frontendArtifactId: frontend.artifact.id,
    frontendRunId: frontend.run.id,
    frontendAttempt: frontend.attempt,
    frontendDigest: frontend.artifact.digest.slice('sha256:'.length),
  };
}

/** GitHub read port over Octokit (repository-scoped by `createGitHubOctokit`). */
export function octokitPort(octokit, { owner, repo }) {
  return {
    runs: (workflowId, sha) =>
      paginateActionsInventory(
        octokit,
        octokit.rest.actions.listWorkflowRuns,
        { owner, repo, workflow_id: workflowId, head_sha: sha, branch: 'main' },
        'workflow_runs',
      ),
    jobs: runId =>
      paginateActionsInventory(
        octokit,
        octokit.rest.actions.listJobsForWorkflowRun,
        { owner, repo, run_id: runId, filter: 'latest' },
        'jobs',
      ),
    attemptJobs: (runId, attempt) =>
      paginateActionsInventory(
        octokit,
        octokit.rest.actions.listJobsForWorkflowRunAttempt,
        { owner, repo, run_id: runId, attempt_number: attempt },
        'jobs',
      ),
    artifacts: runId =>
      paginateActionsInventory(octokit, octokit.rest.actions.listWorkflowRunArtifacts, { owner, repo, run_id: runId }, 'artifacts'),
    releases: () => paginateGitHubArray(octokit, octokit.rest.repos.listReleases, { owner, repo }),
  };
}

const optionalId = value => {
  if (value === undefined || value === '') return undefined;
  assert.match(value, /^[1-9][0-9]{0,15}$/u, 'The override must be a positive ID');
  return Number(value);
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { 'main-sha': { type: 'string' }, 'backend-publisher-run-id': { type: 'string' }, 'frontend-artifact-id': { type: 'string' } },
    strict: true,
  });
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.match(values['main-sha'] ?? '', SHA1, '--main-sha is required');
  assert.equal(git('rev-parse', 'HEAD').trim(), values['main-sha'], 'The checkout is not the release main');
  const context = actionsRepository();
  const github = octokitPort(createGitHubOctokit({ token: process.env.GH_TOKEN }), context);
  try {
    const result = await resolveBootstrapSources({
      main: values['main-sha'],
      git,
      github,
      context,
      backendPublisherRunId: optionalId(values['backend-publisher-run-id']),
      frontendArtifactId: optionalId(values['frontend-artifact-id']),
    });
    const lines = Object.entries({
      'backend-source': result.backendSource,
      'frontend-source': result.frontendSource,
      'backend-publisher-run-id': result.backendPublisherRunId,
      'frontend-artifact-id': result.frontendArtifactId,
      'frontend-run-id': result.frontendRunId,
      'frontend-attempt': result.frontendAttempt,
      'frontend-digest': result.frontendDigest,
    })
      .map(([key, value]) => `${key}=${value}\n`)
      .join('');
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
    process.stdout.write(lines);
  } catch (error) {
    process.stderr.write(`${error instanceof SourceResolutionError ? `[${error.code}] ` : ''}${error.message}\n`);
    process.exitCode = 1;
  }
}
