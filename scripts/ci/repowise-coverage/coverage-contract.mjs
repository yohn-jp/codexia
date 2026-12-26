import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { selectLatestJobArtifact } from '../evidence/artifact-selection.mjs';
import { VERIFICATION_GROUPS, VERIFICATION_TASKS } from '../impact/contract.mjs';
import { planDigest, validateVerificationPlan } from '../impact/plan.mjs';

export const NODE_COVERAGE_GROUPS = Object.freeze(Object.keys(VERIFICATION_GROUPS).filter(group => group.startsWith('unit-')));
// c8's include/exclude globs and the producer/collector whitelist describe the same source scope.
const sourceRoots = ['packages/*/src', 'modules/*/src', 'scripts'];
const sourceExtensions = ['js', 'cjs', 'mjs', 'jsx', 'ts', 'tsx'];
const testSuffixes = ['test', 'spec'];
const excludedDirectories = ['node_modules', 'dist', 'build', 'coverage'];
const ownDirectory = 'scripts/ci/repowise-coverage';
const extensionGlob = `{${sourceExtensions.join(',')}}`;
export const COVERAGE_SOURCE_PATTERNS = Object.freeze(sourceRoots.map(root => `${root}/**/*.${extensionGlob}`));
export const COVERAGE_EXCLUDE_PATTERNS = Object.freeze([
  ...testSuffixes.map(suffix => `**/*.${suffix}.${extensionGlob}`),
  '**/*.d.ts',
  ...excludedDirectories.map(directory => `**/${directory}/**`),
  `${ownDirectory}/**`,
]);

// Compile once; the producer and collector classify many source paths.
const sourcePattern = new RegExp(
  `^(?:${sourceRoots.map(root => root.replace('*', '[^/]+')).join('|')})/.*\\.(?:${sourceExtensions.join('|')})$`,
  'su',
);
const excludedSourcePattern = new RegExp(`\\.(?:(?:${testSuffixes.join('|')})\\.(?:${sourceExtensions.join('|')})|d\\.ts)$`, 'u');
const excludedDirectoryPattern = new RegExp(`(?:^|/)(?:${excludedDirectories.join('|')})(?:/|$)|^${ownDirectory}/`, 'u');

export function inRuntimeSourceScope(relative) {
  return sourcePattern.test(relative) && !excludedSourcePattern.test(relative) && !excludedDirectoryPattern.test(relative);
}

const sourceShaPattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

export function assertFirstCoverageAttempt(attempt) {
  assert.ok(attempt === 1 || attempt === '1', 'Coverage is disabled for workflow retries');
}

export function selectCoverageShardArtifacts(artifacts, jobs, identity) {
  return NODE_COVERAGE_GROUPS.map(group => ({
    group,
    coverageArtifact: selectLatestJobArtifact(`ci-repowise-coverage-${group}-attempt-1`, group, artifacts, jobs, identity),
    evidenceArtifact: selectLatestJobArtifact(`ci-evidence-${group}`, group, artifacts, jobs, identity),
  }));
}

export function assertCompleteCoveragePlan(value, identity) {
  const plan = validateVerificationPlan(value);
  assert.equal(identity.event, 'pull_request', 'Coverage upload requires a pull_request event');
  assert.equal(plan.event, 'pull_request', 'Coverage plan is not a pull request plan');
  assert.match(identity.expectedSha ?? '', sourceShaPattern, 'Expected PR head SHA is invalid');
  assert.equal(plan.sha, identity.expectedSha, 'Coverage plan does not match the exact PR head SHA');
  assert.equal(plan.mode, 'full', 'Coverage plan is not a complete full plan');
  assert.ok(
    plan.coverageReuse === undefined || plan.coverageReuse.task === 'coverage',
    'Only the unrelated static coverage task may reuse proof',
  );
  assert.deepEqual(plan.groups, Object.keys(VERIFICATION_GROUPS), 'Full coverage requires every canonical verification group');
  assert.deepEqual(
    plan.tasks,
    VERIFICATION_TASKS.filter(task => task !== 'swift-linux' || plan.tasks.includes(task)),
    'Full coverage plan omitted an unconditional verification task',
  );
  for (const group of NODE_COVERAGE_GROUPS) {
    assert.ok(plan.groups.includes(group), `Full coverage plan omitted required shard ${group}`);
    assert.ok(
      VERIFICATION_GROUPS[group].some(task => plan.tasks.includes(task)),
      `Required shard ${group} selected no tasks`,
    );
  }
  return { plan, digest: planDigest(plan) };
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function c8ReportArgs(mergeDirectory, reportDirectory) {
  const args = [
    'report',
    '--all',
    '--clean=false',
    '--exclude-after-remap',
    '--temp-directory',
    mergeDirectory,
    '--reports-dir',
    reportDirectory,
    '--reporter',
    'lcov',
    '--src',
    '.',
  ];
  for (const pattern of COVERAGE_SOURCE_PATTERNS) args.push('--include', pattern);
  for (const pattern of COVERAGE_EXCLUDE_PATTERNS) args.push('--exclude', pattern);
  for (const extension of sourceExtensions) args.push('--extension', `.${extension}`);
  return args;
}

export function c8ReporterEnvironment(env) {
  const reporterEnv = { ...env, NODE_V8_COVERAGE: '' };
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']) {
    delete reporterEnv[key];
  }
  return reporterEnv;
}

export function expectedCoverageTasks(plan, group) {
  assert.ok(NODE_COVERAGE_GROUPS.includes(group), 'Unknown runtime coverage shard');
  return VERIFICATION_GROUPS[group].filter(task => plan.tasks.includes(task));
}

export function assertCoverageRunIdentity(run, { runId, sourceSha }) {
  assert.ok(run && typeof run === 'object' && !Array.isArray(run), 'Verify run metadata is invalid');
  assert.equal(String(run.id), String(runId), 'Coverage workflow run ID mismatch');
  assert.equal(run.path, '.github/workflows/verify.yml', 'Coverage producer workflow mismatch');
  assert.equal(run.event, 'pull_request', 'Coverage producer run event mismatch');
  assert.equal(run.head_sha, sourceSha, 'Coverage workflow run does not match exact PR head');
  // The current run is necessarily still in progress while its optional reporter job runs.
  // needs.unit and needs.certification are the source of successful execution evidence.
  return run;
}

export function assertCoverageShardManifest(manifest, { plan, digest, runId, attempt, group }) {
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'Coverage shard manifest is invalid');
  assert.deepEqual(
    Object.keys(manifest).sort(),
    [
      'format',
      'sourceSha',
      'planDigest',
      'workflowRunId',
      'workflowAttempt',
      'workflowJob',
      'group',
      'tasks',
      'workspace',
      'reportDigest',
      'rawFileCount',
      'scriptCount',
      'totalBytes',
      'rawFiles',
    ].sort(),
    'Coverage shard manifest schema mismatch',
  );
  assert.equal(manifest.format, 'codexia-repowise-coverage-shard/v1', 'Unknown coverage shard manifest format');
  assert.equal(manifest.sourceSha, plan.sha, 'Coverage shard source SHA mismatch');
  assert.equal(manifest.planDigest, digest, 'Coverage shard plan digest mismatch');
  assert.equal(manifest.workflowRunId, Number(runId), 'Coverage shard run ID mismatch');
  assert.equal(manifest.workflowAttempt, Number(attempt), 'Coverage shard attempt mismatch');
  assert.equal(manifest.workflowJob, 'unit', 'Coverage shard producer job mismatch');
  assert.equal(manifest.group, group, 'Coverage shard group mismatch');
  assert.deepEqual(manifest.tasks, expectedCoverageTasks(plan, group), 'Coverage shard task inventory mismatch');
  assert.ok(typeof manifest.workspace === 'string' && manifest.workspace.startsWith('/'), 'Coverage shard workspace is invalid');
  assert.match(manifest.reportDigest, digestPattern, 'Coverage producer report digest is invalid');
  assert.ok(Number.isSafeInteger(manifest.rawFileCount) && manifest.rawFileCount > 0, 'Coverage shard contains no V8 files');
  assert.ok(Number.isSafeInteger(manifest.scriptCount) && manifest.scriptCount > 0, 'Coverage shard contains no V8 script records');
  assert.ok(
    Number.isSafeInteger(manifest.totalBytes) && manifest.totalBytes > 0 && manifest.totalBytes <= 256 * 1024 * 1024,
    'Coverage shard raw data size is invalid',
  );
  assert.ok(
    Array.isArray(manifest.rawFiles) && manifest.rawFiles.length === manifest.rawFileCount,
    'Coverage shard raw file inventory is incomplete',
  );
  const files = new Set();
  let totalBytes = 0;
  for (const entry of manifest.rawFiles) {
    assert.ok(entry && typeof entry === 'object', 'Coverage raw file entry is invalid');
    assert.deepEqual(Object.keys(entry).sort(), ['path', 'bytes', 'sha256', 'scripts'].sort(), 'Coverage raw file schema mismatch');
    assert.match(entry.path, /^coverage-[A-Za-z0-9-]+\.json$/u, 'Coverage raw path is invalid');
    assert.ok(!files.has(entry.path), 'Duplicate coverage raw path');
    files.add(entry.path);
    assert.ok(Number.isSafeInteger(entry.bytes) && entry.bytes > 0, 'Coverage raw file size is invalid');
    assert.match(entry.sha256, digestPattern, 'Coverage raw file digest is invalid');
    assert.ok(Number.isSafeInteger(entry.scripts) && entry.scripts > 0, 'Coverage raw file has no scripts');
    totalBytes += entry.bytes;
  }
  assert.equal(totalBytes, manifest.totalBytes, 'Coverage shard byte total mismatch');
  assert.equal(
    manifest.rawFiles.reduce((sum, entry) => sum + entry.scripts, 0),
    manifest.scriptCount,
    'Coverage shard script total mismatch',
  );
  return files;
}
