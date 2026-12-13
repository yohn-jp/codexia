#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertCertifiedSources } from '../../deployment/engine/admission.mjs';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateActionsInventory } from '../../github/paginate-actions.mjs';
import { actionsRepository, assertArtifactRunRepository, matchesRunRepository } from '../../github/repository.mjs';
import { componentReleaseAffected } from '../components/impact.mjs';

/**
 * Which certified Backend and Frontend a Bootstrap Release of the protected `main` describes, without any production Access,
 * Environment, SSH or running Backend and without a manual run/artifact ID.
 *
 * Component publication is change-impact driven: a main that only advanced docs or CI has no new certification of its own.
 * The admitted source of a component is therefore the newest first-parent commit of main that changed that component's inputs
 * (`deploy/release-impact-paths.json`): by construction its inputs are unchanged up to main, which is exactly what
 * `assertCertifiedSources` requires of the consumer. The existing certified producers (backend-release.yml, frontend-release.yml)
 * are looked up for those sources; nothing is built or certified here, and the existing verification (certificate artifact digest,
 * OCI identity, Verify provenance) still runs afterwards on what is found.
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
const FRONTEND_ARTIFACT = sha => new RegExp(`^codexia-frontend-${sha}-attempt-([1-9][0-9]{0,5})$`, 'u');

/** Newest first-parent commit of `main` whose own change touches the component's release inputs, or null. */
export function newestComponentSource(component, main, git) {
  assert.match(main ?? '', SHA1, 'The release main is invalid');
  for (const commit of git('rev-list', '--first-parent', main).trim().split('\n').filter(Boolean)) {
    const files = git(
      'diff-tree',
      '--root',
      '--diff-merges=first-parent',
      '--no-commit-id',
      '--name-only',
      '--no-renames',
      '-r',
      '-z',
      commit,
      '--',
    )
      .split('\0')
      .filter(Boolean);
    if (files.length > 0 && componentReleaseAffected(component, files)) return commit;
  }
  return null;
}

export function selectComponentSources({ main, git }) {
  const backendSource = newestComponentSource('backend', main, git);
  const frontendSource = newestComponentSource('frontend', main, git);
  if (!backendSource || !frontendSource) fail('SOURCE_NOT_FOUND', 'main の履歴に Backend または Frontend の入力変更がない');
  // The same rule the consumer applies at admission.
  assertCertifiedSources({ backendSourceSha: backendSource, frontendSourceSha: frontendSource, main, git });
  return { backendSource, frontendSource };
}

const newestFirst = (a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0) || b.id - a.id;

async function regenerationHint({ github, source, component }) {
  const verify = (await github.runs('verify.yml', source))
    .filter(run => run.path === VERIFY_WORKFLOW && run.event === 'push' && run.head_branch === 'main' && run.conclusion === 'success')
    .sort(newestFirst)[0];
  return verify
    ? `${component} source ${source} の認定成果物が存在しない（期限切れまたは未生成）。そのsourceのVerify run ${verify.id} を再実行する（gh run rerun ${verify.id}）と既存の release workflow が同じsourceの成果物を再生成する。完了後にこの workflow を再実行`
    : `${component} source ${source} の成功した main push Verify run が見つからない。mainのVerifyを成功させてから再実行`;
}

/**
 * The successful backend-release.yml publication of the Backend source. A run whose publication job did not succeed is not a
 * candidate (the change-impact gate may skip a run). `override` (the dispatch input) must be one of the candidates.
 */
export async function resolveBackendPublisher({ github, source, context, override }) {
  const candidates = [];
  for (const run of (await github.runs('backend-release.yml', source)).sort(newestFirst)) {
    if (
      run.path !== BACKEND_WORKFLOW ||
      run.event !== 'workflow_run' ||
      run.head_branch !== 'main' ||
      run.head_sha !== source ||
      run.status !== 'completed' ||
      run.conclusion !== 'success' ||
      !matchesRunRepository(run, context)
    )
      continue;
    const publication = (await github.jobs(run.id)).filter(job => job?.name === 'Publish immutable GHCR image');
    if (publication.length === 1 && publication[0].conclusion === 'success') candidates.push(run);
  }
  if (override !== undefined) {
    const chosen = candidates.find(run => run.id === override);
    if (!chosen) fail('PRODUCER_MISMATCH', `指定の Backend publisher run ${override} は source ${source} の成功した公開 run ではない`);
    return chosen;
  }
  if (candidates.length === 0) fail('PRODUCER_NOT_FOUND', await regenerationHint({ github, source, component: 'Backend' }));
  return candidates[0];
}

/** The unexpired Frontend artifact of a successful frontend-release.yml build at the Frontend source. */
export async function resolveFrontendArtifact({ github, source, context, override }) {
  const pattern = FRONTEND_ARTIFACT(source);
  const candidates = [];
  for (const run of (await github.runs('frontend-release.yml', source)).sort(newestFirst)) {
    if (
      run.path !== FRONTEND_WORKFLOW ||
      run.event !== 'workflow_run' ||
      run.head_branch !== 'main' ||
      run.head_sha !== source ||
      run.status !== 'completed' ||
      run.conclusion !== 'success' ||
      !matchesRunRepository(run, context)
    )
      continue;
    const build = (await github.jobs(run.id)).filter(job => job?.name === 'Build and verify UI assets');
    if (build.length !== 1 || build[0].conclusion !== 'success') continue;
    for (const artifact of (await github.artifacts(run.id)).sort(newestFirst)) {
      const match = pattern.exec(artifact.name ?? '');
      if (
        !match ||
        artifact.expired !== false ||
        !/^sha256:[a-f0-9]{64}$/u.test(artifact.digest ?? '') ||
        artifact.workflow_run?.id !== run.id ||
        artifact.workflow_run?.head_sha !== source
      )
        continue;
      try {
        assertArtifactRunRepository(artifact, run);
      } catch {
        continue;
      }
      candidates.push({ run, artifact, attempt: Number(match[1]) });
    }
  }
  if (override !== undefined) {
    const chosen = candidates.find(item => item.artifact.id === override);
    if (!chosen)
      fail('PRODUCER_MISMATCH', `指定の Frontend artifact ${override} は Frontend source ${source} の期限内の認定 artifact ではない`);
    return chosen;
  }
  if (candidates.length === 0) fail('PRODUCER_NOT_FOUND', await regenerationHint({ github, source, context, component: 'Frontend' }));
  return candidates[0];
}

export async function resolveBootstrapSources({ main, git, github, context, backendPublisherRunId, frontendArtifactId }) {
  const { backendSource, frontendSource } = selectComponentSources({ main, git });
  const backend = await resolveBackendPublisher({ github, source: backendSource, context, override: backendPublisherRunId });
  const frontend = await resolveFrontendArtifact({ github, source: frontendSource, context, override: frontendArtifactId });
  return {
    backendSource,
    frontendSource,
    backendPublisherRunId: backend.id,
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
    artifacts: runId =>
      paginateActionsInventory(octokit, octokit.rest.actions.listWorkflowRunArtifacts, { owner, repo, run_id: runId }, 'artifacts'),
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
