import assert from 'node:assert/strict';
import test from 'node:test';
import { selectTraceVerifyRun, summarizeObservedBrowser, summarizeObservedTrace, observeReceipt } from './trace-receipt.mjs';

const sourceSha = 'a'.repeat(40);
const repository = 'yohn-jp/codexia';
const expected = { sourceSha, repository, repositoryId: 81, event: 'pull_request' };
const run = {
  id: 21, run_number: 12, run_attempt: 2, head_sha: sourceSha, path: '.github/workflows/verify.yml',
  status: 'completed', conclusion: 'success', event: expected.event, repository: { id: 81 }, head_repository: { id: 81 },
};
const job = {
  name: 'certification', head_sha: sourceSha, run_id: 21, run_attempt: 2, status: 'completed', conclusion: 'success',
  steps: [{ name: 'Certify every required exact-source matrix element', status: 'completed', conclusion: 'success' }],
};
const selected = {
  id: 98, digest: 'sha256:' + 'b'.repeat(64), workflow_run: { id: run.id, head_sha: sourceSha, repository_id: 81, head_repository_id: 81 },
};
const inputs = {
  run, expected, selected, producer: { ...job, name: 'types-trace', run_attempt: 1 },
  group: { group: 'types-trace', sha: sourceSha, workflowRunId: run.id, workflowAttempt: 1, workflowJob: 'types',
    results: [{ task: 'requirements-trace', status: 'passed' }] },
  trace: {
    source: { sourceSha, worktreeClean: true },
    execution: { status: 'IN_PROGRESS', repository, sourceSha, runId: '21', runAttempt: 1, job: 'types',
      task: 'requirements-trace', runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/21' },
    requiredCaseIds: ['TEST-TRC-01-001'],
    caseExecutions: [{ testId: 'TEST-TRC-01-001', result: 'PASSED' }, { testId: 'TEST-UI-002-001', result: 'NOT_RUN' }],
    obligationTrace: { rows: [] },
  },
};

test('selects the latest exact source Verify run regardless of completion', () => {
  assert.equal(selectTraceVerifyRun([run], expected), run);
  assert.equal(selectTraceVerifyRun([{ ...run, head_sha: 'b'.repeat(40) }], expected), null);
  assert.equal(selectTraceVerifyRun([{ ...run, head_repository: { id: 91 } }], expected), null);
  assert.equal(selectTraceVerifyRun([{ ...run, path: '.github/workflows/repository-audit.yml' }], expected), null);
  assert.equal(selectTraceVerifyRun([run, { ...run, id: 22, run_number: 13, status: 'in_progress', conclusion: null }], expected).id, 22);
});

test('exports the observed trace artifact identity and the cases observed in its producer attempt', () => {
  assert.deepEqual(summarizeObservedTrace(inputs), {
    status: 'OBSERVED', sourceSha, repository, runId: '21', attempt: 1, job: 'types', task: 'requirements-trace',
    runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/21', artifactId: 98, artifactDigest: selected.digest,
    passedCaseIds: ['TEST-TRC-01-001'],
  });
});

test('[TEST-TRC-05-004] rejects foreign artifacts, stale source, failed producer, mismatched attempts and skipped required cases', () => {
  const foreign = { ...selected, workflow_run: { ...selected.workflow_run, repository_id: 99 } };
  assert.throws(() => summarizeObservedTrace({ ...inputs, selected: foreign }), /artifact repository/iu);
  const wrongRun = { ...selected, workflow_run: { ...selected.workflow_run, id: run.id + 1 } };
  assert.throws(() => summarizeObservedTrace({ ...inputs, selected: wrongRun }), /another run/iu);
  const skippedTask = { ...inputs.group, results: [{ task: 'requirements-trace', status: 'skipped' }] };
  assert.throws(() => summarizeObservedTrace({ ...inputs, group: skippedTask }), /did not execute/iu);
  assert.throws(() => summarizeObservedTrace({ ...inputs, trace: { ...inputs.trace, source: { sourceSha: 'b'.repeat(40) } } }), /trace report source/iu);
  assert.throws(() => summarizeObservedTrace({ ...inputs, producer: { ...inputs.producer, conclusion: 'failure' } }), /did not complete/iu);
  assert.throws(() => summarizeObservedTrace({ ...inputs, producer: { ...inputs.producer, run_attempt: 2 } }), /producer attempt/iu);
  const trace = { ...inputs.trace, caseExecutions: [{ testId: 'TEST-TRC-01-001', result: 'SKIPPED' }] };
  assert.throws(() => summarizeObservedTrace({ ...inputs, trace }), /required trace case/iu);
});

test('snapshot reads once and never waits for a running or failed Verify; no fallback', async () => {
  for (const state of [{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'failure' }]) {
    let reads = 0;
    const latest = { ...run, ...state, id: 22, run_number: 13 };
    const result = await observeReceipt(expected, {
      readRuns: async () => { reads++; return [run, latest]; },
      readJobs: async () => [], readArtifacts: async () => [],
    }, [], '2026-11-29T05:00:00Z');
    assert.equal(reads, 1);
    assert.equal(result.status, 'NOT_AVAILABLE');
    assert.equal(result.verifyObservation.runId, '22');
    assert.equal(result.verifyObservation.status, state.status);
    assert.equal(result.verifyObservation.conclusion, state.conclusion);
  }
});

test('successful producer evidence is independent of overall failure or progress', () => {
  for (const state of [{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'failure' }]) {
    assert.equal(summarizeObservedTrace({ ...inputs, run: { ...run, ...state } }).status, 'OBSERVED');
  }
});

test('admits only passing browser observations matching the exact source registration', () => {
  const file = 'tests/e2e/ui-v1.acceptance.spec.ts';
  const testId = 'TEST-UI-001-001';
  const name = '[TEST-UI-001-001] opens Desktop';
  const browserTask = 'browser-core-ui-v1';
  const browserGroup = {
    group: browserTask, sha: sourceSha, workflowRunId: run.id, workflowAttempt: 1, workflowJob: 'browser',
    results: [{ task: browserTask, status: 'passed' }],
  };
  const observation = { file, line: 42, title: `ui-v1.acceptance.spec.ts › ${name}`, outcome: 'expected', attempts: [{ status: 'passed' }] };
  const reports = [{
    schemaVersion: 1, sourceSha, outcome: 'PASS', runStatus: 'passed', profile: 'core', shard: 'ui-v1', project: 'chromium',
    file: 'ui-v1.acceptance.spec.ts', expected: 1, executed: 1, passed: 1, skipped: 0, failed: 0, notRun: 0, tests: [observation],
  }];
  const cases = [{ testId, name, sourceRefs: [{ path: file, line: 42 }], result: 'NOT_RUN' }];
  const browserInputs = {
    ...inputs, producer: { ...job, run_attempt: 1, name: browserTask }, group: browserGroup, reports, cases,
  };
  const receipt = summarizeObservedBrowser(browserInputs);
  assert.equal(receipt[0].task, browserTask);
  assert.deepEqual(receipt[0].passedCaseIds, [testId]);
  assert.deepEqual(summarizeObservedBrowser({ ...browserInputs, cases: [{ ...cases[0], sourceRefs: [{ path: file, line: 43 }] }] }), []);
  assert.deepEqual(summarizeObservedBrowser({ ...browserInputs, reports: [{ ...reports[0], tests: [{ ...observation, attempts: [{ status: 'failed' }] }] }] }), []);
  assert.throws(() => summarizeObservedBrowser({ ...browserInputs, group: { ...browserGroup, workflowAttempt: 2 } }), /browser producer attempt/iu);
  assert.throws(() => summarizeObservedBrowser({ ...browserInputs, reports: [{ ...reports[0], sourceSha: 'c'.repeat(40) }] }), /browser coverage source/iu);
});

test('a failed or unavailable trace producer does not suppress an independently observed browser artifact', async () => {
  const failedRun = { ...run, run_attempt: 1, conclusion: 'failure' };
  const name = 'browser-core-ui-v1';
  const file = 'tests/e2e/ui-v1.acceptance.spec.ts';
  const testId = 'TEST-UI-001-001';
  const title = '[TEST-UI-001-001] opens Desktop';
  const producer = { ...job, name, run_attempt: 1, started_at: '2026-11-29T05:00:00Z', completed_at: '2026-11-29T05:01:00Z' };
  const artifact = { ...selected, name: 'ci-evidence-' + name, expired: false, created_at: '2026-11-29T05:00:30Z' };
  const group = { group: name, sha: sourceSha, workflowRunId: run.id, workflowAttempt: 1, workflowJob: 'browser',
    results: [{ task: name, status: 'passed' }] };
  const reports = [{ schemaVersion: 1, sourceSha, outcome: 'PASS', runStatus: 'passed', profile: 'core', shard: 'ui-v1',
    project: 'chromium', file: 'ui-v1.acceptance.spec.ts', expected: 1, executed: 1, passed: 1, skipped: 0, failed: 0, notRun: 0,
    tests: [{ file, line: 42, title, outcome: 'expected', attempts: [{ status: 'passed' }] }] }];
  const cases = [{ testId, name: title, sourceRefs: [{ path: file, line: 42 }], result: 'NOT_RUN' }];
  let downloads = 0;
  const result = await observeReceipt(expected, {
    readRuns: async () => [failedRun],
    readJobs: async () => [{ ...producer, name: 'types-trace', conclusion: 'failure' }, producer],
    readArtifacts: async () => [artifact],
    readBrowser: async value => { downloads++; assert.equal(value.id, artifact.id); return { group, reports }; },
    readTrace: async () => { assert.fail('failed trace producer must not be downloaded'); },
  }, cases, '2026-11-29T05:02:00Z');
  assert.equal(downloads, 1);
  assert.equal(result.status, 'NOT_AVAILABLE');
  assert.equal(result.verifyObservation.conclusion, 'failure');
  assert.deepEqual(result.productBrowser[0].passedCaseIds, [testId]);
});

test('unavailable artifact inventory preserves the observed run status without claiming evidence', async () => {
  const result = await observeReceipt(expected, {
    readRuns: async () => [{ ...run, conclusion: 'failure' }],
    readJobs: async () => [],
    readArtifacts: async () => { throw new Error('unavailable'); },
  }, [], '2026-11-29T05:00:00Z');
  assert.equal(result.status, 'NOT_AVAILABLE');
  assert.equal(result.verifyObservation.conclusion, 'failure');
  assert.equal(result.verifyObservation.runId, '21');
});
