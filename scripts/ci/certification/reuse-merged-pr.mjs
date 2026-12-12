#!/usr/bin/env node
// Read-only certification of a merged PR's source tree; never promote PR bytes here.
import { actionsRepository, assertArtifactRunRepository, deploymentRepository, matchesRunRepository } from '../../github/repository.mjs';
import assert from 'node:assert/strict';
import { CERTIFICATION_DEPENDENCIES } from '../impact/contract.mjs';
import { execFileSync } from 'node:child_process';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertExactSwiftWorkflowImpact, createVerificationPlan, validateVerificationPlan, planDigest, readSwiftWorkflowUnchanged } from '../impact/plan.mjs';
import { assertPlanEvidence } from '../evidence/validation.mjs';
import { assertProfileArtifactEvidence } from '../evidence/profile-artifact.mjs';
import { selectLatestPlanArtifact, selectLatestEvidenceArtifacts, resolveProducerJobAttempts } from '../evidence/artifact-selection.mjs';
import { isSkippedProfileBrowserPlaceholder, normalizeVerificationJobs } from '../evidence/job-name.mjs';
import { downloadArtifact, extractJsonEntry, selectedArtifacts } from '../evidence/download-artifacts.mjs';
import { ALLOWED_SKIPPED_VERIFICATION_JOBS } from '../../release/components/policy.mjs';
import { createGitHubProofClient } from '../evidence/proof-client.mjs';
import { assertTaskProducerInventory } from '../evidence/input-proof.mjs';
import { isReadOnlyMergedTask } from '../evidence/task-inputs.mjs';

const WORKFLOW = '.github/workflows/verify.yml';
const FULL_MODEL_JOB = 'full-model-oci / Run pinned Full model lifecycle on rootless Podman';
const FULL_CERT_STEP = 'Certify every required exact-source matrix element';
const QUEUE_CERT_STEP = 'Certify reused exact-tree queue proof';
const shaPattern = /^[a-f0-9]{40}$/u;
const positive = n => Number.isSafeInteger(n) && n > 0;
const sameRepo = (record, id) => record?.id === id;
const success = job => job?.status === 'completed' && job.conclusion === 'success';

export function mergeCandidate(sourceSha, before, git, checkoutSha = sourceSha) {
  assert.match(sourceSha, shaPattern);
  assert.match(before, shaPattern);
  assert.match(checkoutSha, shaPattern);
  assert.equal(git(['rev-parse', 'HEAD']).trim(), checkoutSha, 'Checkout is not the expected exact source');
  const parents = git(['rev-list', '--parents', '-n', '1', sourceSha]).trim().split(/\s+/u);
  assert.equal(parents.length, 3, 'Not a single two-parent merge commit');
  const [source, base, head] = parents;
  assert.equal(source, sourceSha);
  assert.equal(base, before, 'Push must advance exactly one merge commit');
  assert.match(head, shaPattern);
  assert.equal(git(['merge-base', base, head]).trim(), base, 'PR head is not based on the merged parent');
  const tree = git(['rev-parse', sourceSha + '^{tree}']).trim();
  assert.match(tree, shaPattern);
  assert.equal(git(['rev-parse', head + '^{tree}']).trim(), tree, 'Merged tree differs from tested PR head');
  const files = git(['diff', '--name-only', '--no-renames', '-z', base, sourceSha, '--']).split('\0').filter(Boolean);
  return { sourceSha, base, head, tree, files };
}

function assertWorkflowRun(run, context, sha, event) {
  assert.ok(positive(run?.id) && positive(run.run_number) && positive(run.run_attempt), 'Invalid workflow run identity');
  assert.equal(run.workflow_id, context.workflowId, 'Unexpected workflow');
  assert.equal(run.path, context.workflowPath, 'Unexpected workflow path');
  assert.ok(matchesRunRepository(run, context), 'Foreign repository proof');
  assert.equal(run.head_sha, sha, 'Workflow source mismatch');
  assert.equal(run.event, event, 'Workflow event mismatch');
}

function newest(runs) {
  assert.ok(Array.isArray(runs) && runs.length > 0, 'No exact verification run');
  const ids = new Set();
  const numbers = new Set();
  for (const run of runs) {
    assert.ok(positive(run.id) && positive(run.run_number), 'Invalid run number');
    assert.ok(!ids.has(run.id) && !numbers.has(run.run_number), 'Ambiguous workflow run inventory');
    ids.add(run.id);
    numbers.add(run.run_number);
  }
  return [...runs].sort((a, b) => b.run_number - a.run_number)[0];
}

function assertJobRunBindings(jobs, run) {
  assert.ok(Array.isArray(jobs) && jobs.length > 0);
  for (const job of jobs) {
    assert.equal(job.head_sha, run.head_sha, 'Job source mismatch');
    assert.equal(job.run_id, run.id, 'Job run mismatch');
    assert.ok(positive(job.run_attempt) && job.run_attempt <= run.run_attempt, 'Job attempt mismatch');
    assert.equal(job.status, 'completed', 'Unfinished job');
  }
}

function assertCertificationJob(jobs, run) {
  assertJobRunBindings(jobs, run);
  const cert = jobs.filter(job => job.name === 'certification');
  assert.equal(cert.length, 1, 'Missing or duplicate certification job');
  assert.ok(success(cert[0]), 'Certification did not succeed');
  assert.equal(cert[0].run_attempt, run.run_attempt, 'Certification is not from latest attempt');
  return cert[0];
}

async function mergedPrNumber(run, candidate, repoId, request) {
  assert.ok(Array.isArray(run.pull_requests));
  const associations = run.pull_requests.filter(pr => pr?.base?.ref === 'main' &&
    pr.head?.sha === candidate.head && pr.base?.sha === candidate.base && sameRepo(pr.head?.repo, repoId) && sameRepo(pr.base?.repo, repoId));
  if (run.pull_requests.length > 0) {
    assert.equal(associations.length, 1, 'Missing or ambiguous PR association');
    assert.ok(positive(associations[0].number), 'Invalid associated PR number');
    return associations[0].number;
  }
  // GitHub may clear workflow_run.pull_requests after the PR closes.
  // Resolve the association from the actual merge commit instead, not a branch search.
  const pulls = await request.paginate('commits/' + candidate.sourceSha + '/pulls', {}, null);
  assert.ok(Array.isArray(pulls), 'Invalid merge PR association inventory');
  const merged = pulls.filter(pr => pr?.merge_commit_sha === candidate.sourceSha &&
    pr.head?.sha === candidate.head && pr.base?.ref === 'main' && pr.base?.sha === candidate.base &&
    sameRepo(pr.head?.repo, repoId) && sameRepo(pr.base?.repo, repoId));
  assert.equal(merged.length, 1, 'Missing or ambiguous merge commit PR association');
  assert.ok(positive(merged[0].number), 'Invalid associated PR number');
  return merged[0].number;
}

function assertMergedPull(pr, number, candidate, repoId) {
  assert.equal(pr.number, number);
  assert.equal(pr.merged, true, 'PR is not merged');
  assert.equal(pr.state, 'closed');
  assert.equal(pr.merge_commit_sha, candidate.sourceSha, 'PR does not identify this merge commit');
  assert.equal(pr.head?.sha, candidate.head);
  assert.equal(pr.base?.ref, 'main');
  assert.ok(sameRepo(pr.head?.repo, repoId) && sameRepo(pr.base?.repo, repoId), 'Foreign merged PR');
  const mergedAt = Date.parse(pr.merged_at);
  assert.ok(Number.isFinite(mergedAt), 'Invalid merge timestamp');
  return mergedAt;
}

export function assertCandidatePlan(plan, candidate, { allowAffected = false } = {}) {
  validateVerificationPlan(plan);
  assert.equal(plan.event, 'pull_request');
  assert.equal(plan.sha, candidate.head, 'PR plan source mismatch');
  assert.equal(plan.base, candidate.base, 'PR was not verified against the merged base');
  assert.deepEqual(plan.files, candidate.files, 'PR impact does not cover actual merge diff');
  assertExactSwiftWorkflowImpact(plan, { event: 'pull_request', base: candidate.base, sha: candidate.head });
  // Affected PR checks certify only impacted tasks; compact main reuse requires the complete graph.
  if (!allowAffected) assert.equal(plan.mode, 'full', 'Affected PR proof cannot yet replace complete main verification');
}

/** Merge Queue (merge commit, group size 1) fast-forwards main to the tested candidate commit.
 * The candidate's tree is the actual merged tree, so no PR-head tree equivalence is required. */
export function queueCandidate(sourceSha, before, git, checkoutSha = sourceSha) {
  assert.match(sourceSha, shaPattern);
  assert.match(before, shaPattern);
  assert.match(checkoutSha, shaPattern);
  assert.equal(git(['rev-parse', 'HEAD']).trim(), checkoutSha, 'Checkout is not the expected exact source');
  const parents = git(['rev-list', '--parents', '-n', '1', sourceSha]).trim().split(/\s+/u);
  assert.equal(parents.length, 3, 'Not a single two-parent merge commit');
  const [source, base, head] = parents;
  assert.equal(source, sourceSha);
  assert.equal(base, before, 'Push must advance exactly one merge commit');
  assert.match(head, shaPattern);
  const tree = git(['rev-parse', sourceSha + '^{tree}']).trim();
  assert.match(tree, shaPattern);
  const files = git(['diff', '--name-only', '--no-renames', '-z', base, sourceSha, '--']).split('\0').filter(Boolean);
  return { sourceSha, base, head, tree, files };
}

/** The queue plan must be the complete graph for exactly this commit, base and diff. */
export function assertQueuePlan(plan, candidate) {
  validateVerificationPlan(plan);
  assert.equal(plan.event, 'merge_group', 'Queue proof plan is not a merge group plan');
  assert.equal(plan.sha, candidate.sourceSha, 'Queue plan source mismatch');
  assert.equal(plan.base, candidate.base, 'Queue candidate was not verified against the merged base');
  assert.deepEqual(plan.files, candidate.files, 'Queue impact does not cover actual merge diff');
  assertExactSwiftWorkflowImpact(plan, { event: 'merge_group', base: candidate.base, sha: candidate.sourceSha });
  assert.equal(plan.mode, 'full', 'Queue proof must be the complete graph');
}

export function assertCompactNeeds(needs) {
  assert.deepEqual(Object.keys(needs).sort(), CERTIFICATION_DEPENDENCIES.toSorted(), 'Incomplete compact DAG outcomes');
  assert.equal(needs.plan.result, 'success');
  assert.ok(CERTIFICATION_DEPENDENCIES.filter(name => name !== 'plan').every(name => needs[name].result === 'skipped'),
    'Compact certification requires every expensive group to be skipped');
}

const BOOTSTRAP_BUILD_JOB = 'bootstrap-package / Build the Bootstrap .deb';
const BOOTSTRAP_INSTALL_JOB = 'bootstrap-package / Install the same .deb on clean Ubuntu';

function assertBootstrapPackageJob(plan, jobs) {
  const own = jobs.filter(job => job.name === 'bootstrap-package' || job.name.startsWith('bootstrap-package / '));
  if (plan.bootstrap_package) {
    for (const name of [BOOTSTRAP_BUILD_JOB, BOOTSTRAP_INSTALL_JOB]) {
      assert.equal(own.filter(job => job.name === name).length, 1, `Missing or duplicate Bootstrap package job: ${name}`);
      assert.ok(success(own.find(job => job.name === name)), 'Selected Bootstrap package proof did not succeed');
    }
    assert.ok(own.every(job => success(job) || job.conclusion === 'skipped'), 'Unexpected Bootstrap package job result');
  } else {
    assert.equal(own.length, 1, 'Missing or duplicate Bootstrap package job');
    assert.equal(own[0].name, 'bootstrap-package');
    assert.equal(own[0].conclusion, 'skipped');
  }
}

function assertFullModelJob(plan, jobs) {
  const model = jobs.filter(job => job.name === 'full-model-oci' || job.name.startsWith('full-model-oci / '));
  assert.equal(model.length, 1, 'Missing or duplicate Full-model job');
  if (plan.full_model_oci) {
    assert.equal(model[0].name, FULL_MODEL_JOB);
    assert.ok(success(model[0]), 'Selected Full-model proof did not succeed');
  } else {
    assert.equal(model[0].name, 'full-model-oci');
    assert.equal(model[0].conclusion, 'skipped');
  }
}

function apiList(request, endpoint, key, parameters = {}) {
  return request.paginate(endpoint, parameters, key);
}

function mainContext(repository, currentRun, sourceSha, workflowPath, event = 'push') {
  deploymentRepository(repository);
  assert.ok(positive(currentRun?.repository?.id) && positive(currentRun.repository.owner?.id) && positive(currentRun.workflow_id));
  const context = { repository, repoId: currentRun.repository.id, repositoryId: currentRun.repository.id,
    ownerId: currentRun.repository.owner.id, workflowId: currentRun.workflow_id, workflowPath };
  assertWorkflowRun(currentRun, context, sourceSha, event);
  if (event === 'push') assert.equal(currentRun.head_branch, 'main');
  return context;
}

async function exactPrRun({ context, candidate, request }) {
  const runs = await apiList(request, 'actions/workflows/' + context.workflowId + '/runs', 'workflow_runs',
    { head_sha: candidate.head, event: 'pull_request' });
  const run = newest(runs.filter(value => value?.head_sha === candidate.head && value.event === 'pull_request' &&
    value.workflow_id === context.workflowId && value.path === context.workflowPath &&
    matchesRunRepository(value, context)));
  assertWorkflowRun(run, context, candidate.head, 'pull_request');
  assert.ok(success(run), 'Latest PR verification is not successful');
  return run;
}

async function mergedPrRun({ context, candidate, request, cutoff = Infinity }) {
  const run = await exactPrRun({ context, candidate, request });
  const prNumber = await mergedPrNumber(run, candidate, context.repoId, request);
  const pr = await request('pulls/' + prNumber);
  const mergedAt = assertMergedPull(pr, prNumber, candidate, context.repoId);
  assert.equal(run.head_branch, pr.head.ref, 'Workflow branch does not identify the merged PR head');
  const jobs = await completedPrJobs(run, request, Math.min(mergedAt, cutoff));
  return { run, jobs, prNumber, mergedAt, headRef: pr.head.ref };
}

const QUEUE_REF_PREFIX = 'gh-readonly-queue/main/';

function queuePrNumber(run, candidate) {
  const match = /^gh-readonly-queue\/main\/pr-([1-9]\d*)-([a-f0-9]{40})$/u.exec(run.head_branch ?? '');
  assert.ok(match && match[2] === candidate.base, 'Queue ref does not identify the exact base and PR');
  const number = Number(match[1]);
  assert.ok(positive(number), 'Invalid queue PR number');
  return number;
}

function queueCreatedAt(run) {
  const createdAt = Date.parse(run.created_at);
  assert.ok(Number.isFinite(createdAt), 'Invalid queue creation timestamp');
  return createdAt;
}

async function completedPrJobs(run, request, cutoff) {
  const jobs = normalizeVerificationJobs(await apiList(request, 'actions/runs/' + run.id + '/jobs', 'jobs', { filter: 'latest' }));
  assertJobRunBindings(jobs, run);
  for (const job of jobs.filter(success)) {
    const completed = Date.parse(job.completed_at);
    assert.ok(Number.isFinite(completed) && completed <= cutoff, 'PR proof was completed after merge or queue creation');
  }
  return jobs;
}

async function openQueuePrRun({ context, candidate, currentRun, request }) {
  const prNumber = queuePrNumber(currentRun, candidate);
  const pr = await request('pulls/' + prNumber);
  assert.equal(pr.number, prNumber);
  assert.equal(pr.state, 'open', 'Queue PR is not open');
  assert.equal(pr.merged, false, 'Queue PR is already merged');
  assert.equal(pr.head?.sha, candidate.head, 'Queue PR head mismatch');
  assert.equal(pr.base?.ref, 'main');
  assert.equal(pr.base?.sha, candidate.base, 'Queue PR base mismatch');
  assert.ok(sameRepo(pr.head?.repo, context.repoId) && sameRepo(pr.base?.repo, context.repoId), 'Foreign queue PR');
  const run = await exactPrRun({ context, candidate, request });
  assert.equal(run.head_branch, pr.head.ref, 'Workflow branch does not identify the queue PR head');
  assert.ok(Array.isArray(run.pull_requests), 'Invalid PR association inventory');
  if (run.pull_requests.length > 0) {
    const matches = run.pull_requests.filter(item => item.number === prNumber &&
      item.head?.sha === candidate.head && item.base?.sha === candidate.base && item.base?.ref === 'main' &&
      sameRepo(item.head?.repo, context.repoId) && sameRepo(item.base?.repo, context.repoId));
    assert.equal(matches.length, 1, 'Missing or ambiguous queue PR association');
  }
  const jobs = await completedPrJobs(run, request, queueCreatedAt(currentRun));
  return { run, jobs, prNumber, headRef: pr.head.ref };
}

function assertQueueCoverage(plan, candidate) {
  const input = { files: candidate.files, event: 'merge_group', sha: candidate.sourceSha, base: candidate.base };
  const queuePlan = createVerificationPlan({ ...input, swiftWorkflowUnchanged: readSwiftWorkflowUnchanged(input) || undefined });
  assertQueuePlan(queuePlan, candidate);
  assert.ok(queuePlan.tasks.every(task => plan.tasks.includes(task)), 'PR proof does not cover every queue obligation');
}

/** The successful merge group Verify of this exact commit, or undefined when none exists (direct merge).
 * A run that exists but is unsuccessful, ambiguous or late is an error, never a silent fallback. */
async function queueProofRun({ context, candidateSha, currentRun, request }) {
  const runs = (await apiList(request, 'actions/workflows/' + context.workflowId + '/runs', 'workflow_runs',
    { head_sha: candidateSha, event: 'merge_group' })).filter(value => value?.head_sha === candidateSha &&
    value.event === 'merge_group' && value.workflow_id === context.workflowId && value.path === context.workflowPath &&
    matchesRunRepository(value, context));
  if (runs.length === 0) return undefined;
  const run = newest(runs);
  assertWorkflowRun(run, context, candidateSha, 'merge_group');
  assert.ok(typeof run.head_branch === 'string' && run.head_branch.startsWith(QUEUE_REF_PREFIX), 'Not a merge queue candidate ref');
  assert.ok(success(run), 'Latest merge group verification is not successful');
  const pushedAt = Date.parse(currentRun.run_started_at ?? currentRun.created_at);
  assert.ok(Number.isFinite(pushedAt), 'Invalid main run start time');
  const jobs = normalizeVerificationJobs(await apiList(request, 'actions/runs/' + run.id + '/jobs', 'jobs', { filter: 'latest' }));
  assertJobRunBindings(jobs, run);
  for (const job of jobs.filter(success)) {
    const completed = Date.parse(job.completed_at);
    assert.ok(Number.isFinite(completed) && completed <= pushedAt, 'Queue proof was completed after the main push');
  }
  return { run, jobs };
}

function assertSuccessfulStep(job, name) {
  const steps = job.steps?.filter(step => step.name === name);
  assert.equal(steps?.length, 1, 'Missing or duplicate proof step: ' + name);
  assert.ok(success(steps[0]), 'Required proof step did not succeed: ' + name);
}

/** Recheck the actual merged tree and the existing canonical PR evidence, using read-only API data. */
export async function readReusableMainEvidence({ sourceSha, before, repository, currentRun, git, request, readArtifact, checkoutSha = sourceSha, allowAffected = false, allowQueue = false }) {
  const context = mainContext(repository, currentRun, sourceSha, WORKFLOW);
  // Opt-in only: release and coverage consumers keep requiring the exact PR proof.
  const queue = allowQueue ? await queueProofRun({ context, candidateSha: sourceSha, currentRun, request }) : undefined;
  if (queue) {
    const cert = assertCertificationJob(queue.jobs, queue.run);
    if (cert.steps?.some(step => step.name === QUEUE_CERT_STEP && step.conclusion === 'success')) {
      assertSuccessfulStep(cert, QUEUE_CERT_STEP);
      const normal = cert.steps.filter(step => step.name === FULL_CERT_STEP);
      assert.equal(normal.length, 1, 'Missing full certification step');
      assert.equal(normal[0].status, 'completed');
      assert.equal(normal[0].conclusion, 'skipped', 'Conflicting queue certification modes');
      const candidate = mergeCandidate(sourceSha, before, git, checkoutSha);
      const proof = await mergedPrRun({ context, candidate, request, cutoff: queueCreatedAt(queue.run) });
      assert.equal(proof.prNumber, queuePrNumber(queue.run, candidate), 'Merged PR differs from the compact queue candidate');
      const evidence = await readSourceEvidence({ candidate, proof, request, readArtifact });
      assertQueueCoverage(evidence.plan, candidate);
      return evidence;
    }
  }
  const candidate = queue ? queueCandidate(sourceSha, before, git, checkoutSha) : mergeCandidate(sourceSha, before, git, checkoutSha);
  const proof = queue ?? await mergedPrRun({ context, candidate, request });
  return readSourceEvidence({ candidate, proof, request, readArtifact, allowAffected, queue: Boolean(queue) });
}

/** Use only original full PR evidence for a single, identical-tree queue candidate. */
export async function readReusableQueueEvidence({ sourceSha, before, repository, currentRun, git, request, readArtifact }) {
  const context = mainContext(repository, currentRun, sourceSha, WORKFLOW, 'merge_group');
  const candidate = mergeCandidate(sourceSha, before, git);
  const proof = await openQueuePrRun({ context, candidate, currentRun, request });
  const evidence = await readSourceEvidence({ candidate, proof, request, readArtifact });
  assertQueueCoverage(evidence.plan, candidate);
  return evidence;
}

async function readSourceEvidence({ candidate, proof, request, readArtifact, allowAffected = false, queue = false }) {
  const { sourceSha } = candidate;
  const { run, jobs, prNumber = null, mergedAt = null, headRef = null } = proof;
  const proofSha = queue ? sourceSha : candidate.head;
  const cert = assertCertificationJob(jobs, run);
  assertSuccessfulStep(cert, FULL_CERT_STEP);
  const artifacts = await apiList(request, 'actions/runs/' + run.id + '/artifacts', 'artifacts');
  const identity = { runId: run.id, sourceSha: proofSha };
  const inventory = { identity, artifacts };
  const planArtifact = selectLatestPlanArtifact(artifacts, jobs, identity);
  const [selectedPlan] = selectedArtifacts(inventory, [planArtifact.id], identity, 'plan');
  assertArtifactRunRepository(selectedPlan, run);
  const plan = await readArtifact(selectedPlan, 'ci-plan.json');
  if (queue) assertQueuePlan(plan, candidate);
  else assertCandidatePlan(plan, candidate, { allowAffected });
  assertFullModelJob(plan, jobs);
  assertBootstrapPackageJob(plan, jobs);
  const evidence = selectLatestEvidenceArtifacts(plan, artifacts, jobs, identity);
  const selected = selectedArtifacts(inventory, evidence.map(item => item.id), identity, 'evidence');
  // Only digest-verified JSON is read. Never restore or execute code from a PR artifact.
  for (const item of selected) assertArtifactRunRepository(item, run);
  const reports = await Promise.all(selected.map(item => readArtifact(item, 'report.json')));
  assertPlanEvidence(plan, jobs, reports);
  const producerJobs = await resolveProducerJobAttempts(jobs, run,
    (runId, attempt) => request.paginate('actions/runs/' + runId + '/attempts/' + attempt + '/jobs', {}, 'jobs'),
    ['build-core', 'build-full']);
  assertProfileArtifactEvidence(plan, producerJobs, reports, artifacts, run.id);
  if (plan.mode === 'full') for (const job of jobs.filter(job => job.conclusion === 'skipped')) {
    assert.ok(ALLOWED_SKIPPED_VERIFICATION_JOBS.includes(job.name) || isSkippedProfileBrowserPlaceholder(job.name),
      'Unexpected skipped PR job');
  }
  const receipt = {
    version: 1, sourceSha, tree: candidate.tree, baseSha: candidate.base, headSha: proofSha,
    prNumber, runId: run.id, attempt: run.run_attempt, mergedAt: mergedAt === null ? null : new Date(mergedAt).toISOString(), headRef,
    ...(queue ? { proof: 'merge_group' } : {}), planDigest: planDigest(plan), mode: plan.mode,
    planArtifact: { id: selectedPlan.id, digest: selectedPlan.digest },
    evidence: selected.map(item => ({ id: item.id, digest: item.digest })),
  };
  return { receipt, plan, reports, jobs };
}

/** Build a candidate from independently certified PR results; never accept a
 * reused result as an original producer or omit an unproven main task. */
export function selectMergedTaskReuse(evidence, readOnly = task => isReadOnlyMergedTask(process.cwd(), evidence.receipt.sourceSha, task)) {
  const { receipt, plan, reports, jobs } = evidence;
  if (plan.mode !== 'affected') return undefined;
  const proofs = [];
  for (const report of reports) {
    const job = jobs.find(item => item.name === report.group);
    if (job?.conclusion !== 'success' || job.run_attempt !== receipt.attempt ||
        report.workflowRunId !== receipt.runId || report.workflowAttempt !== receipt.attempt) continue;
    try {
      assertTaskProducerInventory({ plan, report, inventory: report.producerInventory });
      for (const result of report.results) {
        const proof = result.inputProof;
        if (result.status === 'passed' && proof?.mode === 'task-execution' &&
            proof.reusedFrom === undefined && readOnly(result.task)) proofs.push(proof);
      }
    } catch {
      // Missing or malformed producer evidence never authorizes reuse.
    }
  }
  return proofs.length ? { receipt, proofs: proofs.sort((a, b) => a.task.localeCompare(b.task)) } : undefined;
}

export async function verifyReusableMainProof(options) {
  return (await readReusableMainEvidence(options)).receipt;
}

// The exact job and positive verification steps are the proof boundary for each
// independent workflow. These are not substitutes for the canonical source graph.
export const DEDICATED_PROOFS = Object.freeze({
  '.github/workflows/ansible-host.yml': {
    job: 'Verify real Ubuntu rootless host convergence',
    steps: ['Install supported Ansible control environment', 'Exercise host stage twice and run Quadlet with Actions-only environment isolation'],
  },
  '.github/workflows/ansible-base-secrets.yml': {
    job: 'Verify rootless Podman, PostgreSQL, and the publication gate',
    steps: ['Prepare disposable runtime', 'Check PostgreSQL volume layout',
      'Exercise rootless convergence through a separate bootstrap account', 'Remove the disposable fixture user even after test failure'],
  },
  '.github/workflows/push-backup.yml': {
    job: 'Verify push backup locks, writer quiescence and interrupted deployment recovery',
    steps: ['Check backup Bash and native lifecycle syntax', 'Verify push backup lock and recovery contract'],
  },
  '.github/workflows/deployment-config.yml': {
    job: 'Verify Ansible configuration',
    steps: ['Check Ansible configuration'],
  },
  '.github/workflows/full-model-oci-acceptance.yml': {
    job: FULL_MODEL_JOB,
    steps: ['Install a disposable rootless OCI runtime', 'Write the pinned real model file manifest',
      'Expose the pinned tokenizer at the configured local model path', 'Fail on missing or altered model cache files',
      'Run the real Full model OCI lifecycle acceptance'],
  },
});

export async function verifyReusableDedicatedProof({ sourceSha, before, repository, currentRun, git, request }) {
  const workflowPath = currentRun?.path;
  assert.ok(Object.hasOwn(DEDICATED_PROOFS, workflowPath), 'Not an independent verification workflow');
  let context = mainContext(repository, currentRun, sourceSha, workflowPath);
  const candidate = mergeCandidate(sourceSha, before, git);
  const definition = DEDICATED_PROOFS[workflowPath];
  if (workflowPath === '.github/workflows/full-model-oci-acceptance.yml') {
    // The PR caller lives in Verify; the main supplemental run is standalone.
    const verify = await request('actions/workflows/verify.yml');
    assert.equal(verify.path, WORKFLOW);
    assert.ok(positive(verify.id), 'Invalid Verify workflow identity');
    context = { ...context, workflowId: verify.id, workflowPath: WORKFLOW };
  }
  // A merge group Verify never runs the supplemental Full-model job, so it cannot prove a dedicated workflow.
  const { run, jobs, prNumber } = await mergedPrRun({ context, candidate, request });
  if (context.workflowPath === WORKFLOW) assertSuccessfulStep(assertCertificationJob(jobs, run), FULL_CERT_STEP);
  else assert.equal(jobs.length, 1, 'Unexpected dedicated PR job inventory');
  const matches = jobs.filter(job => job.name === definition.job);
  assert.equal(matches.length, 1, 'Missing or duplicate dedicated proof job');
  const job = matches[0];
  assert.ok(success(job) && positive(job.id), 'Dedicated PR proof did not succeed');
  assert.equal(job.run_attempt, run.run_attempt, 'Dedicated proof is not from latest attempt');
  for (const step of definition.steps) assertSuccessfulStep(job, step);
  return { version: 1, sourceSha, tree: candidate.tree, baseSha: candidate.base, headSha: candidate.head,
    prNumber, workflowPath, proofWorkflowPath: context.workflowPath, runId: run.id, attempt: run.run_attempt, jobId: job.id };
}

async function main() {
  const [command] = process.argv.slice(2);
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sourceSha, GITHUB_RUN_ID: runId, GH_TOKEN: token,
    GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_EVENT_PATH: eventPath } = process.env;
  assert.ok(['plan', 'certify', 'dedicated'].includes(command));
  const isQueue = event === 'merge_group';
  if (isQueue) {
    assert.notEqual(command, 'dedicated');
    assert.ok(ref?.startsWith('refs/heads/' + QUEUE_REF_PREFIX), 'Not a main merge queue ref');
  } else {
    assert.equal(event, 'push');
    assert.equal(ref, 'refs/heads/main');
  }
  assert.match(sourceSha ?? '', shaPattern);
  assert.match(runId ?? '', /^[1-9]\d*$/u);
  assert.ok(token && eventPath);
  const context = actionsRepository();
  const client = createGitHubProofClient({ repository, token });
  const request = client.get;
  const resolve = async () => {
    const payload = JSON.parse(await readFile(eventPath, 'utf8'));
    if (isQueue) {
      assert.equal(payload.merge_group?.head_sha, sourceSha, 'Queue event source mismatch');
      assert.equal(payload.merge_group?.head_ref, ref, 'Queue event ref mismatch');
      assert.equal(payload.merge_group?.base_ref, 'refs/heads/main', 'Queue event base ref mismatch');
      assert.match(payload.merge_group?.base_sha ?? '', shaPattern);
    } else {
      assert.equal(payload.ref, ref);
      assert.equal(payload.after, sourceSha);
      assert.equal(payload.forced, false);
      assert.equal(payload.deleted, false);
    }
    const currentRun = await request('actions/runs/' + runId);
    assert.equal(String(currentRun.id), runId);
    assert.ok(matchesRunRepository(currentRun, context), 'Verify repository mismatch');
    if (isQueue) assert.equal('refs/heads/' + currentRun.head_branch, ref, 'Queue run ref mismatch');
    const verify = isQueue ? readReusableQueueEvidence : command === 'dedicated' ? verifyReusableDedicatedProof : command === 'plan' ? readReusableMainEvidence : verifyReusableMainProof;
    return verify({ sourceSha, before: isQueue ? payload.merge_group.base_sha : payload.before, repository, currentRun, request, allowAffected: command === 'plan' && !isQueue, allowQueue: command !== 'dedicated',
      git: args => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 15000 }),
      readArtifact: async (artifact, filename) => JSON.parse(await extractJsonEntry(await downloadArtifact(artifact, repository, token), filename)),
    });
  };
  if (command === 'plan' || command === 'dedicated') {
    try {
      const evidence = await resolve();
      if (command === 'plan' && evidence.plan.mode === 'affected') {
        const mergedTaskReuse = selectMergedTaskReuse(evidence);
        if (mergedTaskReuse) {
          const filename = process.env.CODEXIA_CI_PLAN_PATH;
          assert.ok(filename, 'Missing main plan path');
          const plan = validateVerificationPlan(JSON.parse(await readFile(filename, 'utf8')));
          const amended = validateVerificationPlan({ ...plan, mergedTaskReuse });
          await writeFile(filename, JSON.stringify(amended, null, 2) + '\n');
          console.log('Eligible read-only PR task proof candidates: ' + mergedTaskReuse.proofs.map(proof => proof.task).join(', '));
        }
        await appendFile(process.env.GITHUB_OUTPUT, 'eligible=false\n');
        return;
      }
      await appendFile(process.env.GITHUB_OUTPUT, 'eligible=true\n');
      const message = 'Eligible PR proof revalidated for exact ' + (isQueue ? 'queue' : 'main') + ' source ' + sourceSha;
      console.log(message);
      if (command === 'dedicated' && process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
        message + '; independent verification reused for exact main source ' + sourceSha + '.\n');
    } catch (error) {
      // A missing, incompatible or unavailable proof is a request for full execution, not success.
      console.log('Source proof unavailable; execute full graph: ' + String(error.message).replace(/[\r\n]/gu, ' ').slice(0, 300));
      await appendFile(process.env.GITHUB_OUTPUT, 'eligible=false\n');
    }
    return;
  }
  assertCompactNeeds(JSON.parse(process.env.CODEXIA_REQUIRED_RESULTS ?? 'null'));
  await resolve();
  const message = 'Certified exact ' + (isQueue ? 'queue' : 'main') + ' source ' + sourceSha + ' from a freshly revalidated PR proof. No release artifact promoted.';
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, message + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
