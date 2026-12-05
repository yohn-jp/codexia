#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionsRepository, assertArtifactRunRepository, matchesRunRepository } from '../../github/repository.mjs';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateActionsInventory } from '../../github/paginate-actions.mjs';
import { COVERAGE_SOURCE_PATTERNS, COVERAGE_EXCLUDE_PATTERNS, c8ReporterEnvironment,
  assertCompleteCoveragePlan, assertCoverageRunIdentity, assertCoverageShardManifest, assertFirstCoverageAttempt,
  selectCoverageShardArtifacts, sha256 } from './coverage-contract.mjs';
import { planDigest, validateVerificationPlan } from '../impact/plan.mjs';
import { assertTaskProducerInventory } from '../evidence/input-proof.mjs';
import { normalizeVerificationJobs } from '../evidence/job-name.mjs';
import { selectLatestPlanArtifact } from '../evidence/artifact-selection.mjs';
import { downloadArtifact, readArtifactFiles } from '../evidence/download-artifacts.mjs';
import { MAX_ASSET_ARCHIVE } from '../evidence/artifact-zip.mjs';
import { validateLcov } from './lcov.mjs';
import { remapRuntimeUrls } from './v8.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MAX_ARCHIVE_BYTES = MAX_ASSET_ARCHIVE;

function assertCanonicalPlan(actual, expected) {
  const canonical = ({ coverageReuse: _coverageReuse, mergedTaskReuse: _mergedTaskReuse, ...plan }) => plan;
  assert.deepEqual(canonical(validateVerificationPlan(actual)), canonical(validateVerificationPlan(expected)),
    'Plan artifact does not match the verified plan output');
}

async function readJsonArtifact(artifact, repository, token, request = fetch, { raw = false } = {}) {
  const bytes = await downloadArtifact(artifact, repository, token, request,
    raw ? { maxArchive: MAX_ARCHIVE_BYTES, downloadTimeoutMs: 120_000 } : {});
  return readArtifactFiles(bytes);
}

async function collectCoverage({ env = process.env, request = fetch } = {}) {
  const expectedSha = env.CODEXIA_EXPECTED_SHA;
  assert.match(expectedSha ?? '', /^[a-f0-9]{40}$/u, 'Expected PR head SHA is invalid');
  assert.ok(env.GH_TOKEN, 'GitHub read token is required');
  assert.match(env.GITHUB_RUN_ID ?? '', /^\d+$/u, 'Workflow run ID is invalid');
  assertFirstCoverageAttempt(env.GITHUB_RUN_ATTEMPT);
  assert.equal(env.GITHUB_EVENT_NAME, 'pull_request', 'Coverage is PR-only');
  assert.ok(env.GITHUB_WORKSPACE && path.isAbsolute(env.GITHUB_WORKSPACE), 'GitHub workspace is required');
  assert.ok(env.CODEXIA_PLAN_JSON, 'Verified plan output is required');
  const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  assert.equal(event.pull_request?.head?.sha, expectedSha, 'PR event head SHA mismatch');
  assert.equal(event.pull_request?.head?.repo?.full_name, env.GITHUB_REPOSITORY, 'Fork PRs cannot upload coverage');
  assert.equal(String(event.pull_request?.number), env.GITHUB_PR_NUMBER, 'PR number mismatch');
  const { plan, digest } = assertCompleteCoveragePlan(JSON.parse(env.CODEXIA_PLAN_JSON), {
    event: env.GITHUB_EVENT_NAME, expectedSha,
  });
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(), expectedSha,
    'Coverage collector checkout does not match exact PR head');
  const context = actionsRepository(env);
  assert.equal(context.repository, env.GITHUB_REPOSITORY, 'Coverage repository identity mismatch');
  const github = createGitHubOctokit({ token: env.GH_TOKEN, repository: context.repository, fetchImpl: request });
  const { owner, repo } = context;
  const runId = Number(env.GITHUB_RUN_ID);
  const run = (await github.rest.actions.getWorkflowRun({ owner, repo, run_id: runId })).data;
  assertCoverageRunIdentity(run, { runId, sourceSha: expectedSha });
  assert.ok(matchesRunRepository(run, context), 'Coverage must come from a same-repository PR run');
  assert.equal(run.run_attempt, 1, 'Coverage producer run is a retry');

  const [artifacts, rawJobs] = await Promise.all([
    paginateActionsInventory(github, github.rest.actions.listWorkflowRunArtifacts, { owner, repo, run_id: runId }, 'artifacts'),
    paginateActionsInventory(github, github.rest.actions.listJobsForWorkflowRun, { owner, repo, run_id: runId, filter: 'latest' }, 'jobs'),
  ]);
  const jobs = normalizeVerificationJobs(rawJobs);
  const identity = { runId: String(runId), sourceSha: expectedSha };
  const planArtifact = selectLatestPlanArtifact(artifacts, jobs, identity);
  const shardArtifacts = selectCoverageShardArtifacts(artifacts, jobs, identity);
  assertArtifactRunRepository(planArtifact, run);
  const planFiles = await readJsonArtifact(planArtifact, context.repository, env.GH_TOKEN, request);
  assert.deepEqual([...planFiles.keys()], ['ci-plan.json'], 'Plan artifact contains unexpected files');
  const artifactPlan = JSON.parse(planFiles.get('ci-plan.json').toString('utf8'));
  assertCanonicalPlan(artifactPlan, plan);

  const mergeDirectory = path.join(env.RUNNER_TEMP, 'repowise-coverage', 'v8');
  const reportDirectory = path.join(env.RUNNER_TEMP, 'repowise-coverage', 'report');
  await mkdir(mergeDirectory, { recursive: true });
  await mkdir(reportDirectory, { recursive: true });
  let retainedScriptCount = 0;
  for (const { group, coverageArtifact, evidenceArtifact } of shardArtifacts) {
    assertArtifactRunRepository(coverageArtifact, run);
    assertArtifactRunRepository(evidenceArtifact, run);
    const [rawFiles, evidenceFiles] = await Promise.all([
      readJsonArtifact(coverageArtifact, context.repository, env.GH_TOKEN, request, { raw: true }),
      readJsonArtifact(evidenceArtifact, context.repository, env.GH_TOKEN, request),
    ]);
    assert.ok(rawFiles.has('manifest.json'), `${group} coverage shard manifest is missing`);
    assert.deepEqual([...evidenceFiles.keys()], ['report.json'], `${group} certification artifact has unexpected responsibility`);
    const report = JSON.parse(evidenceFiles.get('report.json').toString('utf8'));
    assertTaskProducerInventory({ plan, report, inventory: report.producerInventory });
    assert.equal(report.workflowRunId, runId, `${group} execution report run mismatch`);
    assert.equal(report.workflowAttempt, 1, `${group} execution report attempt mismatch`);
    assert.equal(report.workflowJob, 'unit', `${group} execution report job mismatch`);
    assert.ok(report.results.every(item => item.status === 'passed'), `${group} execution report is incomplete`);
    const manifest = JSON.parse(rawFiles.get('manifest.json').toString('utf8'));
    const expectedFiles = assertCoverageShardManifest(manifest, { plan, digest, runId, attempt: 1, group });
    assert.equal(sha256(Buffer.from(JSON.stringify(report))), manifest.reportDigest, `${group} report digest mismatch`);
    const archiveRawPaths = [...rawFiles.keys()].filter(name => name !== 'manifest.json').sort();
    assert.deepEqual(archiveRawPaths, [...expectedFiles].sort(), `${group} V8 file inventory is incomplete`);
    assert.ok(archiveRawPaths.length > 0, `${group} coverage shard has no V8 data`);
    for (const [name, bytes] of rawFiles) {
      if (name === 'manifest.json') continue;
      const entry = manifest.rawFiles.find(file => file.path === name);
      assert.equal(bytes.length, entry.bytes, `${group}/${name} byte size mismatch`);
      assert.equal(sha256(bytes), entry.sha256, `${group}/${name} digest mismatch`);
      const parsed = JSON.parse(bytes.toString('utf8'));
      assert.ok(Array.isArray(parsed.result) && parsed.result.length === entry.scripts, `${group}/${name} script count mismatch`);
      const kept = remapRuntimeUrls(parsed, manifest.workspace, env.GITHUB_WORKSPACE);
      retainedScriptCount += kept;
      assert.ok(kept > 0, `${group} V8 shard has no files inside the configured source scope`);
      const output = path.join(mergeDirectory, `coverage-${group}-${name.slice('coverage-'.length)}`);
      await writeFile(output, `${JSON.stringify(parsed)}\n`, { flag: 'wx', mode: 0o600 });
    }
  }
  assert.ok(retainedScriptCount > 0, 'No Node V8 data matched the coverage source scope');

  const reporter = path.resolve(ROOT, 'scripts/ci/repowise-coverage/node_modules/c8/bin/c8.js');
  const args = ['report', '--all', '--clean=false', '--temp-directory', mergeDirectory,
    '--reports-dir', reportDirectory, '--reporter', 'lcov', '--src', '.'];
  for (const pattern of COVERAGE_SOURCE_PATTERNS) args.push('--include', pattern);
  for (const pattern of COVERAGE_EXCLUDE_PATTERNS) args.push('--exclude', pattern);
  for (const extension of ['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx']) args.push('--extension', extension);
  execFileSync(process.execPath, [reporter, ...args], { cwd: ROOT, stdio: 'inherit', env: c8ReporterEnvironment(env) });
  const lcovPath = path.join(reportDirectory, 'lcov.info');
  const { report, summary } = validateLcov(await readFile(lcovPath), ROOT);
  await writeFile(lcovPath, report, { mode: 0o600 });
  console.log(`Repowise advisory Node line coverage ready: ${summary.files} source files, ${summary.lines} line records, ${summary.bytes} report bytes.`);
  return { lcovPath, summary };
}

export { collectCoverage, validateLcov, remapRuntimeUrls };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await collectCoverage();
}
