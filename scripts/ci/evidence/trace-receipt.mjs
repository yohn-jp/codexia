import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateActionsInventory } from '../../github/paginate-actions.mjs';
import { deploymentRepository } from '../../github/repository.mjs';
import { downloadArtifact } from '../../github/transfer.mjs';
import { summarizeBrowserCoverage } from '../browser/shards.mjs';
import { BROWSER_SHARDS, VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { resolveProducerJobAttempts, selectLatestJobArtifact } from './artifact-selection.mjs';
import { assertTraceArtifact, readBrowserArtifact, readTraceArtifact } from './download-artifacts.mjs';
import { normalizeVerificationJobs } from './job-name.mjs';

const workflow = '.github/workflows/verify.yml';
const producerName = 'types-trace';
const artifactName = 'ci-evidence-types-trace';
const task = 'requirements-trace';

function latestTraceVerifyRun(runs, { sourceSha, repositoryId, event }) {
  const matches = runs.filter(
    run =>
      run.event === event &&
      run.path === workflow &&
      run.head_sha === sourceSha &&
      run.repository?.id === repositoryId &&
      run.head_repository?.id === repositoryId &&
      (event === 'pull_request' || run.head_branch === 'main'),
  );
  const newest = matches.toSorted((a, b) => b.run_number - a.run_number)[0];
  if (!newest) return null;
  assert.ok(
    Number.isSafeInteger(newest.id) &&
      newest.id > 0 &&
      Number.isSafeInteger(newest.run_number) &&
      newest.run_number > 0 &&
      Number.isSafeInteger(newest.run_attempt) &&
      newest.run_attempt > 0,
    'Invalid Verify run identity',
  );
  assert.equal(matches.filter(run => run.run_number === newest.run_number).length, 1, 'Ambiguous Verify run identity');
  return newest;
}

export function selectTraceVerifyRun(runs, expected) {
  return latestTraceVerifyRun(runs, expected);
}

function assertObservedProducer(producer, run, expectedName) {
  assert.ok(
    producer?.name === expectedName &&
      producer.head_sha === run.head_sha &&
      String(producer.run_id) === String(run.id) &&
      producer.status === 'completed' &&
      producer.conclusion === 'success' &&
      Number.isSafeInteger(producer.run_attempt) &&
      producer.run_attempt > 0 &&
      producer.run_attempt <= run.run_attempt,
    'Verify producer did not complete successfully for this source',
  );
}

export function snapshotVerifyRun(run, sourceSha, observedAt) {
  return run
    ? {
        sourceSha,
        observedAt,
        status: run.status,
        conclusion: run.conclusion ?? null,
        runId: String(run.id),
        attempt: run.run_attempt,
        runUrl: `https://github.com/yohn-jp/codexia/actions/runs/${run.id}`,
      }
    : { sourceSha, observedAt, status: 'NOT_FOUND', conclusion: null };
}

function assertArtifactRepository(artifact, repositoryId) {
  assert.equal(artifact.workflow_run?.repository_id, repositoryId, 'Trace artifact repository mismatch');
  assert.equal(artifact.workflow_run?.head_repository_id, repositoryId, 'Trace artifact source repository mismatch');
}

export function summarizeObservedTrace({ expected, run, producer, selected, group, trace }) {
  assert.equal(selectTraceVerifyRun([run], expected), run, 'Verify run source mismatch');
  assertObservedProducer(producer, run, producerName);
  assertArtifactRepository(selected, expected.repositoryId);
  assert.equal(group.workflowAttempt, producer.run_attempt, 'Wrong trace producer attempt');
  assert.deepEqual(
    group.results?.map(({ task, status }) => ({ task, status })),
    [{ task, status: 'passed' }],
    'Verify did not execute the trace task successfully',
  );
  const { sourceSha, repository } = expected;
  const runId = String(run.id);
  assert.equal(String(selected.workflow_run.id), runId, 'Trace artifact belongs to another run');
  assert.equal(selected.workflow_run.head_sha, sourceSha, 'Trace artifact source SHA mismatch');
  assertTraceArtifact(trace, group, { sourceSha, runId }, repository);
  assert.ok(Number.isSafeInteger(selected.id) && selected.id > 0, 'Invalid trace artifact ID');
  assert.match(selected.digest, /^sha256:[a-f0-9]{64}$/u, 'Invalid trace artifact digest');
  const passedCaseIds = trace.caseExecutions
    .filter(item => item.result === 'PASSED')
    .map(item => item.testId)
    .sort();
  assert.ok(
    passedCaseIds.every(id => /^TEST-(?:[A-Z0-9]+-)+\d{3}$/u.test(id)),
    'Invalid observed case identifier',
  );
  return {
    status: 'OBSERVED',
    sourceSha,
    repository,
    runId,
    attempt: producer.run_attempt,
    job: group.workflowJob,
    task,
    runUrl: trace.execution.runUrl,
    artifactId: selected.id,
    artifactDigest: selected.digest,
    passedCaseIds,
  };
}

export function summarizeObservedBrowser({ expected, run, producer, selected, group, reports, cases }) {
  assert.equal(selectTraceVerifyRun([run], expected), run, 'Verify run source mismatch');
  assertObservedProducer(producer, run, producer.name);
  assertArtifactRepository(selected, expected.repositoryId);
  assert.equal(selected.workflow_run.id, run.id, 'Browser artifact belongs to another run');
  assert.equal(selected.workflow_run.head_sha, expected.sourceSha, 'Browser artifact source mismatch');
  assert.ok(Number.isSafeInteger(selected.id) && selected.id > 0, 'Invalid browser artifact ID');
  assert.match(selected.digest, /^sha256:[a-f0-9]{64}$/u, 'Invalid browser artifact digest');
  assert.equal(group.group, producer.name, 'Browser evidence group mismatch');
  assert.equal(group.workflowJob, 'browser', 'Unexpected browser workflow job');
  assert.equal(group.workflowAttempt, producer.run_attempt, 'Wrong browser producer attempt');
  assert.equal(group.workflowRunId, run.id, 'Browser evidence run mismatch');
  assert.equal(group.sha, expected.sourceSha, 'Browser evidence source mismatch');
  const allowed = VERIFICATION_GROUPS[group.group] ?? [];
  return reports.flatMap(report => {
    assert.equal(report.sourceSha, expected.sourceSha, 'Browser coverage source mismatch');
    assert.equal(report.schemaVersion, 1, 'Unknown browser coverage schema');
    const task = `browser-${report.profile}-${report.shard}`;
    assert.ok(
      allowed.includes(task) && group.results.some(item => item.task === task && item.status === 'passed'),
      'Browser coverage did not come from an executed browser task',
    );
    const shard = BROWSER_SHARDS.find(item => item.id === report.shard);
    assert.equal(report.project, shard.project, 'Browser coverage project mismatch');
    assert.equal(report.file, shard.file, 'Browser coverage file mismatch');
    assert.equal(report.outcome, 'PASS', 'Browser coverage did not pass');
    assert.equal(report.runStatus, 'passed', 'Browser run did not pass');
    const observations = report.tests;
    const counts = summarizeBrowserCoverage({ expected: report.expected, outcomes: observations.map(item => item.outcome) });
    for (const [key, value] of Object.entries(counts)) assert.equal(report[key], value, `Browser coverage ${key} count mismatch`);
    assert.ok(
      counts.failed === 0 && counts.notRun === 0 && counts.executed > 0,
      'Browser coverage must execute all non-skipped cases successfully',
    );
    const file = `tests/e2e/${shard.file}`;
    assert.ok(
      observations.every(item => item.file === file),
      'Browser observations include a foreign file',
    );
    const passedCaseIds = cases
      .filter(item => {
        const source = item.sourceRefs?.[0];
        if (item.result !== 'NOT_RUN' || source?.path !== file || !Number.isInteger(source.line) || !item.name) return false;
        const matches = observations.filter(
          observation =>
            observation.line === source.line && (observation.title === item.name || observation.title?.endsWith(` › ${item.name}`)),
        );
        return (
          matches.length === 1 &&
          matches[0].outcome === 'expected' &&
          matches[0].attempts?.length === 1 &&
          matches[0].attempts[0].status === 'passed'
        );
      })
      .map(item => item.testId)
      .sort();
    return passedCaseIds.length
      ? [
          {
            job: producer.name,
            task,
            profile: report.profile,
            project: report.project,
            attempt: producer.run_attempt,
            artifactId: selected.id,
            artifactDigest: selected.digest,
            passedCaseIds,
          },
        ]
      : [];
  });
}

export async function observeReceipt(
  expected,
  { readRuns, readJobs, readArtifacts, readAttemptJobs, readTrace, readBrowser },
  cases,
  observedAt = new Date().toISOString(),
) {
  const run = selectTraceVerifyRun(await readRuns(), expected);
  const verifyObservation = snapshotVerifyRun(run, expected.sourceSha, observedAt);
  const empty = { status: 'NOT_AVAILABLE', sourceSha: expected.sourceSha, verifyObservation };
  if (!run) return empty;
  let latestJobs, artifacts;
  try {
    [latestJobs, artifacts] = await Promise.all([readJobs(run.id), readArtifacts(run.id)]);
  } catch (error) {
    console.error('Verify producer inventory unavailable:', error.message);
    return empty;
  }
  const browserNames = Object.keys(VERIFICATION_GROUPS).filter(name => name.startsWith('browser-'));
  const names = [producerName, ...browserNames];
  let normalized;
  try {
    normalized = normalizeVerificationJobs(latestJobs);
  } catch (error) {
    console.error('Verify producer inventory invalid:', error.message);
    return empty;
  }
  // An absent, pending, skipped or failed producer does not delay or invalidate other observations.
  const candidates = normalized.filter(job => names.includes(job.name) && job.status === 'completed' && job.conclusion === 'success');
  const identity = { runId: String(run.id), sourceSha: expected.sourceSha };
  const observations = await Promise.all(
    candidates.map(async candidate => {
      try {
        const jobs = await resolveProducerJobAttempts(normalized, run, readAttemptJobs, [candidate.name]);
        const producer = jobs.find(job => job.name === candidate.name);
        const selected = selectLatestJobArtifact(
          candidate.name === producerName ? artifactName : `ci-evidence-${candidate.name}`,
          candidate.name,
          artifacts,
          jobs,
          identity,
        );
        assertArtifactRepository(selected, expected.repositoryId);
        if (candidate.name === producerName) {
          const { group, trace } = await readTrace(selected);
          return { trace: summarizeObservedTrace({ expected, run, producer, selected, group, trace }) };
        }
        const { group, reports } = await readBrowser(selected, candidate.name);
        return { browser: summarizeObservedBrowser({ expected, run, producer, selected, group, reports, cases }) };
      } catch (error) {
        console.error(`Case evidence unavailable for ${candidate.name}:`, error.message);
        return {};
      }
    }),
  );
  return {
    ...(observations.find(item => item.trace)?.trace ?? empty),
    verifyObservation,
    productBrowser: observations.flatMap(item => item.browser ?? []),
  };
}

async function readReceipt(expected, token, cases) {
  const { repository, repositoryId, sourceSha, event } = expected;
  const github = createGitHubOctokit({ token, repository, repositoryId });
  const [owner, repo] = repository.split('/');
  const target = { owner, repo };
  const actions = github.rest.actions;
  return observeReceipt(
    expected,
    {
      readRuns: () =>
        paginateActionsInventory(
          github,
          actions.listWorkflowRuns,
          { ...target, workflow_id: 'verify.yml', head_sha: sourceSha, event },
          'workflow_runs',
        ),
      readJobs: run_id => paginateActionsInventory(github, actions.listJobsForWorkflowRun, { ...target, run_id, filter: 'latest' }, 'jobs'),
      readArtifacts: run_id => paginateActionsInventory(github, actions.listWorkflowRunArtifacts, { ...target, run_id }, 'artifacts'),
      readAttemptJobs: (run_id, attempt_number) =>
        paginateActionsInventory(github, actions.listJobsForWorkflowRunAttempt, { ...target, run_id, attempt_number }, 'jobs'),
      readTrace: async artifact => readTraceArtifact(await downloadArtifact(artifact, repository, token)),
      readBrowser: async (artifact, name) => readBrowserArtifact(await downloadArtifact(artifact, repository, token), name),
    },
    cases,
  );
}

async function main() {
  const [sourceSha, event, output, reportPath, ...extra] = process.argv.slice(2);
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: id } = process.env;
  const repositoryId = Number(id);
  assert.match(sourceSha ?? '', /^[a-f0-9]{40}$/u);
  assert.ok(
    ['push', 'pull_request', 'workflow_dispatch'].includes(event) && output && reportPath && extra.length === 0,
    'Usage: trace-receipt.mjs SHA EVENT OUTPUT LOCAL_TRACE_REPORT',
  );
  deploymentRepository(repository);
  assert.ok(Number.isSafeInteger(repositoryId) && repositoryId > 0, 'Missing repository ID');
  assert.ok(token, 'GitHub Actions read token is required');
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(report.source?.sourceSha, sourceSha, 'Local case inventory source mismatch');
  assert.ok(Array.isArray(report.caseExecutions), 'Local case inventory is missing');
  const receipt = await readReceipt({ sourceSha, event, repository, repositoryId }, token, report.caseExecutions).catch(error => {
    console.error('Verify trace artifact was not authenticated:', error.message);
    return {
      status: 'NOT_AVAILABLE',
      sourceSha,
      verifyObservation: { sourceSha, observedAt: new Date().toISOString(), status: 'UNAVAILABLE', conclusion: null },
    };
  });
  await writeFile(output, `${JSON.stringify(receipt)}\n`, { flag: 'wx' });
  console.log(
    receipt.status === 'OBSERVED'
      ? `Verify trace receipt observed: run ${receipt.runId}, producer attempt ${receipt.attempt}, artifact ${receipt.artifactId}, ${receipt.passedCaseIds.length} passing trace cases, ${(receipt.productBrowser ?? []).reduce((total, browser) => total + browser.passedCaseIds.length, 0)} passing browser case observations.`
      : 'No observed Verify trace receipt is available for this source.',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
