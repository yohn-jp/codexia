import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CERTIFICATION_DEPENDENCIES, REQUIRED_VERIFICATION_JOBS } from '../impact/contract.mjs';
import { createVerificationPlan, planDigest } from '../impact/plan.mjs';
import {
  assertCompleteCoveragePlan,
  assertCoverageRunIdentity,
  assertCoverageShardManifest,
  assertFirstCoverageAttempt,
  COVERAGE_EXCLUDE_PATTERNS,
  COVERAGE_SOURCE_PATTERNS,
  c8ReporterEnvironment,
  expectedCoverageTasks,
  NODE_COVERAGE_GROUPS,
  selectCoverageShardArtifacts,
  sha256,
} from './coverage-contract.mjs';
import { validateLcov } from './lcov.mjs';
import { remapRuntimeUrls } from './v8.mjs';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(readFileSync(new URL('../../../.github/workflows/verify.yml', import.meta.url), 'utf8'));
const ghaExpression = expression => `\${{ ${expression} }}`;

const sourceSha = 'a'.repeat(40);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const plan = createVerificationPlan({
  files: null,
  event: 'pull_request',
  sha: sourceSha,
  base: 'b'.repeat(40),
});

test('runtime coverage eligibility requires a full exact-head PR plan with every canonical group', () => {
  assert.equal(assertCompleteCoveragePlan(plan, { event: 'pull_request', expectedSha: sourceSha }).digest, planDigest(plan));
  assert.throws(() => assertCompleteCoveragePlan(plan, { event: 'pull_request', expectedSha: 'c'.repeat(40) }), /exact PR head SHA/);
  assert.throws(() => assertCompleteCoveragePlan(plan, { event: 'push', expectedSha: sourceSha }), /pull_request event/);
  const affected = createVerificationPlan({
    files: ['docs/verification/VERIFICATION-REFERENCE.sdoc'],
    event: 'pull_request',
    sha: sourceSha,
    base: 'b'.repeat(40),
  });
  assert.equal(affected.mode, 'affected');
  assert.throws(() => assertCompleteCoveragePlan(affected, { event: 'pull_request', expectedSha: sourceSha }), /full plan/);
  const missingTask = { ...plan, tasks: plan.tasks.filter(task => task !== 'unit-core') };
  assert.throws(() => assertCompleteCoveragePlan(missingTask, { event: 'pull_request', expectedSha: sourceSha }), /canonical impact rules/);
});

test('full runtime coverage permits only unrelated static coverage proof reuse', () => {
  const reuse = {
    task: 'coverage',
    sourceSha: plan.base,
    proofSourceSha: plan.base,
    planDigest: 'e'.repeat(64),
    workflowRunId: 42,
    workflowAttempt: 1,
    workflowId: 7,
    repositoryId: 9,
    jobId: 84,
    workflowJob: 'types',
    artifactId: 91,
    artifactName: 'ci-evidence-types-tests',
    artifactDigest: `sha256:${'c'.repeat(64)}`,
    inputClosure: Object.fromEntries(
      ['source', 'tests', 'dependencies', 'environment', 'toolchain', 'recipe', 'producers'].map(name => [name, 'd'.repeat(64)]),
    ),
    runtime: {
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.22.3',
      execPath: '/opt/node/bin/node',
      cwd: '/home/runner/work/codexia/codexia',
      imageOS: null,
      imageVersion: null,
    },
    certification: {
      sourceSha: plan.base,
      workflowRunId: 42,
      workflowAttempt: 1,
      workflowId: 7,
      repositoryId: 9,
      jobId: 85,
      step: 'Certify every required exact-source matrix element',
    },
  };
  const planWithStaticReuse = { ...plan, coverageReuse: reuse };
  assert.equal(
    assertCompleteCoveragePlan(planWithStaticReuse, { event: 'pull_request', expectedSha: sourceSha }).digest,
    planDigest(planWithStaticReuse),
  );
  assert.throws(
    () =>
      assertCompleteCoveragePlan(
        { ...plan, coverageReuse: { ...reuse, task: 'unit-core' } },
        { event: 'pull_request', expectedSha: sourceSha },
      ),
    /proof identity/u,
  );
  assert.throws(
    () => assertCompleteCoveragePlan({ ...plan, mergedTaskReuse: { proofs: [] } }, { event: 'pull_request', expectedSha: sourceSha }),
    /Invalid merged task reuse boundary/u,
  );
});

test('Repowise coverage is optional, exact-head bound, and isolated behind successful Verify evidence', () => {
  const coverage = workflow.jobs.repowise_coverage;
  assert.ok(coverage, 'Advisory Repowise coverage job is present');
  assert.deepEqual(coverage.needs, ['plan', 'unit', 'certification']);
  assert.equal(coverage['continue-on-error'], true);
  assert.deepEqual(coverage.permissions, { actions: 'read', contents: 'read', 'id-token': 'write' });
  assert.equal(REQUIRED_VERIFICATION_JOBS.includes('repowise_coverage'), false);
  assert.equal(CERTIFICATION_DEPENDENCIES.includes('repowise_coverage'), false);
  assert.ok(!workflow.jobs.unit.permissions?.['id-token'], 'Unit test runners do not receive GitHub OIDC permission');
  assert.match(coverage.if, /github\.event_name == 'pull_request'/u);
  assert.match(coverage.if, /head\.repo\.full_name == github\.repository/u);
  assert.match(coverage.if, /github\.run_attempt == 1/u);
  assert.match(coverage.if, /mode == 'full'/u);
  const merge = coverage.steps.find(step => step.run?.includes('repowise-coverage/collect.mjs'));
  const upload = coverage.steps.find(step => step.name === 'Upload advisory coverage to Repowise');
  const shardWriter = workflow.jobs.unit.steps.find(step => step.name === 'Validate optional Node coverage shard');
  const shardUpload = workflow.jobs.unit.steps.find(step => step.name === 'Upload optional Node coverage shard');
  assert.equal(
    shardWriter.env.CODEXIA_V8_COVERAGE_UPLOAD_DIR,
    `${ghaExpression('runner.temp')}/repowise-v8-upload-${ghaExpression('matrix.group')}`,
  );
  assert.equal(shardUpload.with.path, `${ghaExpression('runner.temp')}/repowise-v8-upload-${ghaExpression('matrix.group')}`);
  assert.ok(merge);
  assert.equal(merge.env.CODEXIA_EXPECTED_SHA, ghaExpression('github.event.pull_request.head.sha'));
  assert.equal(merge.env.GITHUB_PR_NUMBER, ghaExpression('github.event.pull_request.number'));
  assert.match(merge.run, /env -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN/u);
  assert.equal(merge.id, 'coverage_merge');
  assert.ok(upload?.['continue-on-error']);
  assert.match(upload.if, /steps\.coverage_merge\.outcome == 'success'/u);
  assert.match(upload.run, /api\.repowise\.dev\/ci\/coverage/u);
  assert.match(upload.run, /head_sha=\$HEAD_SHA/u);
  assert.match(upload.run, /event=\$GITHUB_EVENT_NAME/u);
  const checkout = merge && coverage.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, ghaExpression('github.event.pull_request.head.sha'));
  assert.equal(checkout.with['persist-credentials'], false);
});

test('the shared Repowise OIDC context check rejects missing or mismatched identity', () => {
  const env = {
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_REPOSITORY_ID: '123',
    GITHUB_REPOSITORY_OWNER_ID: '456',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ID: '789',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SHA: sourceSha,
  };
  const claims = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: 'repowise',
    repository: 'owner/repo',
    repository_id: '123',
    repository_owner_id: '456',
    event_name: 'push',
    ref: 'refs/heads/main',
    run_id: '789',
    run_attempt: '1',
    sha: sourceSha,
  };
  const check = (value, environment = env) =>
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/ci/repowise-oidc.mjs')], {
      env: environment,
      input: 'e30.' + Buffer.from(JSON.stringify(value)).toString('base64url') + '.fixture',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  assert.doesNotThrow(() => check(claims));
  assert.doesNotThrow(() =>
    check(
      { ...claims, event_name: 'pull_request', ref: 'refs/pull/12/merge' },
      {
        ...env,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/12/merge',
      },
    ),
  );
  for (const invalid of [
    { ...claims, iss: 'https://wrong.invalid' },
    { ...claims, aud: 'wrong' },
    { ...claims, repository: 'fork/repo' },
    { ...claims, repository_owner_id: '777' },
    { ...claims, ref: 'refs/heads/other' },
    { ...claims, sha: undefined },
    { ...claims, run_id: '999' },
    { ...claims, run_attempt: '2' },
  ])
    assert.throws(() => check(invalid));
  assert.throws(() => check(claims, { ...env, GITHUB_REPOSITORY_ID: '' }));
});

test('runtime evidence upload is main-only, rejects forks, keeps manual runs and checks OIDC before sending', () => {
  const runtime = parse(readFileSync(new URL('../../../.github/workflows/repowise-runtime-evidence.yml', import.meta.url), 'utf8'));
  const job = runtime.jobs['runtime-evidence'];
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/u);
  assert.match(job.if, /github\.event\.repository\.fork == false/u);
  assert.match(job.if, /github\.event\.repository\.owner\.id == github\.repository_owner_id/u);
  assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
  // Only superseded push samples are cancelled; each manual run keeps its own evidence group.
  assert.equal(runtime.concurrency['cancel-in-progress'], "${{ github.event_name == 'push' }}");
  assert.match(runtime.concurrency.group, /github\.event_name == 'workflow_dispatch' && github\.run_id/u);
  const upload = job.steps.find(step => step.run?.includes('api.repowise.dev/ci/evidence'));
  assert.ok(upload.run.indexOf('scripts/ci/repowise-oidc.mjs') > 0);
  assert.ok(upload.run.indexOf('scripts/ci/repowise-oidc.mjs') < upload.run.indexOf('api.repowise.dev/ci/evidence'));
  // Optional integration: an identity or transfer failure only warns and never fails the product certification.
  assert.equal(upload['continue-on-error'] ?? true, true);
  assert.ok(!upload.run.includes('exit 1'));
});

test('all five unit groups are distinct runtime shards, separate from the static coverage task', () => {
  assert.deepEqual(NODE_COVERAGE_GROUPS, ['unit-core', 'unit-api', 'unit-db', 'unit-modules', 'unit-architecture']);
  assert.ok(!NODE_COVERAGE_GROUPS.includes('types-tests'));
  assert.deepEqual(COVERAGE_SOURCE_PATTERNS, [
    'packages/*/src/**/*.{js,cjs,mjs,jsx,ts,tsx}',
    'modules/*/src/**/*.{js,cjs,mjs,jsx,ts,tsx}',
    'scripts/**/*.{js,cjs,mjs,jsx,ts,tsx}',
  ]);
  assert.deepEqual(COVERAGE_EXCLUDE_PATTERNS, [
    '**/*.test.{js,cjs,mjs,jsx,ts,tsx}',
    '**/*.spec.{js,cjs,mjs,jsx,ts,tsx}',
    '**/*.d.ts',
    '**/node_modules/**',
    '**/dist/**',
    '**/build/**',
    '**/coverage/**',
    'scripts/ci/repowise-coverage/**',
  ]);
});

test('c8 reporter receives no GitHub API or OIDC request credentials', () => {
  const source = {
    GH_TOKEN: 'github-api-token',
    GITHUB_TOKEN: 'workflow-token',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.invalid',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token',
    NODE_V8_COVERAGE: '/runner/raw-coverage',
    PATH: '/usr/bin',
  };
  const reporter = c8ReporterEnvironment(source);
  assert.deepEqual(reporter, { NODE_V8_COVERAGE: '', PATH: '/usr/bin' });
  assert.equal(source.GH_TOKEN, 'github-api-token', 'c8 environment construction must not mutate the collector environment');
});

test('coverage shard completeness binds its exact files, selected tasks, plan, run and first attempt', () => {
  const group = 'unit-core';
  const files = [{ path: 'coverage-1-2-0.json', bytes: 17, sha256: sha256(Buffer.from('raw coverage data')), scripts: 1 }];
  const manifest = {
    format: 'codexia-repowise-coverage-shard/v1',
    sourceSha,
    planDigest: planDigest(plan),
    workflowRunId: 42,
    workflowAttempt: 1,
    workflowJob: 'unit',
    group,
    tasks: expectedCoverageTasks(plan, group),
    workspace: '/home/runner/work/codexia/codexia',
    reportDigest: 'd'.repeat(64),
    rawFileCount: files.length,
    scriptCount: 1,
    totalBytes: 17,
    rawFiles: files,
  };
  assert.deepEqual(
    [...assertCoverageShardManifest(manifest, { plan, digest: planDigest(plan), runId: 42, attempt: 1, group })],
    ['coverage-1-2-0.json'],
  );
  assert.throws(
    () => assertCoverageShardManifest(manifest, { plan, digest: planDigest(plan), runId: 42, attempt: 2, group }),
    /attempt mismatch/,
  );
  assert.throws(
    () => assertCoverageShardManifest({ ...manifest, rawFileCount: 0 }, { plan, digest: planDigest(plan), runId: 42, attempt: 1, group }),
    /no V8 files/,
  );
  assert.throws(
    () => assertCoverageShardManifest({ ...manifest, tasks: [] }, { plan, digest: planDigest(plan), runId: 42, attempt: 1, group }),
    /task inventory mismatch/,
  );
  assert.throws(
    () => assertCoverageShardManifest({ ...manifest, rawFiles: [] }, { plan, digest: planDigest(plan), runId: 42, attempt: 1, group }),
    /raw file inventory is incomplete/,
  );
});

test('Repowise export strips source-adjacent function and branch metadata and keeps safe line-only paths', () => {
  const input = Buffer.from(
    [
      'TN:',
      'SF:packages/core/src/sample.ts',
      'FN:1,exampleFunction',
      'FNDA:1,exampleFunction',
      'BRDA:2,0,0,1',
      'DA:1,1,abcd1234',
      'DA:2,0',
      'LF:2',
      'LH:1',
      'end_of_record',
    ].join('\n') + '\n',
  );
  const { report, summary } = validateLcov(input, '/workspace/codexia');
  assert.deepEqual(summary, { bytes: report.length, files: 1, lines: 2 });
  assert.equal(
    report.toString('utf8'),
    ['SF:packages/core/src/sample.ts', 'DA:1,1', 'DA:2,0', 'LF:2', 'LH:1', 'end_of_record', ''].join('\n'),
  );
  assert.ok(!report.includes('exampleFunction'));
  assert.ok(!report.includes('BRDA'));
  assert.throws(() => validateLcov(Buffer.from('SF:/etc/passwd\nDA:1,1\nend_of_record\n'), '/workspace/codexia'), /absolute or unsafe/);
  assert.throws(
    () => validateLcov(Buffer.from('SF:docs/private.ts\nDA:1,1\nend_of_record\n'), '/workspace/codexia'),
    /outside the documented runtime coverage scope/,
  );
  assert.throws(
    () => validateLcov(Buffer.from('SF:app/src/main.tsx\nDA:1,1\nend_of_record\n'), '/workspace/codexia'),
    /outside the documented runtime coverage scope/,
  );
  assert.throws(
    () => validateLcov(Buffer.from('SF:edge/frontend/src/index.ts\nDA:1,1\nend_of_record\n'), '/workspace/codexia'),
    /outside the documented runtime coverage scope/,
  );
  assert.throws(
    () => validateLcov(Buffer.from('SF:scripts/ci/repowise-coverage/lcov.mjs\nDA:1,1\nend_of_record\n'), '/workspace/codexia'),
    /outside the documented runtime coverage scope/,
  );
  assert.throws(
    () => validateLcov(Buffer.from('SF:packages/api/src/server.test.ts\nDA:1,1\nend_of_record\n'), '/workspace/codexia'),
    /outside the documented runtime coverage scope/,
  );
  assert.throws(
    () => validateLcov(Buffer.from('SF:packages/api/src/types.d.ts\nDA:1,1\nend_of_record\n'), '/workspace/codexia'),
    /outside the documented runtime coverage scope/,
  );
});

test('the current reporter accepts its in-progress Verify run only by exact source/event/repository identity', () => {
  const run = {
    id: 42,
    path: '.github/workflows/verify.yml',
    event: 'pull_request',
    head_sha: sourceSha,
    status: 'in_progress',
    conclusion: null,
  };
  assert.equal(assertCoverageRunIdentity(run, { runId: 42, sourceSha }), run);
  assert.throws(() => assertCoverageRunIdentity({ ...run, id: 43 }, { runId: 42, sourceSha }), /run ID mismatch/);
  assert.throws(() => assertCoverageRunIdentity({ ...run, head_sha: 'c'.repeat(40) }, { runId: 42, sourceSha }), /exact PR head/);
});

test('runtime collection only accepts the first exact run attempt', () => {
  assert.doesNotThrow(() => assertFirstCoverageAttempt('1'));
  assert.throws(() => assertFirstCoverageAttempt(2), /disabled for workflow retries/);
  assert.throws(() => assertFirstCoverageAttempt('1.0'), /disabled for workflow retries/);
});

test('coverage selection fails closed unless every exact-run unit shard and evidence artifact is complete', () => {
  const jobs = NODE_COVERAGE_GROUPS.map(group => ({
    name: group,
    status: 'completed',
    conclusion: 'success',
    head_sha: sourceSha,
    run_id: 42,
    started_at: '2026-12-05T00:00:00Z',
    completed_at: '2026-12-05T00:01:00Z',
  }));
  const artifacts = NODE_COVERAGE_GROUPS.flatMap((group, index) => [
    {
      id: index * 2 + 1,
      name: `ci-repowise-coverage-${group}-attempt-1`,
      created_at: '2026-12-05T00:00:30Z',
      expired: false,
      workflow_run: { id: 42, head_sha: sourceSha },
    },
    {
      id: index * 2 + 2,
      name: `ci-evidence-${group}`,
      created_at: '2026-12-05T00:00:30Z',
      expired: false,
      workflow_run: { id: 42, head_sha: sourceSha },
    },
  ]);
  assert.equal(selectCoverageShardArtifacts(artifacts, jobs, { runId: 42, sourceSha }).length, 5);
  const missing = artifacts.filter(item => item.name !== 'ci-repowise-coverage-unit-api-attempt-1');
  assert.throws(() => selectCoverageShardArtifacts(missing, jobs, { runId: 42, sourceSha }), /Missing fresh CI artifact/);
  const missingEvidence = artifacts.filter(item => item.name !== 'ci-evidence-unit-modules');
  assert.throws(() => selectCoverageShardArtifacts(missingEvidence, jobs, { runId: 42, sourceSha }), /Missing fresh CI artifact/);
  assert.throws(
    () =>
      selectCoverageShardArtifacts(
        artifacts,
        jobs.map(job => (job.name === 'unit-db' ? { ...job, conclusion: 'failure' } : job)),
        { runId: 42, sourceSha },
      ),
    /did not succeed/,
  );
  const foreign = artifacts.map(item =>
    item.name === 'ci-evidence-unit-core' ? { ...item, workflow_run: { ...item.workflow_run, head_sha: 'c'.repeat(40) } } : item,
  );
  assert.throws(() => selectCoverageShardArtifacts(foreign, jobs, { runId: 42, sourceSha }), /source SHA mismatch/);
});

test('unit runner writer emits only bounded reportable V8 records without rerunning tests', () => {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const writerPlan = createVerificationPlan({ files: null, event: 'pull_request', sha, base: 'b'.repeat(40) });
  const temp = mkdtempSync(path.join(os.tmpdir(), 'repowise-coverage-writer-'));
  try {
    const rawDirectory = path.join(temp, 'v8');
    const reportDirectory = path.join(temp, 'unit-report');
    mkdirSync(rawDirectory);
    mkdirSync(reportDirectory);
    const rawPath = 'coverage-42-1-0.json';
    const raw = {
      result: [
        {
          scriptId: '1',
          url: pathToFileURL(path.join(ROOT, 'packages/core/src/index.ts')).href,
          functions: [{ functionName: 'entry', ranges: [{ startOffset: 0, endOffset: 20, count: 1 }], isBlockCoverage: true }],
        },
        {
          scriptId: '2',
          url: pathToFileURL(path.join(ROOT, 'node_modules/pkg/index.js')).href,
          functions: [{ functionName: 'dependency', ranges: [{ startOffset: 0, endOffset: 40, count: 1 }], isBlockCoverage: true }],
        },
      ],
      'source-map-cache': {},
    };
    writeFileSync(path.join(rawDirectory, rawPath), `${JSON.stringify(raw)}\n`);
    const tasks = expectedCoverageTasks(writerPlan, 'unit-core');
    writeFileSync(path.join(temp, 'ci-plan.json'), `${JSON.stringify(writerPlan)}\n`);
    const reportPath = path.join(reportDirectory, 'report.json');
    writeFileSync(
      reportPath,
      `${JSON.stringify({
        group: 'unit-core',
        sha,
        planDigest: planDigest(writerPlan),
        workflowRunId: 42,
        workflowAttempt: 1,
        workflowJob: 'unit',
        results: tasks.map(task => ({ task, status: 'passed' })),
      })}\n`,
    );
    const writerCommand = [path.join(ROOT, 'scripts/ci/repowise-coverage/write-shard.mjs')];
    const writerEnv = {
      ...process.env,
      CODEXIA_V8_COVERAGE_DIR: rawDirectory,
      CODEXIA_CI_REPORT_DIR: reportDirectory,
      CODEXIA_CI_PLAN_PATH: path.join(temp, 'ci-plan.json'),
      CODEXIA_COVERAGE_GROUP: 'core',
      CODEXIA_V8_COVERAGE_UPLOAD_DIR: path.join(temp, 'filtered-v8'),
      CODEXIA_EXPECTED_SHA: sha,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_WORKSPACE: ROOT,
    };
    const result = execFileSync(process.execPath, writerCommand, {
      cwd: ROOT,
      env: writerEnv,
      stdio: 'pipe',
    });
    assert.match(result.toString(), /retained 1\/2 scripts/u);
    const uploadDirectory = writerEnv.CODEXIA_V8_COVERAGE_UPLOAD_DIR;
    const manifest = JSON.parse(readFileSync(path.join(uploadDirectory, 'manifest.json'), 'utf8'));
    assert.deepEqual(
      [
        ...assertCoverageShardManifest(manifest, {
          plan: writerPlan,
          digest: planDigest(writerPlan),
          runId: 42,
          attempt: 1,
          group: 'unit-core',
        }),
      ],
      [rawPath],
    );
    assert.equal(manifest.sourceSha, sha);
    assert.deepEqual(manifest.tasks, tasks);
    assert.equal(manifest.rawFiles[0].path, rawPath);
    const filtered = JSON.parse(readFileSync(path.join(uploadDirectory, rawPath), 'utf8'));
    assert.equal(filtered.result.length, 1);
    assert.equal(filtered.result[0].url, raw.result[0].url);
    assert.equal(manifest.rawFiles[0].scripts, 1);
    assert.equal(manifest.rawFiles[0].sha256, sha256(Buffer.from(`${JSON.stringify(filtered)}\n`)));
    assert.equal(
      readFileSync(path.join(rawDirectory, rawPath), 'utf8'),
      `${JSON.stringify(raw)}\n`,
      'The test runner raw coverage directory remains untouched',
    );

    rmSync(uploadDirectory, { recursive: true, force: true });
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    report.results[0].inputProof = { reusedFrom: { task: report.results[0].task } };
    writeFileSync(reportPath, `${JSON.stringify(report)}\n`);
    assert.throws(
      () => execFileSync(process.execPath, writerCommand, { cwd: ROOT, env: writerEnv, stdio: 'pipe' }),
      error => error.status === 1 && /cannot use reused task evidence/u.test(error.stderr.toString()),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('unit runner writer rejects symlink and oversized raw files before loading contents', () => {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const writerPlan = createVerificationPlan({ files: null, event: 'pull_request', sha, base: 'b'.repeat(40) });
  const temp = mkdtempSync(path.join(os.tmpdir(), 'repowise-coverage-writer-unsafe-'));
  try {
    const rawDirectory = path.join(temp, 'v8');
    const reportDirectory = path.join(temp, 'unit-report');
    mkdirSync(rawDirectory);
    mkdirSync(reportDirectory);
    const rawPath = path.join(rawDirectory, 'coverage-42-1-0.json');
    writeFileSync(rawPath, JSON.stringify({ result: [{ url: 'file:///workspace/source.js', functions: [] }] }));
    const tasks = expectedCoverageTasks(writerPlan, 'unit-core');
    const planPath = path.join(temp, 'ci-plan.json');
    writeFileSync(planPath, `${JSON.stringify(writerPlan)}\n`);
    writeFileSync(
      path.join(reportDirectory, 'report.json'),
      `${JSON.stringify({
        group: 'unit-core',
        sha,
        planDigest: planDigest(writerPlan),
        workflowRunId: 42,
        workflowAttempt: 1,
        workflowJob: 'unit',
        results: tasks.map(task => ({ task, status: 'passed' })),
      })}\n`,
    );
    const env = {
      ...process.env,
      CODEXIA_V8_COVERAGE_DIR: rawDirectory,
      CODEXIA_CI_REPORT_DIR: reportDirectory,
      CODEXIA_CI_PLAN_PATH: planPath,
      CODEXIA_COVERAGE_GROUP: 'core',
      CODEXIA_V8_COVERAGE_UPLOAD_DIR: path.join(temp, 'filtered-v8'),
      CODEXIA_EXPECTED_SHA: sha,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_WORKSPACE: ROOT,
    };
    const command = [path.join(ROOT, 'scripts/ci/repowise-coverage/write-shard.mjs')];
    const runWriter = () => execFileSync(process.execPath, command, { cwd: ROOT, env, stdio: 'pipe' });

    const linkPath = path.join(rawDirectory, 'coverage-link.json');
    symlinkSync(rawPath, linkPath);
    assert.throws(runWriter, error => error.status === 1 && /non-regular entry/u.test(error.stderr.toString()));
    rmSync(env.CODEXIA_V8_COVERAGE_UPLOAD_DIR, { recursive: true, force: true });
    unlinkSync(linkPath);

    const oversizedPath = path.join(rawDirectory, 'coverage-oversized.json');
    writeFileSync(oversizedPath, '');
    truncateSync(oversizedPath, 256 * 1024 * 1024 + 1);
    assert.throws(runWriter, error => error.status === 1 && /too large/u.test(error.stderr.toString()));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('Node V8 dist coverage maps only into matching source paths and drops unmapped or escaping shards', () => {
  const sourceWorkspace = '/runner/work/codexia/codexia';
  const checkoutWorkspace = '/workspace/codexia';
  const distPath = `${sourceWorkspace}/packages/api/dist/server.js`;
  const distUrl = new URL(`file://${distPath}`).href;
  const unusedMapUrl = new URL(`file://${sourceWorkspace}/packages/api/dist/unused.js`).href;
  const report = {
    result: [{ scriptId: '1', url: distUrl, functions: [{ functionName: 'server', ranges: [], isBlockCoverage: true }] }],
    'source-map-cache': {
      [distUrl]: {
        url: 'data:application/json;base64,not-retained',
        lineLengths: [12, 10],
        data: {
          version: 3,
          sourceRoot: '..',
          sources: ['src/server.ts'],
          names: [],
          mappings: 'AAAA',
          sourcesContent: ['const privateSource = true;'],
        },
      },
      [unusedMapUrl]: {
        data: {
          version: 3,
          sourceRoot: '..',
          sources: ['src/unused.ts'],
          names: [],
          mappings: 'AAAA',
        },
      },
    },
  };
  assert.equal(remapRuntimeUrls(report, sourceWorkspace, checkoutWorkspace), 1);
  const mappedUrl = new URL(`file://${checkoutWorkspace}/packages/api/dist/server.js`).href;
  assert.equal(report.result[0].url, mappedUrl);
  assert.deepEqual(report['source-map-cache'][mappedUrl].data.sources, ['src/server.ts']);
  assert.deepEqual(report['source-map-cache'][mappedUrl].lineLengths, [12, 10]);
  assert.deepEqual(Object.keys(report['source-map-cache']), [mappedUrl], 'Unused source maps are not retained');
  assert.equal(Object.hasOwn(report['source-map-cache'][mappedUrl].data, 'sourcesContent'), false);

  const unmapped = { result: [{ url: distUrl, functions: [] }], 'source-map-cache': {} };
  assert.equal(remapRuntimeUrls(unmapped, sourceWorkspace, checkoutWorkspace), 0);
  const escaping = {
    result: [{ url: distUrl, functions: [] }],
    'source-map-cache': {
      [distUrl]: { lineLengths: [10], data: { version: 3, sourceRoot: '..', sources: ['../../../../etc/passwd'], mappings: '' } },
    },
  };
  assert.equal(remapRuntimeUrls(escaping, sourceWorkspace, checkoutWorkspace), 0);

  const browserOnly = {
    result: [
      { url: new URL(`file://${sourceWorkspace}/app/src/main.tsx`).href, functions: [] },
      { url: new URL(`file://${sourceWorkspace}/edge/frontend/src/index.ts`).href, functions: [] },
      { url: new URL(`file://${sourceWorkspace}/packages/core/src/parser.test.ts`).href, functions: [] },
      { url: new URL(`file://${sourceWorkspace}/scripts/ci/repowise-coverage/v8.mjs`).href, functions: [] },
    ],
    'source-map-cache': {},
  };
  assert.equal(remapRuntimeUrls(browserOnly, sourceWorkspace, checkoutWorkspace), 0);
});
