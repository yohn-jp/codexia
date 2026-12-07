import test from 'node:test';
import assert from 'node:assert/strict';
import { assertCompleteTaskInputProofSet, assertTaskProducerInventory, assertTrustedCertifiedSourceTaskInputProof, assertTrustedTaskInputProof, sanitizeProducerArguments, selectEquivalentTaskProofs } from './input-proof.mjs';
import { createVerificationPlan, planDigest as createPlanDigest, validateVerificationPlan } from '../impact/plan.mjs';
import { VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { taskGroup, taskWorkflowJob } from './task-inputs.mjs';

const sourceSha = 'a'.repeat(40);
const planDigest = 'b'.repeat(64);
const dimensions = ['source', 'tests', 'dependencies', 'environment', 'toolchain', 'recipe', 'producers'];

function proof(task, overrides = {}) {
  return {
    format: 'codexia-ci-task-input-proof/v2',
    task,
    mode: 'static-coverage',
    status: 'passed',
    sourceSha,
    planDigest,
    workflowRunId: 42,
    workflowAttempt: 1,
    workflowJob: 'types',
    runtime: { platform: 'linux', arch: 'x64', nodeVersion: 'v24.22.3', execPath: '/opt/node/bin/node',
      cwd: '/home/runner/work/codexia/codexia', imageOS: 'ubuntu24', imageVersion: '20261115.1' },
    inputClosure: Object.fromEntries(dimensions.map(name => [name, name.charCodeAt(0).toString(16).padStart(64, '0')])),
    ...overrides,
  };
}

test('complete task proofs require every declared input dimension and exact run identity', () => {
  const proofs = [proof('unit-contracts'), proof('build-core')];
  assert.doesNotThrow(() => assertCompleteTaskInputProofSet({
    tasks: ['unit-contracts', 'build-core'], proofs, sourceSha, planDigest,
    workflowRunId: 42, workflowAttempt: 1,
  }));
  const incomplete = proof('unit-contracts', { inputClosure: { source: '0'.repeat(64) } });
  assert.throws(() => assertCompleteTaskInputProofSet({
    tasks: ['unit-contracts'], proofs: [incomplete], sourceSha, planDigest,
    workflowRunId: 42, workflowAttempt: 1,
  }), /input closure/);
  assert.throws(() => assertCompleteTaskInputProofSet({
    tasks: ['unit-contracts'], proofs: [proof('unit-contracts', { workflowAttempt: 2 })], sourceSha, planDigest,
    workflowRunId: 42, workflowAttempt: 1,
  }), /attempt/);
});

test('task proof selection fails closed on missing, duplicate, stale, or changed evidence', () => {
  const baseline = [proof('unit-contracts'), proof('build-core')];
  const candidate = [proof('unit-contracts'), proof('build-core')];
  assert.deepEqual(selectEquivalentTaskProofs({
    tasks: ['unit-contracts', 'build-core'], baseline, candidate,
    baselineIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
    candidateIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
  }), ['unit-contracts', 'build-core']);
  assert.throws(() => selectEquivalentTaskProofs({
    tasks: ['unit-contracts', 'build-core'], baseline, candidate: candidate.slice(0, 1),
    baselineIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
    candidateIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
  }), /task proof inventory/);
  assert.throws(() => selectEquivalentTaskProofs({
    tasks: ['unit-contracts', 'build-core'], baseline: [...baseline, baseline[0]], candidate,
    baselineIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
    candidateIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
  }), /task proof inventory/);
  assert.throws(() => selectEquivalentTaskProofs({
    tasks: ['unit-contracts', 'build-core'], baseline, candidate: [proof('unit-contracts'), proof('build-core', { sourceSha: 'c'.repeat(40) })],
    baselineIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
    candidateIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
  }), /source mismatch/);
  const changed = [proof('unit-contracts'), proof('build-core', { inputClosure: {
    ...proof('build-core').inputClosure, environment: 'f'.repeat(64),
  } })];
  assert.deepEqual(selectEquivalentTaskProofs({
    tasks: ['unit-contracts', 'build-core'], baseline, candidate: changed,
    baselineIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
    candidateIdentity: { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 1 },
  }), ['unit-contracts']);
});

test('task proof trust requires an exact successful main run, matching job attempt, and immutable artifact', () => {
  const identity = { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 2 };
  const inputProof = proof('coverage', { workflowAttempt: 2 });
  const run = { id: 42, workflow_id: 7, event: 'push', head_branch: 'main', head_sha: sourceSha,
    run_attempt: 2, status: 'completed', conclusion: 'success', repository: { id: 9 } };
  const job = { id: 84, run_id: 42, run_attempt: 2, head_sha: sourceSha, name: 'types-tests',
    status: 'completed', conclusion: 'success' };
  const artifact = { id: 91, name: 'ci-evidence-types-tests', digest: `sha256:${'c'.repeat(64)}`, expired: false,
    workflow_run: { id: 42, head_sha: sourceSha } };
  assert.doesNotThrow(() => assertTrustedTaskInputProof({ inputProof, identity, run, job, artifact,
    expected: { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types', artifactName: 'ci-evidence-types-tests', artifactId: 91, artifactDigest: artifact.digest } }));
  assert.throws(() => assertTrustedTaskInputProof({ inputProof, identity, run: { ...run, conclusion: 'failure' }, job, artifact,
    expected: { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types', artifactName: 'ci-evidence-types-tests', artifactId: 91, artifactDigest: artifact.digest } }), /main run did not succeed/);
  assert.throws(() => assertTrustedTaskInputProof({ inputProof, identity, run, job: { ...job, run_attempt: 1 }, artifact,
    expected: { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types', artifactName: 'ci-evidence-types-tests', artifactId: 91, artifactDigest: artifact.digest } }), /job attempt mismatch/);
  assert.throws(() => assertTrustedTaskInputProof({ inputProof, identity, run, job, artifact: { ...artifact, expired: true },
    expected: { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types', artifactName: 'ci-evidence-types-tests', artifactId: 91, artifactDigest: artifact.digest } }), /artifact is expired/);
  assert.throws(() => assertTrustedTaskInputProof({ inputProof: { ...inputProof, workflowJob: 'types-tests' }, identity, run, job, artifact,
    expected: { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types', artifactName: 'ci-evidence-types-tests', artifactId: 91, artifactDigest: artifact.digest } }), /workflow job ID mismatch/);
});

test('task proof trust rejects a different run attempt and an artifact from another run or source', () => {
  const identity = { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 2 };
  const inputProof = proof('coverage', { workflowAttempt: 2 });
  const run = { id: 42, workflow_id: 7, event: 'push', head_branch: 'main', head_sha: sourceSha,
    run_attempt: 2, status: 'completed', conclusion: 'success', repository: { id: 9 } };
  const job = { id: 84, run_id: 42, run_attempt: 2, head_sha: sourceSha, name: 'types-tests',
    status: 'completed', conclusion: 'success' };
  const artifact = { id: 91, name: 'ci-evidence-types-tests', digest: `sha256:${'c'.repeat(64)}`, expired: false,
    workflow_run: { id: 42, head_sha: sourceSha } };
  const expected = { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types',
    artifactName: 'ci-evidence-types-tests', artifactId: 91, artifactDigest: artifact.digest };
  const trust = overrides => assertTrustedTaskInputProof({ inputProof, identity, run, job, artifact, expected, ...overrides });
  assert.doesNotThrow(() => trust({}));
  assert.throws(() => trust({ run: { ...run, run_attempt: 1 } }), /run attempt mismatch/);
  assert.throws(() => trust({ artifact: { ...artifact, workflow_run: { id: 43, head_sha: sourceSha } } }), /artifact run mismatch/);
  assert.throws(() => trust({ artifact: { ...artifact, workflow_run: { id: 42, head_sha: 'd'.repeat(40) } } }), /artifact source mismatch/);
});

/** Matches the contract message on the first line; `assert.equal` appends its own value diff after it. */
const rejectsWith = message => error => error.message.split('\n')[0] === message;
const withValue = (base, path, value) => {
  const copy = structuredClone(base);
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((object, key) => object[key], copy)[last] = value;
  return copy;
};

test('main task proof trust rejects every single field that stops binding the proof to its run, job and artifact', () => {
  const identity = { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 2 };
  const valid = {
    inputProof: proof('coverage', { workflowAttempt: 2 }),
    run: { id: 42, workflow_id: 7, event: 'push', head_branch: 'main', head_sha: sourceSha,
      run_attempt: 2, status: 'completed', conclusion: 'success', repository: { id: 9 } },
    job: { id: 84, run_id: 42, run_attempt: 2, head_sha: sourceSha, name: 'types-tests',
      status: 'completed', conclusion: 'success' },
    artifact: { id: 91, name: 'ci-evidence-types-tests', digest: `sha256:${'c'.repeat(64)}`, expired: false,
      workflow_run: { id: 42, head_sha: sourceSha } },
    expected: { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types',
      artifactName: 'ci-evidence-types-tests', artifactId: 91, artifactDigest: `sha256:${'c'.repeat(64)}` },
  };
  const trust = parts => assertTrustedTaskInputProof({ identity, ...parts });
  assert.doesNotThrow(() => trust(valid));
  const other = 'd'.repeat(40);
  const cases = [
    ['run.id', 43, 'Task proof run ID mismatch'],
    ['run.workflow_id', 8, 'Task proof workflow mismatch'],
    ['run.repository.id', 10, 'Task proof repository mismatch'],
    ['run.head_sha', other, 'Task proof source mismatch'],
    ['run.event', 'pull_request', 'Task proof is not from a main push'],
    ['run.head_branch', 'feature', 'Task proof branch mismatch'],
    ['run.status', 'in_progress', 'Task proof main run is unfinished'],
    ['job.id', 0, 'Invalid task proof job ID'],
    ['job.run_id', 43, 'Task proof job run mismatch'],
    ['job.head_sha', other, 'Task proof job source mismatch'],
    ['job.name', 'unit-core', 'Task proof job name mismatch'],
    ['job.status', 'in_progress', 'Task proof job is unfinished'],
    ['job.conclusion', 'failure', 'Task proof job did not succeed'],
    ['inputProof.task', 'unit-core', 'Task proof task mismatch'],
    ['inputProof.format', 'codexia-ci-task-input-proof/v1', 'Unknown task input proof format'],
    ['inputProof.status', 'failed', 'Task input proof did not pass'],
    ['artifact.id', 92, 'Task proof artifact ID mismatch'],
    ['artifact.name', 'ci-evidence-other', 'Task proof artifact name mismatch'],
    ['artifact.digest', `sha256:${'e'.repeat(64)}`, 'Task proof artifact digest mismatch'],
    ['expected.workflowId', 0, 'Invalid expected workflow'],
    ['expected.jobName', '', 'Invalid expected task job'],
    ['expected.workflowJob', 'not a job', 'Invalid expected workflow job ID'],
    ['expected.artifactName', '', 'Invalid expected proof artifact'],
  ];
  for (const [path, value, message] of cases) {
    const [part, ...rest] = path.split('.');
    assert.throws(() => trust({ ...valid, [part]: withValue(valid[part], rest.join('.'), value) }), rejectsWith(message), path);
  }
  const malformed = `sha256:${'z'.repeat(64)}`;
  assert.throws(() => trust({ ...valid, artifact: { ...valid.artifact, digest: malformed },
    expected: { ...valid.expected, artifactDigest: malformed } }), rejectsWith('Task proof artifact digest is invalid'));
});

test('certified PR task proof trust rejects every single field that stops binding the proof to its exact source and main certification', () => {
  const identity = { sourceSha: 'f'.repeat(40), planDigest, workflowRunId: 52, workflowAttempt: 1 };
  const certificationStep = { name: 'Certify reused merged PR proof', conclusion: 'success' };
  const valid = {
    inputProof: proof('coverage', { sourceSha: identity.sourceSha, workflowRunId: 52, workflowAttempt: 1 }),
    sourceRun: { id: 52, workflow_id: 7, path: '.github/workflows/verify.yml', repository: { id: 9 },
      head_repository: { id: 9 }, head_sha: identity.sourceSha, event: 'pull_request', run_attempt: 1,
      status: 'completed', conclusion: 'success' },
    job: { id: 84, run_id: 52, run_attempt: 1, head_sha: identity.sourceSha, name: 'types-tests',
      status: 'completed', conclusion: 'success' },
    artifact: { id: 91, name: 'ci-evidence-types-tests', digest: `sha256:${'c'.repeat(64)}`, expired: false,
      workflow_run: { id: 52, head_sha: identity.sourceSha } },
    mainRun: { id: 53, workflow_id: 7, repository: { id: 9 }, head_sha: sourceSha, event: 'push',
      head_branch: 'main', run_attempt: 3, status: 'completed', conclusion: 'success' },
    certificationJob: { id: 85, run_id: 53, run_attempt: 3, head_sha: sourceSha, name: 'certification',
      status: 'completed', conclusion: 'success' },
    certificationStep,
    certification: { sourceSha, workflowRunId: 53, workflowAttempt: 3, workflowId: 7, repositoryId: 9,
      jobId: 85, step: certificationStep.name },
    expected: { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types', jobId: 84,
      artifactId: 91, artifactName: 'ci-evidence-types-tests', artifactDigest: `sha256:${'c'.repeat(64)}` },
  };
  const trust = parts => assertTrustedCertifiedSourceTaskInputProof({ identity, ...parts });
  assert.doesNotThrow(() => trust(valid));
  const other = 'd'.repeat(40);
  const cases = [
    ['inputProof.task', 'unit-core', 'Certified task proof task mismatch'],
    ['inputProof.status', 'failed', 'Task input proof did not pass'],
    ['inputProof.workflowJob', 'unit', 'Certified source proof workflow job ID mismatch'],
    ['sourceRun.id', 53, 'Certified source proof run mismatch'],
    ['sourceRun.workflow_id', 8, 'Certified source proof workflow mismatch'],
    ['sourceRun.path', '.github/workflows/other.yml', 'Certified source proof workflow path mismatch'],
    ['sourceRun.repository.id', 10, 'Certified source proof repository mismatch'],
    ['sourceRun.head_repository.id', 10, 'Certified source proof is from a foreign repository'],
    ['sourceRun.head_sha', other, 'Certified source proof SHA mismatch'],
    ['sourceRun.event', 'push', 'Certified source proof is not from a pull request'],
    ['sourceRun.status', 'in_progress', 'Certified source proof run is unfinished'],
    ['sourceRun.conclusion', 'failure', 'Certified source proof run did not succeed'],
    ['sourceRun.run_attempt', 2, 'Certified source proof attempt mismatch'],
    ['job.id', 86, 'Certified task proof job ID mismatch'],
    ['job.run_id', 53, 'Certified task proof job run mismatch'],
    ['job.run_attempt', 2, 'Certified task proof job attempt mismatch'],
    ['job.head_sha', other, 'Certified task proof job source mismatch'],
    ['job.name', 'unit-core', 'Certified task proof job name mismatch'],
    ['job.status', 'in_progress', 'Certified task proof job is unfinished'],
    ['job.conclusion', 'failure', 'Certified task proof job did not succeed'],
    ['artifact.id', 92, 'Certified task proof artifact ID mismatch'],
    ['artifact.name', 'ci-evidence-other', 'Certified task proof artifact name mismatch'],
    ['artifact.digest', `sha256:${'e'.repeat(64)}`, 'Certified task proof artifact digest mismatch'],
    ['artifact.expired', true, 'Certified task proof artifact is expired'],
    ['artifact.workflow_run.id', 53, 'Certified task proof artifact run mismatch'],
    ['artifact.workflow_run.head_sha', other, 'Certified task proof artifact source mismatch'],
    ['certification', null, 'Main certification identity missing from task proof'],
    ['mainRun.id', 54, 'Main task certification run mismatch'],
    ['mainRun.workflow_id', 8, 'Main task certification workflow mismatch'],
    ['mainRun.repository.id', 10, 'Main task certification repository mismatch'],
    ['mainRun.head_sha', other, 'Main task certification source mismatch'],
    ['mainRun.event', 'pull_request', 'Task proof certification is not from a main push'],
    ['mainRun.head_branch', 'feature', 'Task proof certification branch mismatch'],
    ['mainRun.status', 'in_progress', 'Main task certification run is unfinished'],
    ['mainRun.conclusion', 'failure', 'Main task certification run did not succeed'],
    ['mainRun.run_attempt', 4, 'Main task certification attempt mismatch'],
    ['certificationJob.id', 86, 'Main certification job ID mismatch'],
    ['certificationJob.run_id', 54, 'Main certification job run mismatch'],
    ['certificationJob.run_attempt', 4, 'Main certification job attempt mismatch'],
    ['certificationJob.head_sha', other, 'Main certification job source mismatch'],
    ['certificationJob.name', 'unit', 'Unexpected main certification job'],
    ['certificationJob.status', 'in_progress', 'Main certification job is unfinished'],
    ['certificationJob.conclusion', 'failure', 'Main certification job did not succeed'],
    ['certificationStep.name', 'Another step', 'Unexpected main task certification step'],
    ['certificationStep.conclusion', 'skipped', 'Main task proof was not certified'],
  ];
  for (const [path, value, message] of cases) {
    const [part, ...rest] = path.split('.');
    const next = rest.length === 0 ? value : withValue(valid[part], rest.join('.'), value);
    assert.throws(() => trust({ ...valid, [part]: next }), rejectsWith(message), path);
  }
});

test('task execution proof trust accepts a non-coverage task only from its exact main evidence artifact', () => {
  const identity = { sourceSha, planDigest, workflowRunId: 42, workflowAttempt: 2 };
  const inputProof = proof('unit-core', { workflowAttempt: 2, workflowJob: 'unit', mode: 'task-execution' });
  const run = { id: 42, workflow_id: 7, event: 'push', head_branch: 'main', head_sha: sourceSha,
    run_attempt: 2, status: 'completed', conclusion: 'success', repository: { id: 9 } };
  const job = { id: 84, run_id: 42, run_attempt: 2, head_sha: sourceSha, name: 'unit-core',
    status: 'completed', conclusion: 'success' };
  const artifact = { id: 91, name: 'ci-evidence-unit-core', digest: `sha256:${'c'.repeat(64)}`, expired: false,
    workflow_run: { id: 42, head_sha: sourceSha } };
  const expected = { repositoryId: 9, workflowId: 7, task: 'unit-core', jobName: 'unit-core', workflowJob: 'unit',
    artifactName: 'ci-evidence-unit-core', artifactId: 91, artifactDigest: artifact.digest };
  assert.doesNotThrow(() => assertTrustedTaskInputProof({ inputProof, identity, run, job, artifact, expected }));
  assert.throws(() => assertTrustedTaskInputProof({ inputProof: { ...inputProof, mode: 'static-coverage' },
    identity, run, job, artifact, expected }), /Unsupported reusable task input proof mode/);
  assert.throws(() => assertTrustedTaskInputProof({ inputProof, identity, run, job, artifact,
    expected: { ...expected, artifactDigest: `sha256:${'d'.repeat(64)}` } }), /artifact digest mismatch/);
});

test('only selected coverage can reuse certified evidence; omitted tasks require no receipts', () => {
  const base = 'd'.repeat(40);
  const receipt = { task: 'coverage', sourceSha: base, proofSourceSha: base, planDigest: 'e'.repeat(64), workflowRunId: 42,
    workflowAttempt: 1, workflowId: 7, repositoryId: 9, jobId: 84, workflowJob: 'types',
    artifactId: 91, artifactName: 'ci-evidence-types-tests', artifactDigest: `sha256:${'c'.repeat(64)}`,
    inputClosure: proof('coverage').inputClosure, runtime: proof('coverage').runtime,
    certification: { sourceSha: base, workflowRunId: 42, workflowAttempt: 1, workflowId: 7, repositoryId: 9,
      jobId: 85, step: 'Certify every required exact-source matrix element' } };
  for (const files of [['package.json'], ['docs/README.md']]) {
    const plan = createVerificationPlan({ files, event: 'pull_request', sha: sourceSha, base });
    const reusedPlan = { ...plan, coverageReuse: receipt };
    assert.doesNotThrow(() => validateVerificationPlan(plan), 'Proofs must not be mandatory for impact selection');
    assert.doesNotThrow(() => validateVerificationPlan(reusedPlan));
    assert.equal(createPlanDigest(reusedPlan), createPlanDigest(plan));
    assert.throws(() => validateVerificationPlan({ ...plan, coverageReuse: { ...receipt, task: 'unit-root' } }),
      /coverage proof identity/);
    assert.throws(() => validateVerificationPlan({ ...plan, coverageReuse: { ...receipt, artifactDigest: 'invalid' } }),
      /artifact digest/);
    assert.throws(() => validateVerificationPlan({ ...plan, coverageReuse: { ...receipt, omitted: {} } }),
      /coverage reuse receipt schema/);
    assert.throws(() => validateVerificationPlan({ ...plan, taskInputReuse: { omitted: {} } }),
      /canonical impact rules/);
  }
});

test('a PR task proof is trusted only through a successful exact-main certification', () => {
  const identity = { sourceSha: 'f'.repeat(40), planDigest, workflowRunId: 52, workflowAttempt: 1 };
  const inputProof = proof('coverage', { sourceSha: identity.sourceSha, workflowRunId: 52, workflowAttempt: 1 });
  const sourceRun = { id: 52, workflow_id: 7, path: '.github/workflows/verify.yml', repository: { id: 9 },
    head_repository: { id: 9 }, head_sha: identity.sourceSha, event: 'pull_request', run_attempt: 1,
    status: 'completed', conclusion: 'success' };
  const job = { id: 84, run_id: 52, run_attempt: 1, head_sha: identity.sourceSha, name: 'types-tests',
    status: 'completed', conclusion: 'success' };
  const artifact = { id: 91, name: 'ci-evidence-types-tests', digest: `sha256:${'c'.repeat(64)}`, expired: false,
    workflow_run: { id: 52, head_sha: identity.sourceSha } };
  const mainRun = { id: 53, workflow_id: 7, repository: { id: 9 }, head_sha: sourceSha, event: 'push',
    head_branch: 'main', run_attempt: 3, status: 'completed', conclusion: 'success' };
  const certificationJob = { id: 85, run_id: 53, run_attempt: 3, head_sha: sourceSha, name: 'certification',
    status: 'completed', conclusion: 'success' };
  const certificationStep = { name: 'Certify reused merged PR proof', conclusion: 'success' };
  const certification = { sourceSha, workflowRunId: 53, workflowAttempt: 3, workflowId: 7, repositoryId: 9,
    jobId: 85, step: certificationStep.name };
  const expected = { repositoryId: 9, workflowId: 7, jobName: 'types-tests', workflowJob: 'types', jobId: 84,
    artifactId: 91, artifactName: 'ci-evidence-types-tests', artifactDigest: artifact.digest };
  assert.doesNotThrow(() => assertTrustedCertifiedSourceTaskInputProof({ inputProof, identity, sourceRun, job,
    artifact, mainRun, certificationJob, certificationStep, certification, expected }));
  assert.throws(() => assertTrustedCertifiedSourceTaskInputProof({ inputProof, identity, sourceRun, job,
    artifact, mainRun: { ...mainRun, conclusion: 'failure' }, certificationJob, certificationStep, certification, expected }), /Main task certification run did not succeed/);
  assert.throws(() => assertTrustedCertifiedSourceTaskInputProof({ inputProof, identity, sourceRun, job,
    artifact, mainRun, certificationJob, certificationStep: { ...certificationStep, conclusion: 'failure' }, certification, expected }), /Main task proof was not certified/);
});

test('report-only producer inventory binds exact source, run, job, and selected task invocation inventory', () => {
  const plan = createVerificationPlan({ files: null, event: 'push', sha: sourceSha });
  const tasks = VERIFICATION_GROUPS['unit-core'].filter(task => plan.tasks.includes(task));
  const digest = createPlanDigest(plan);
  const workflowIdentity = {
    workflowRunId: 501, workflowAttempt: 2, workflowJob: 'unit',
    workflowRef: 'yohn-jp/codexia/.github/workflows/verify.yml@refs/heads/main', workflowSha: sourceSha,
  };
  const taskInputProof = proof('unit-contracts', { planDigest: digest, workflowRunId: 501, workflowAttempt: 2,
    workflowJob: 'unit', mode: 'task-execution', runtime: { platform: 'linux', arch: 'x64', nodeVersion: 'v24.22.3',
      execPath: '/opt/node/bin/node', cwd: '/home/runner/work/codexia/codexia', imageOS: 'ubuntu24', imageVersion: '20261115.1' } });
  const report = {
    group: 'unit-core', sha: sourceSha, planDigest: digest,
    ...workflowIdentity,
    results: tasks.map((task, i) => ({
      task, status: 'passed', seconds: i + 1,
       invocations: [{ executable: '/opt/node/bin/node', arguments: ['scripts/ci/execution/workspace.mjs', 'unit', task.slice(5)], environmentKeys: [] }],
      ...(task === 'unit-contracts' ? { inputProof: taskInputProof } : {}),
    })),
  };
  const inventory = {
    format: 'codexia-ci-task-producer-inventory/v1',
    group: 'unit-core', sourceSha, planDigest: digest,
    ...workflowIdentity,
    runner: { os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261115.1', nodeVersion: 'v24.22.3' },
    selectedTasks: tasks,
    groupInvocations: [],
    taskInvocations: report.results.map(({ task, status, invocations, inputProof }) => ({ task, status, invocations, ...(inputProof ? { inputProof } : {}) })),
  };
  assert.doesNotThrow(() => assertTaskProducerInventory({ plan, report, inventory }));
  assert.throws(() => assertTaskProducerInventory({ plan, report, inventory: { ...inventory, workflowAttempt: 1 } }), /Attempt/);
  assert.throws(() => assertTaskProducerInventory({ plan, report, inventory: { ...inventory, selectedTasks: tasks.slice(0, 1) } }), /inventory/);
  const unbound = { ...report, results: report.results.map((item, i) => i ? item : { ...item, invocations: [] }) };
  assert.throws(() => assertTaskProducerInventory({ plan, report: unbound, inventory }), /invocation/);
});

test('producer inventory rejects every single field that stops binding it to its report, plan, runner and task proof', () => {
  const plan = createVerificationPlan({ files: null, event: 'push', sha: sourceSha });
  const tasks = VERIFICATION_GROUPS['unit-core'].filter(task => plan.tasks.includes(task));
  const digest = createPlanDigest(plan);
  const workflowIdentity = {
    workflowRunId: 501, workflowAttempt: 2, workflowJob: 'unit',
    workflowRef: 'yohn-jp/codexia/.github/workflows/verify.yml@refs/heads/main', workflowSha: sourceSha,
  };
  const runtime = { platform: 'linux', arch: 'x64', nodeVersion: 'v24.22.3', execPath: '/opt/node/bin/node',
    cwd: '/home/runner/work/codexia/codexia', imageOS: 'ubuntu24', imageVersion: '20261115.1' };
  const taskInputProof = proof('unit-contracts', { planDigest: digest, workflowRunId: 501, workflowAttempt: 2,
    workflowJob: 'unit', mode: 'task-execution', runtime });
  const baseReport = {
    group: 'unit-core', sha: sourceSha, planDigest: digest, ...workflowIdentity,
    results: tasks.map((task, i) => ({
      task, status: 'passed', seconds: i + 1,
      invocations: [{ executable: '/opt/node/bin/node', arguments: ['scripts/ci/execution/workspace.mjs', 'unit', task.slice(5)], environmentKeys: [] }],
      ...(task === 'unit-contracts' ? { inputProof: taskInputProof } : {}),
    })),
  };
  const baseInventory = {
    format: 'codexia-ci-task-producer-inventory/v1', group: 'unit-core', sourceSha, planDigest: digest, ...workflowIdentity,
    runner: { os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261115.1', nodeVersion: 'v24.22.3' },
    selectedTasks: tasks, groupInvocations: [],
    taskInvocations: baseReport.results.map(({ task, status, invocations, inputProof: taskProof }) =>
      ({ task, status, invocations, ...(taskProof ? { inputProof: taskProof } : {}) })),
  };
  const proofIndex = tasks.indexOf('unit-contracts');
  assert.ok(proofIndex >= 0 && tasks.length > 1, 'the unit-core group must select the proof-carrying task and at least one other');
  const plainIndex = proofIndex === 0 ? 1 : 0;
  const other = 'd'.repeat(40);
  const both = change => ({ report, inventory }) => {
    change(report.results[proofIndex].inputProof);
    change(inventory.taskInvocations[proofIndex].inputProof);
  };
  const bothTop = (key, value) => ({ report, inventory }) => { report[key] = value; inventory[key] = value; };
  const bothTask = change => ({ report, inventory }) => {
    change(report.results[proofIndex]);
    change(inventory.taskInvocations[proofIndex]);
  };
  const cases = [
    ['inventory.format', ({ inventory }) => { inventory.format = 'codexia-ci-task-producer-inventory/v0'; }, 'Unknown producer inventory format'],
    ['inventory.group', ({ inventory }) => { inventory.group = 'unknown-group'; }, 'Invalid producer inventory group'],
    ['report.group', ({ report }) => { report.group = 'unit-api'; }, 'Producer inventory report group mismatch'],
    ['report.sha', ({ report }) => { report.sha = other; }, 'Producer inventory report source mismatch'],
    ['report.planDigest', ({ report }) => { report.planDigest = 'e'.repeat(64); }, 'Producer inventory report plan mismatch'],
    ['inventory.workflowRunId', ({ inventory }) => { inventory.workflowRunId = 502; }, 'Producer inventory workflowRunId mismatch'],
    ['inventory.workflowAttempt', ({ inventory }) => { inventory.workflowAttempt = 1; }, 'Producer inventory workflowAttempt mismatch'],
    ['inventory.workflowJob', ({ inventory }) => { inventory.workflowJob = 'types'; }, 'Producer inventory workflowJob mismatch'],
    ['inventory.workflowRef', ({ inventory }) => { inventory.workflowRef = 'other'; }, 'Producer inventory workflowRef mismatch'],
    ['inventory.workflowSha', ({ inventory }) => { inventory.workflowSha = other; }, 'Producer inventory workflowSha mismatch'],
    ['inventory.sourceSha', ({ inventory }) => { inventory.sourceSha = other; }, 'Producer inventory source mismatch'],
    ['inventory.planDigest', ({ inventory }) => { inventory.planDigest = 'e'.repeat(64); }, 'Producer inventory plan mismatch'],
    ['both.workflowRunId', bothTop('workflowRunId', 0), 'Invalid producer workflow run'],
    ['both.workflowAttempt', bothTop('workflowAttempt', 0), 'Invalid producer workflow attempt'],
    ['both.workflowJob', bothTop('workflowJob', 'not a job'), 'Invalid producer workflow job'],
    ['both.workflowRef', bothTop('workflowRef', ''), 'Missing producer workflow ref'],
    ['both.workflowSha', bothTop('workflowSha', 'not-a-sha'), 'Invalid producer workflow source'],
    ['inventory.runner', ({ inventory }) => { inventory.runner = null; }, 'Missing producer runner identity'],
    ['inventory.runner.os', ({ inventory }) => { inventory.runner.os = ''; }, 'Missing producer runner os'],
    ['inventory.runner.arch', ({ inventory }) => { inventory.runner.arch = ''; }, 'Missing producer runner arch'],
    ['inventory.runner.nodeVersion', ({ inventory }) => { inventory.runner.nodeVersion = ''; }, 'Missing producer runner nodeVersion'],
    ['inventory.runner.imageOS', ({ inventory }) => { inventory.runner.imageOS = 5; }, 'Invalid producer runner imageOS'],
    ['inventory.runner.imageVersion', ({ inventory }) => { inventory.runner.imageVersion = 5; }, 'Invalid producer runner imageVersion'],
    ['inventory.selectedTasks', ({ inventory }) => { inventory.selectedTasks = []; }, 'Producer selected-task inventory mismatch'],
    ['report.results', ({ report }) => { report.results = report.results.slice(1); }, 'Producer report task inventory mismatch'],
    ['inventory.taskInvocations missing', ({ inventory }) => { inventory.taskInvocations = undefined; }, 'Missing task invocation inventory'],
    ['inventory.taskInvocations order', ({ inventory }) => { inventory.taskInvocations.reverse(); }, 'Producer task invocation inventory mismatch'],
    ['inventory task status', ({ inventory }) => { inventory.taskInvocations[0].status = 'failed'; }, 'Producer task result mismatch'],
    ['inventory task invocations', ({ inventory }) => { inventory.taskInvocations[0].invocations = []; }, 'Producer task invocation mismatch'],
    ['inventory task input proof', ({ inventory }) => {
      inventory.taskInvocations[proofIndex].inputProof = { ...inventory.taskInvocations[proofIndex].inputProof, status: 'failed' };
    }, 'Producer task input proof mismatch'],
    ['proof.task', both(item => { item.task = 'unit-core'; }), 'Input closure task mismatch'],
    ['task not passed', bothTask(item => { item.status = 'failed'; }), 'Input closure requires a passed task'],
    ['proof.format', both(item => { item.format = 'codexia-ci-task-input-proof/v1'; }), 'Unknown task input proof format'],
    ['proof.mode', both(item => { item.mode = 'static-coverage'; }), 'Unsupported task input proof mode'],
    ['proof.status', both(item => { item.status = 'failed'; }), 'Task input proof did not pass'],
    ['proof.sourceSha', both(item => { item.sourceSha = other; }), 'Task input proof source mismatch'],
    ['proof.planDigest', both(item => { item.planDigest = 'e'.repeat(64); }), 'Task input proof plan mismatch'],
    ['proof.workflowRunId', both(item => { item.workflowRunId = 502; }), 'Task input proof run mismatch'],
    ['proof.workflowAttempt', both(item => { item.workflowAttempt = 1; }), 'Task input proof attempt mismatch'],
    ['proof.workflowJob', both(item => { item.workflowJob = 'types'; }), 'Task input proof job mismatch'],
    ['proof.runtime', both(item => { item.runtime = null; }), 'Missing task input proof runtime'],
    ['proof.runtime.platform', both(item => { item.runtime = { ...item.runtime, platform: '' }; }), 'Missing task input proof runtime platform'],
    ['proof.runtime.execPath relative', both(item => { item.runtime = { ...item.runtime, execPath: 'bin/node' }; }), 'Task input proof runtime paths must be absolute'],
    ['proof.runtime.cwd relative', both(item => { item.runtime = { ...item.runtime, cwd: 'work' }; }), 'Task input proof runtime paths must be absolute'],
    ['proof.runtime.imageOS', both(item => { item.runtime = { ...item.runtime, imageOS: 5 }; }), 'Invalid task input proof runtime imageOS'],
    ['proof.inputClosure missing', both(item => { item.inputClosure = null; }), 'Missing task input closure'],
    ['proof.inputClosure incomplete', both(item => { delete item.inputClosure.producers; }), 'Incomplete task input closure'],
    ['proof.inputClosure digest', both(item => { item.inputClosure.source = 'not-a-digest'; }), 'Invalid source input closure digest'],
    ['proof.runtime.nodeVersion', both(item => { item.runtime = { ...item.runtime, nodeVersion: 'v1.0.0' }; }), 'Task input proof Node runtime mismatch'],
    ['proof.runtime.imageOS mismatch', both(item => { item.runtime = { ...item.runtime, imageOS: 'ubuntu22' }; }), 'Task input proof image OS mismatch'],
    ['proof.runtime.imageVersion mismatch', both(item => { item.runtime = { ...item.runtime, imageVersion: '1' }; }), 'Task input proof image version mismatch'],
    ['proof.runtime.platform mismatch', both(item => { item.runtime = { ...item.runtime, platform: 'darwin' }; }), 'Task input proof platform mismatch'],
    ['proof.runtime.arch mismatch', both(item => { item.runtime = { ...item.runtime, arch: 'arm64' }; }), 'Task input proof architecture mismatch'],
    ['non-canonical runner invocation', bothTask(item => { item.invocations = []; }), 'Task input proof invocation does not match the canonical runner'],
    ['group invocations missing', ({ inventory }) => { inventory.groupInvocations = undefined; }, 'Missing group invocation inventory'],
    ['group invocation shape', ({ inventory }) => { inventory.groupInvocations = [null]; }, 'Invalid group invocation'],
    ['group invocation executable', ({ inventory }) => {
      inventory.groupInvocations = [{ executable: '', arguments: [], environmentKeys: [] }];
    }, 'Invalid group executable'],
    ['group invocation arguments', ({ inventory }) => {
      inventory.groupInvocations = [{ executable: '/opt/node/bin/node', arguments: [1], environmentKeys: [] }];
    }, 'Invalid group arguments'],
    ['group invocation environment keys', ({ inventory }) => {
      inventory.groupInvocations = [{ executable: '/opt/node/bin/node', arguments: [], environmentKeys: [1] }];
    }, 'Invalid group environment inventory'],
    ['group invocation duplicate environment key', ({ inventory }) => {
      inventory.groupInvocations = [{ executable: '/opt/node/bin/node', arguments: [], environmentKeys: ['PATH', 'PATH'] }];
    }, 'Duplicate group environment key'],
    ['task invocations missing', ({ report, inventory }) => {
      report.results[plainIndex].invocations = undefined;
      inventory.taskInvocations[plainIndex].invocations = undefined;
    }, `Missing ${tasks[plainIndex]} invocation inventory`],
  ];
  assert.doesNotThrow(() => assertTaskProducerInventory({ plan, report: baseReport, inventory: baseInventory }));
  const docsPlan = createVerificationPlan({ files: ['docs/README.md'], event: 'pull_request', sha: sourceSha, base: other });
  assert.ok(!docsPlan.groups.includes('unit-core'), 'a documentation-only plan must not select the unit-core group');
  assert.throws(() => assertTaskProducerInventory({ plan: docsPlan, report: baseReport, inventory: baseInventory }),
    rejectsWith('Producer inventory group is not selected'));
  assert.throws(() => assertTaskProducerInventory({ plan, report: baseReport, inventory: null }),
    rejectsWith('Missing producer inventory'));
  for (const [label, change, message] of cases) {
    const copy = structuredClone({ report: baseReport, inventory: baseInventory });
    change(copy);
    assert.throws(() => assertTaskProducerInventory({ plan, report: copy.report, inventory: copy.inventory }), rejectsWith(message), label);
  }
});

test('report-only coverage input closure is accepted only for the full-plan static task and exact workflow identity', () => {
  const plan = createVerificationPlan({ files: null, event: 'push', sha: sourceSha });
  const tasks = VERIFICATION_GROUPS['types-tests'].filter(task => plan.tasks.includes(task));
  const digest = createPlanDigest(plan);
  const workflowIdentity = {
    workflowRunId: 701, workflowAttempt: 1, workflowJob: 'types',
    workflowRef: 'yohn-jp/codexia/.github/workflows/verify.yml@refs/heads/main', workflowSha: sourceSha,
  };
  const runtime = { platform: 'linux', arch: 'x64', nodeVersion: 'v24.22.3', execPath: '/opt/node/bin/node',
    cwd: '/home/runner/work/codexia/codexia', imageOS: 'ubuntu24', imageVersion: '20261115.1' };
  const inputProof = {
    format: 'codexia-ci-task-input-proof/v2', task: 'coverage', mode: 'static-coverage', status: 'passed', runtime,
    sourceSha, planDigest: digest, workflowRunId: 701, workflowAttempt: 1, workflowJob: 'types',
    inputClosure: Object.fromEntries(dimensions.map(name => [name, name.charCodeAt(0).toString(16).padStart(64, '0')])),
  };
  const report = {
    group: 'types-tests', sha: sourceSha, planDigest: digest, ...workflowIdentity,
    results: tasks.map(task => ({ task, status: 'passed', seconds: 1,
      invocations: [{ executable: 'node', arguments: ['scripts/ci/execution/workspace.mjs', task === 'coverage' ? 'coverage' : 'test-types'], environmentKeys: [] }],
      ...(task === 'coverage' ? { inputProof } : {}),
    })),
  };
  const inventory = {
    format: 'codexia-ci-task-producer-inventory/v1', group: 'types-tests', sourceSha, planDigest: digest, ...workflowIdentity,
    runner: { os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261115.1', nodeVersion: 'v24.22.3' },
    selectedTasks: tasks, groupInvocations: [],
    taskInvocations: report.results.map(({ task, status, invocations, inputProof }) => ({ task, status, invocations, ...(inputProof ? { inputProof } : {}) })),
  };
  assert.doesNotThrow(() => assertTaskProducerInventory({ plan, report, inventory }));
  const missingRuntime = structuredClone(inventory);
  delete missingRuntime.taskInvocations.find(item => item.task === 'coverage').inputProof.runtime;
  assert.throws(() => assertTaskProducerInventory({ plan, report, inventory: missingRuntime }), /runtime/);
  const stale = structuredClone(inventory);
  stale.taskInvocations.find(item => item.task === 'coverage').inputProof.workflowJob = 'unit-core';
  assert.throws(() => assertTaskProducerInventory({ plan, report, inventory: stale }), /input proof mismatch/);
  const unsupported = structuredClone(report);
  unsupported.results.find(item => item.task === 'coverage').inputProof.mode = 'supplemental-tests';
  const unsupportedInventory = structuredClone(inventory);
  unsupportedInventory.taskInvocations.find(item => item.task === 'coverage').inputProof.mode = 'supplemental-tests';
  assert.throws(() => assertTaskProducerInventory({ plan, report: unsupported, inventory: unsupportedInventory }), /Unsupported task input proof mode/);
});

test('producer command inventory redacts secret-like argument values', () => {
  const safe = sanitizeProducerArguments(['--token', 'secret-token-value', '--password=secret', 'scripts/test.mjs']);
  assert.deepEqual(safe, ['--token', '[redacted]', '--password=[redacted]', 'scripts/test.mjs']);
  assert.doesNotMatch(safe.join(' '), /secret-token-value|password=secret/u);
});
