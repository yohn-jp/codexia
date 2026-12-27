import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { paginateGitHubArray } from '../../github/paginate-actions.mjs';
import { VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { createVerificationPlan, planDigest } from '../impact/plan.mjs';
import {
  resolveProducerJobAttempts,
  selectLatestEvidenceArtifacts,
  selectLatestJobArtifact,
  selectLatestPlanArtifact,
} from './artifact-selection.mjs';
import { assertProducerRunIdentity, listProducerArtifacts } from './producer-artifact.mjs';
import { createGitHubProofClient } from './proof-client.mjs';
import { assertPlanEvidence } from './validation.mjs';

function octokitForPages(readRows, requested = []) {
  return createGitHubOctokit({
    repository: 'yohn-jp/codexia',
    token: 'fixture-token',
    fetchImpl: async input => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page') ?? '1');
      requested.push({ path: url.pathname, page });
      const rows = readRows(url);
      const start = (page - 1) * 100;
      const body = { total_count: rows.length, [url.pathname.endsWith('/jobs') ? 'jobs' : 'artifacts']: rows.slice(start, start + 100) };
      const headers = {};
      if (start + 100 < rows.length) {
        const next = new URL(url);
        next.searchParams.set('page', String(page + 1));
        headers.link = `<${next.href}>; rel="next"`;
      }
      const response = Response.json(body, { headers });
      Object.defineProperty(response, 'url', { value: url.href });
      return response;
    },
  });
}

const sourceSha = 'a'.repeat(40);
const runId = '40127302099';
const identity = { runId, sourceSha };
const plan = createVerificationPlan({ files: null, event: 'push', sha: sourceSha });
const selectedGroups = plan.groups;

function artifact(id, name, createdAt, { expired = false, run = runId, sha = sourceSha } = {}) {
  return { id, name, created_at: createdAt, expired, workflow_run: { id: Number(run), head_sha: sha } };
}

function job(name, startedAt, completedAt, { run = runId, sha = sourceSha, conclusion = 'success' } = {}) {
  return { name, run_id: Number(run), head_sha: sha, status: 'completed', conclusion, started_at: startedAt, completed_at: completedAt };
}

function report(group, failed = false) {
  return {
    group,
    sha: sourceSha,
    planDigest: planDigest(plan),
    results: VERIFICATION_GROUPS[group]
      .filter(task => plan.tasks.includes(task))
      .map(task => ({ task, status: failed ? 'failed' : 'passed' })),
  };
}

const successfulJobs = [
  job('plan', '2026-10-24T19:40:00Z', '2026-10-24T19:45:00Z'),
  ...selectedGroups.map(group =>
    job(group, group === 'oci-full' ? '2026-10-24T19:55:00Z' : '2026-10-24T19:49:00Z', '2026-10-24T20:05:00Z'),
  ),
];

function ordinaryArtifacts() {
  const artifacts = [artifact(1000, 'ci-plan', '2026-10-24T19:44:00Z')];
  for (const [index, group] of selectedGroups.entries()) {
    const createdAt = group === 'oci-full' ? '2026-10-24T20:00:04Z' : '2026-10-24T19:50:00Z';
    artifacts.push(artifact(2000 + index, `ci-evidence-${group}`, createdAt));
  }
  return artifacts;
}

test('certification selector emits exact IDs for selected requirements and full-plan groups', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-evidence-selection-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const planPath = path.join(directory, 'plan.json');
  const inventoryPath = path.join(directory, 'inventory.json');
  const outputPath = path.join(directory, 'github-output');
  const affected = createVerificationPlan({
    files: ['scripts/strictdoc/surface-inventory.json'],
    event: 'pull_request',
    sha: sourceSha,
    base: 'b'.repeat(40),
  });
  assert.deepEqual(affected.groups, ['types-tests', 'types-trace']);
  const artifacts = ordinaryArtifacts();
  writeFileSync(inventoryPath, JSON.stringify({ artifacts, jobs: successfulJobs, identity }));
  const affectedIds = ['types-tests', 'types-trace']
    .map(group => artifacts.find(item => item.name === `ci-evidence-${group}`).id)
    .join(',');
  const multiple = artifacts
    .slice(1)
    .map(item => item.id)
    .join(',');
  for (const [selectedPlan, expectedIds] of [
    [affected, affectedIds],
    [plan, multiple],
  ]) {
    writeFileSync(planPath, JSON.stringify(selectedPlan));
    writeFileSync(outputPath, '');
    execFileSync(process.execPath, [fileURLToPath(new URL('../certification/select-evidence.mjs', import.meta.url))], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: outputPath,
        GITHUB_RUN_ID: runId,
        CODEXIA_EXPECTED_SHA: sourceSha,
        CODEXIA_CI_PLAN_PATH: planPath,
        CODEXIA_CI_INVENTORY_PATH: inventoryPath,
      },
    });
    assert.equal(readFileSync(outputPath, 'utf8'), `artifact-ids=${expectedIds}\n`);
  }
});

test('selects plan and evidence by latest successful job window and artifact created_at, not ID', () => {
  const artifacts = ordinaryArtifacts().filter(item => item.name !== 'ci-evidence-oci-full' && item.name !== 'ci-plan');
  const stalePlan = artifact(12_573_768_277, 'ci-plan', '2026-10-24T19:43:00Z');
  const latestPlan = artifact(12_572_824_349, 'ci-plan', '2026-10-24T19:44:30Z');
  const staleOci = artifact(12_573_768_277, 'ci-evidence-oci-full', '2026-10-24T19:53:33Z');
  const latestOci = artifact(12_572_824_349, 'ci-evidence-oci-full', '2026-10-24T20:00:04Z');
  artifacts.push(stalePlan, latestPlan, staleOci, latestOci);

  assert.equal(selectLatestPlanArtifact(artifacts, successfulJobs, identity).id, latestPlan.id);
  const selected = selectLatestEvidenceArtifacts(plan, artifacts, successfulJobs, identity);
  const selectedOci = selected.find(item => item.name === 'ci-evidence-oci-full');
  assert.equal(selectedOci.id, latestOci.id);
  assert.equal(selectedOci.created_at, '2026-10-24T20:00:04Z');
  assert.equal(staleOci.created_at < successfulJobs.find(item => item.name === 'oci-full').started_at, true);
});

test('selection sees latest artifacts on later Octokit pages', async () => {
  const artifacts = ordinaryArtifacts().filter(item => item.name !== 'ci-evidence-oci-full');
  artifacts.push(...Array.from({ length: 100 - artifacts.length }, (_, index) => ({ name: `diagnostic-${index}` })));
  artifacts.push(
    artifact(12_573_768_277, 'ci-evidence-oci-full', '2026-10-24T19:53:33Z'),
    artifact(12_572_824_349, 'ci-evidence-oci-full', '2026-10-24T20:00:04Z'),
  );
  assert.equal(artifacts.length, 102);
  const requested = [];
  const octokit = octokitForPages(() => artifacts, requested);
  const paginated = await paginateGitHubArray(octokit, octokit.rest.actions.listWorkflowRunArtifacts, {
    owner: 'yohn-jp',
    repo: 'codexia',
    run_id: 123,
  });
  assert.deepEqual(
    requested.map(item => item.page),
    [1, 2],
  );
  const selected = selectLatestEvidenceArtifacts(plan, paginated, successfulJobs, identity);
  assert.equal(selected.find(item => item.name === 'ci-evidence-oci-full').id, 12_572_824_349);
});

test('producer restore inventories only the exact artifact name and still rejects incomplete pages', async () => {
  const artifactName = 'ci-profile-build-core';
  const records = Array.from({ length: 101 }, (_, index) => artifact(index + 1, artifactName, '2026-10-24T19:50:00Z'));
  const requested = [];
  const github = octokitForPages(() => records, requested);
  assert.deepEqual(await listProducerArtifacts(github, runId, artifactName, { owner: 'yohn-jp', repo: 'codexia' }), records);
  assert.deepEqual(
    requested.map(item => item.page),
    [1, 2],
  );
});

test('a latest failed artifact remains selected and cannot certify', () => {
  const artifacts = ordinaryArtifacts().filter(item => item.name !== 'ci-evidence-oci-full');
  const oldFailure = artifact(12_573_768_277, 'ci-evidence-oci-full', '2026-10-24T19:53:33Z');
  const newPass = artifact(12_572_824_349, 'ci-evidence-oci-full', '2026-10-24T20:00:04Z');
  artifacts.push(oldFailure, newPass);
  const selected = selectLatestEvidenceArtifacts(plan, artifacts, successfulJobs, identity);
  const reportByArtifactId = new Map([
    [oldFailure.id, report('oci-full', true)],
    [newPass.id, report('oci-full')],
  ]);
  const latestReports = selected.map(item => reportByArtifactId.get(item.id) ?? report(item.name.slice('ci-evidence-'.length)));
  assert.doesNotThrow(() => assertPlanEvidence(plan, successfulJobs, latestReports));

  reportByArtifactId.set(newPass.id, report('oci-full', true));
  const latestFailedReports = selected.map(item => reportByArtifactId.get(item.id) ?? report(item.name.slice('ci-evidence-'.length)));
  assert.throws(() => assertPlanEvidence(plan, successfulJobs, latestFailedReports), /A selected validation failed/);
});

test('partial rerun resolves a carried-over producer to its original execution attempt', async () => {
  const old = { ...job('profile-core / build-core', '2026-11-16T12:53:24Z', '2026-11-16T12:54:14Z'), id: 100, run_attempt: 1 };
  const carried = { ...old, id: 200, run_attempt: 2 };
  const fresh = { ...job('profile-full / build-full', '2026-11-17T03:37:00Z', '2026-11-17T03:38:00Z'), id: 201, run_attempt: 2 };
  const failed = { ...fresh, name: 'oci-full', conclusion: 'failure' };
  const run = { id: Number(runId), run_attempt: 2 };
  const request = createGitHubProofClient({
    repository: 'yohn-jp/codexia',
    token: 'fixture-token',
    request: async input => {
      const url = new URL(String(input));
      const attempt = Number(url.pathname.match(/attempts\/(\d+)\/jobs/u)?.[1]);
      const rows =
        attempt === 1
          ? [old, { ...fresh, id: 101, run_attempt: 1, started_at: old.started_at, completed_at: old.completed_at }]
          : [carried, fresh, failed];
      return Response.json({ total_count: rows.length, jobs: rows });
    },
  });
  const resolved = await resolveProducerJobAttempts(
    [carried, fresh, failed],
    run,
    (runId, attempt) => request.paginate(`actions/runs/${runId}/attempts/${attempt}/jobs`, {}, 'jobs'),
    ['build-core', 'build-full', 'oci-full'],
  );
  assert.deepEqual(
    resolved.map(item => item.run_attempt),
    [1, 2, 2],
  );
  assert.equal(resolved[2].conclusion, 'failure');
  assert.equal(resolved[0].name, 'build-core');
  assert.equal(resolved[0].originalName, 'profile-core / build-core');
  await assert.rejects(
    resolveProducerJobAttempts(
      [carried],
      run,
      async () => {
        throw new Error('history unavailable');
      },
      ['build-core'],
    ),
    /history unavailable/u,
  );
});

/** Matches the contract message on the first line; `assert.equal` appends its own value diff after it. */
const rejectsWith = message => error => error.message.split('\n')[0] === message;

test('latest job artifact selection rejects every single malformed job, artifact and identity field', () => {
  const windowJob = job('plan', '2026-10-24T19:40:00Z', '2026-10-24T19:45:00Z');
  const windowArtifact = artifact(1000, 'ci-plan', '2026-10-24T19:44:00Z');
  const select = (artifacts, jobs, who = identity) => selectLatestJobArtifact('ci-plan', 'plan', artifacts, jobs, who);
  assert.equal(select([windowArtifact], [windowJob]).id, 1000);
  const cases = [
    ['artifacts not an array', () => select({}, [windowJob]), 'Workflow artifacts must be an array'],
    ['jobs not an array', () => select([windowArtifact], {}), 'Workflow jobs must be an array'],
    ['run ID', () => select([windowArtifact], [windowJob], { runId: 'abc', sourceSha }), 'Workflow run ID is invalid'],
    ['source SHA', () => select([windowArtifact], [windowJob], { runId, sourceSha: 'not-a-sha' }), 'Expected source SHA is invalid'],
    ['duplicate job', () => select([windowArtifact], [windowJob, windowJob]), 'Expected exactly one latest workflow job named plan'],
    ['missing job', () => select([windowArtifact], []), 'Expected exactly one latest workflow job named plan'],
    ['job source', () => select([windowArtifact], [{ ...windowJob, head_sha: 'b'.repeat(40) }]), 'Workflow job source SHA mismatch: plan'],
    ['job unfinished', () => select([windowArtifact], [{ ...windowJob, status: 'in_progress' }]), 'Workflow job is unfinished: plan'],
    ['job failed', () => select([windowArtifact], [{ ...windowJob, conclusion: 'failure' }]), 'Workflow job did not succeed: plan'],
    ['job run', () => select([windowArtifact], [{ ...windowJob, run_id: 1 }]), 'Workflow job belongs to another run: plan'],
    ['job start', () => select([windowArtifact], [{ ...windowJob, started_at: undefined }]), 'Workflow job start time is missing: plan'],
    [
      'job completion',
      () => select([windowArtifact], [{ ...windowJob, completed_at: undefined }]),
      'Workflow job completion time is missing: plan',
    ],
    [
      'job window order',
      () => select([windowArtifact], [{ ...windowJob, started_at: windowJob.completed_at, completed_at: windowJob.started_at }]),
      'Workflow job time window is invalid: plan',
    ],
    ['artifact ID', () => select([{ ...windowArtifact, id: 0 }], [windowJob]), 'Invalid artifact ID for ci-plan'],
    [
      'artifact expiry',
      () => select([{ ...windowArtifact, expired: undefined }], [windowJob]),
      'Artifact expiry metadata is missing for ci-plan',
    ],
    [
      'artifact creation missing',
      () => select([{ ...windowArtifact, created_at: undefined }], [windowJob]),
      'Artifact creation time is missing for ci-plan',
    ],
    [
      'artifact creation invalid',
      () => select([{ ...windowArtifact, created_at: 'yesterday' }], [windowJob]),
      'Artifact creation time is invalid for ci-plan',
    ],
    [
      'artifact run binding',
      () => select([{ ...windowArtifact, workflow_run: null }], [windowJob]),
      'Artifact run binding is missing for ci-plan',
    ],
    [
      'artifact run binding array',
      () => select([{ ...windowArtifact, workflow_run: [] }], [windowJob]),
      'Artifact run binding is missing for ci-plan',
    ],
    [
      'artifact run',
      () => select([{ ...windowArtifact, workflow_run: { id: 1, head_sha: sourceSha } }], [windowJob]),
      'Artifact belongs to a different workflow run: ci-plan',
    ],
    [
      'artifact source',
      () => select([{ ...windowArtifact, workflow_run: { id: Number(runId), head_sha: 'b'.repeat(40) } }], [windowJob]),
      'Artifact source SHA mismatch: ci-plan',
    ],
    ['artifact expired', () => select([{ ...windowArtifact, expired: true }], [windowJob]), 'Latest CI artifact is expired: ci-plan'],
    [
      'no artifact inside the job window',
      () => select([{ ...windowArtifact, created_at: '2026-10-24T19:00:00Z' }], [windowJob]),
      'Missing fresh CI artifact ci-plan from latest successful job plan',
    ],
    [
      'tied latest artifacts',
      () => select([windowArtifact, { ...windowArtifact, id: 1001 }], [windowJob]),
      'Ambiguous latest CI artifact ci-plan from job plan',
    ],
  ];
  for (const [label, run, message] of cases) assert.throws(run, rejectsWith(message), label);
  assert.throws(
    () => selectLatestEvidenceArtifacts(plan, [], [], { runId, sourceSha: 'b'.repeat(40) }),
    rejectsWith('Plan source SHA mismatch'),
  );
});

test('producer attempt resolution rejects a missing, ambiguous, mismatched or absent execution history', async () => {
  const old = { ...job('profile-core / build-core', '2026-11-16T12:53:24Z', '2026-11-16T12:54:14Z'), id: 100, run_attempt: 1 };
  const carried = { ...old, id: 200, run_attempt: 2 };
  const run = { id: Number(runId), run_attempt: 2 };
  const names = ['build-core'];
  const resolved = await resolveProducerJobAttempts([carried], run, async (_runId, attempt) => (attempt === 1 ? [old] : [carried]), names);
  assert.equal(resolved[0].run_attempt, 1);
  for (const attempt of [0, 1.5, Number.NaN]) {
    await assert.rejects(
      resolveProducerJobAttempts([carried], { ...run, run_attempt: attempt }, async () => [], names),
      rejectsWith('Invalid workflow run attempt'),
      String(attempt),
    );
  }
  await assert.rejects(
    resolveProducerJobAttempts([carried], run, undefined, names),
    rejectsWith('Attempt history reader is required for producer attempt history'),
  );
  await assert.rejects(
    resolveProducerJobAttempts([carried], run, async (_runId, attempt) => (attempt === 1 ? [old, { ...old, id: 101 }] : [carried]), names),
    rejectsWith('Ambiguous producer execution window: build-core'),
  );
  await assert.rejects(
    resolveProducerJobAttempts(
      [carried],
      run,
      async (_runId, attempt) => (attempt === 1 ? [{ ...old, run_attempt: 2 }] : [carried]),
      names,
    ),
    rejectsWith('Producer attempt history mismatch: build-core'),
  );
  await assert.rejects(
    resolveProducerJobAttempts([carried], run, async () => [], names),
    rejectsWith('Producer execution history unavailable: build-core'),
  );
});

test('producer metadata binds to the exact current workflow run attempt', () => {
  const run = { id: Number(runId), head_sha: sourceSha, run_attempt: 2 };
  assert.doesNotThrow(() => assertProducerRunIdentity(run, { runId, sourceSha, expectedRunAttempt: 2 }));
  assert.throws(() => assertProducerRunIdentity(run, { runId, sourceSha, expectedRunAttempt: 1 }), /workflow run attempt mismatch/u);
  assert.throws(
    () => assertProducerRunIdentity({ ...run, head_sha: 'b'.repeat(40) }, { runId, sourceSha, expectedRunAttempt: 2 }),
    /source mismatch/u,
  );
  assert.throws(
    () => assertProducerRunIdentity({ ...run, id: Number(runId) + 1 }, { runId, sourceSha, expectedRunAttempt: 2 }),
    /run mismatch/u,
  );
});

function responseFor(url, data, status = 200, headers = {}) {
  const response = Response.json(data, { status, headers });
  Object.defineProperty(response, 'url', { value: String(url) });
  return response;
}

test('task proof Octokit client accepts only the canonical read-only API paths', async () => {
  const seen = [];
  const request = async (url, options) => {
    const address = String(url);
    seen.push({ url: address, options });
    const pathname = new URL(address).pathname;
    const data = pathname.endsWith('/actions/workflows/7/runs')
      ? { total_count: 0, workflow_runs: [] }
      : pathname.endsWith(`/commits/${sourceSha}/pulls`)
        ? []
        : { accepted: true };
    return responseFor(address, data);
  };
  const client = createGitHubProofClient({ repository: 'yohn-jp/codexia', token: 'test-token', request });
  const paths = ['actions/workflows/verify.yml', 'actions/runs/500', 'pulls/123'];
  for (const path of paths) assert.deepEqual(await client.get(path), { accepted: true });
  const runs = await client.paginate('actions/workflows/7/runs', { head_sha: sourceSha, event: 'push' }, 'workflow_runs');
  assert.deepEqual(runs, []);
  assert.deepEqual(await client.paginate('actions/workflows/7/runs', { head_sha: sourceSha, event: 'merge_group' }, 'workflow_runs'), []);
  assert.deepEqual(await client.paginate(`commits/${sourceSha}/pulls`, {}, null), []);
  assert.equal(client.get.paginate, client.paginate);
  assert.deepEqual(await client.get.paginate(`commits/${sourceSha}/pulls`, {}, null), []);
  await assert.rejects(client.get.paginate('https://evil.example/upload', {}, null), /Unexpected GitHub task proof API endpoint/);
  assert.deepEqual(
    await client.paginate('/repos/yohn-jp/codexia/actions/workflows/7/runs', { head_sha: sourceSha, event: 'push' }, 'workflow_runs'),
    [],
  );
  assert.ok(seen.every(item => item.url.startsWith('https://api.github.com/repos/yohn-jp/codexia/')));
  assert.ok(seen.every(item => new Headers(item.options.headers).get('authorization')?.includes('test-token')));
  assert.ok(seen.every(item => item.options.redirect === 'manual'));
});

test('task proof Octokit client blocks arbitrary file data and destinations without network I/O', async () => {
  let calls = 0;
  const request = async () => {
    calls += 1;
    throw new Error('Network request must not run');
  };
  const client = createGitHubProofClient({ repository: 'yohn-jp/codexia', token: 'test-token', request });
  for (const path of [
    'https://evil.example/upload',
    '../user',
    '//evil.example/upload',
    '/repos/other-owner/other-repo/actions/workflows/7/runs',
    'actions/runs/500?token=file-content',
    'actions/runs/500/jobs?filter=latest&per_page=100&page=1&secret=extra',
    'actions/workflows/7/runs?head_sha=../private&event=push&per_page=100&page=1',
    'actions/runs/0',
    'pulls/1/merge',
    `commits/${sourceSha}/pulls?per_page=100&page=1&secret=extra`,
  ])
    await assert.rejects(client.get(path), /Unexpected GitHub task proof API endpoint/);
  await assert.rejects(
    client.paginate('actions/workflows/7/runs', { head_sha: sourceSha, event: 'workflow_dispatch' }, 'workflow_runs'),
    /Unexpected GitHub task proof API endpoint/,
  );
  assert.equal(calls, 0);
  assert.throws(() => createGitHubProofClient({ repository: 'foreign/repo', token: 'test-token', request }), /Invalid Codexia repository/);
  assert.throws(() => createGitHubProofClient({ repository: 'yohn-jp/codexia', token: '', request }), /GitHub read token is required/);
});
