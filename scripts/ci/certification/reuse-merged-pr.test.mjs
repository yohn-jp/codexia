import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createGitHubProofClient } from '../evidence/proof-client.mjs';
import { requiredBuildProfile, VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { createVerificationPlan, planDigest } from '../impact/plan.mjs';
import * as sourceProof from './reuse-merged-pr.mjs';
import {
  assertCandidatePlan,
  assertCompactNeeds,
  assertQueuePlan,
  DEDICATED_PROOFS,
  mergeCandidate,
  readReusableMainEvidence,
  readReusableQueueEvidence,
  verifyReusableDedicatedProof,
  verifyReusableMainProof,
} from './reuse-merged-pr.mjs';

const sourceSha = 'a'.repeat(40),
  base = 'b'.repeat(40),
  head = 'c'.repeat(40),
  tree = 'd'.repeat(40);
const repository = 'yohn-jp/codexia',
  repo = { id: 123, full_name: repository, owner: { id: 10 } },
  workflow_id = 42;
const start = '2026-11-17T10:00:00Z',
  end = '2026-11-17T10:05:00Z',
  merged = '2026-11-17T10:06:00Z';
const digest = `sha256:${'e'.repeat(64)}`;
const workflowPath = '.github/workflows/verify.yml';
const status = { status: 'completed', conclusion: 'success' };

function fixture(files = ['package.json'], event = 'pull_request') {
  const producerSha = event === 'merge_group' ? sourceSha : head;
  const git = args => {
    if (args[0] === 'rev-list') return `${[sourceSha, base, head].join(' ')}\n`;
    if (args[0] === 'merge-base') return `${base}\n`;
    if (args[0] === 'rev-parse') return `${args[1] === 'HEAD' ? sourceSha : tree}\n`;
    if (args[0] === 'diff') return `${files.join('\0')}\0`;
    throw new Error('unexpected git command');
  };
  const common = { ...status, workflow_id, path: workflowPath, repository: repo, head_repository: repo, run_attempt: 1 };
  const currentRun = {
    ...common,
    id: 30,
    run_number: 30,
    head_sha: sourceSha,
    head_branch: 'main',
    event: 'push',
    status: 'in_progress',
    conclusion: null,
    run_started_at: '2026-11-17T10:07:00Z',
  };
  const pr = {
    number: 7,
    state: 'closed',
    merged: true,
    merged_at: merged,
    merge_commit_sha: sourceSha,
    head: { sha: head, ref: 'feature/example', repo },
    base: { ref: 'main', sha: base, repo },
  };
  const prRun = {
    ...common,
    id: 20,
    run_number: 20,
    head_sha: producerSha,
    head_branch: event === 'merge_group' ? `gh-readonly-queue/main/pr-7-${base}` : 'feature/example',
    event,
    pull_requests: [{ number: 7, head: pr.head, base: pr.base }],
  };
  const plan = createVerificationPlan({ files, event, sha: producerSha, base });
  const job = (name, run, extra = {}) => ({
    name,
    ...status,
    run_id: run.id,
    run_attempt: 1,
    head_sha: run.head_sha,
    started_at: start,
    completed_at: end,
    ...extra,
  });
  const jobs = [
    job('plan', prRun),
    ...plan.groups.map(name => job(name, prRun)),
    job(
      plan.full_model_oci ? 'full-model-oci / Run pinned Full model lifecycle on rootless Podman' : 'full-model-oci',
      prRun,
      plan.full_model_oci ? {} : { conclusion: 'skipped' },
    ),
    job('certification', prRun, { steps: [{ name: 'Certify every required exact-source matrix element', ...status }] }),
  ];
  const artifacts = [];
  const contents = new Map();
  const add = (name, content) => {
    const item = {
      id: artifacts.length + 100,
      name,
      expired: false,
      digest,
      size_in_bytes: 100,
      created_at: '2026-11-17T10:01:00Z',
      workflow_run: { id: prRun.id, head_sha: producerSha, repository_id: repo.id, head_repository_id: repo.id },
    };
    artifacts.push(item);
    contents.set(item.id, content);
    return item;
  };
  add('ci-plan', plan);
  const profileArtifacts = Object.fromEntries(
    ['core', 'full']
      .filter(profile => plan.groups.includes(`build-${profile}`))
      .map(profile => [profile, add(`ci-profile-build-${profile}`, null)]),
  );
  const reports = new Map(
    plan.groups.map(group => [
      group,
      {
        group,
        sha: producerSha,
        planDigest: planDigest(plan),
        results: VERIFICATION_GROUPS[group].filter(task => plan.tasks.includes(task)).map(task => ({ task, status: 'passed' })),
      },
    ]),
  );
  for (const [group, report] of reports) add(`ci-evidence-${group}`, report);
  for (const [group, report] of reports) {
    const profile = requiredBuildProfile(group);
    if (profile) {
      report.profileArtifact = {
        profile,
        sourceSha: producerSha,
        planDigest: planDigest(plan),
        runId: String(prRun.id),
        producerJob: `build-${profile}`,
        producerAttempt: 1,
        artifactId: profileArtifacts[profile].id,
        artifactDigest: digest,
      };
    }
  }
  const state = { pr, prRun, currentRun, jobs, artifacts, contents, reports, runs: [prRun], mergedPulls: [pr] };
  const page = (key, values) => ({ total_count: values.length, [key]: values });
  const request = async endpoint => {
    if (endpoint.startsWith('actions/workflows/')) {
      assert.ok(endpoint.includes(`head_sha=${producerSha}`));
      assert.ok(endpoint.includes(`event=${event}`));
      return page('workflow_runs', state.runs);
    }
    if (endpoint === 'pulls/7') return state.pr;
    if (endpoint.startsWith(`commits/${sourceSha}/pulls?`)) return state.mergedPulls;
    if (endpoint.startsWith('actions/runs/20/jobs?')) return page('jobs', state.jobs);
    if (endpoint.startsWith('actions/runs/20/artifacts?')) return page('artifacts', state.artifacts);
    throw new Error(`unexpected API endpoint: ${endpoint}`);
  };
  request.paginate = async (endpoint, parameters = {}, key = null) => {
    const url = new URL(endpoint, 'https://api.github.com/');
    for (const [name, value] of Object.entries({ ...parameters, per_page: 100, page: 1 })) url.searchParams.set(name, String(value));
    const prefix = '/repos/yohn-jp/codexia/';
    const pathname = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname.slice(1);
    const result = await request(pathname + url.search);
    return key === null ? result : result[key];
  };
  const args = {
    sourceSha,
    before: base,
    repository,
    currentRun,
    git,
    request,
    readArtifact: async item => structuredClone(state.contents.get(item.id)),
  };
  return { state, args, plan, git };
}

test('same-tree certification returns the exact plan and reports it verified alongside the compact receipt', async t => {
  const { args, plan, state } = fixture();
  const advisory = { ...state.jobs[0], name: 'repowise-coverage' };
  state.jobs.push(advisory);
  const readArtifact = t.mock.fn(args.readArtifact);
  const { receipt, plan: verifiedPlan, reports } = await readReusableMainEvidence({ ...args, readArtifact });
  assert.deepEqual(verifiedPlan, plan);
  assert.deepEqual(reports, [...state.reports.values()]);
  assert.deepEqual(
    readArtifact.mock.calls.map(call => call.arguments[0].id),
    [receipt.planArtifact.id, ...receipt.evidence.map(item => item.id)],
  );
  assert.equal(receipt.mode, 'full');
  assert.equal(receipt.sourceSha, sourceSha);
  assert.equal(receipt.evidence.length, plan.groups.length);
  assert.equal(receipt.prNumber, 7);
  assert.equal(receipt.tree, tree);
  // Optional PR coverage can finish after a merge without changing the evidence cutoff for required jobs.
  advisory.completed_at = '2026-11-17T10:09:00Z';
  assert.deepEqual(await verifyReusableMainProof(args), receipt);
  advisory.completed_at = end;
  advisory.name = 'unknown-executed-job';
  await assert.rejects(verifyReusableMainProof(args), /Unexpected executed verification job/);
});

test('compact main proof accepts a full PR plan with optional coverage reuse and rejects unknown metadata', async () => {
  const { args, plan, state } = fixture();
  const artifact = state.artifacts.find(item => item.name === 'ci-plan');
  const coverage = {
    task: 'coverage',
    sourceSha: base,
    proofSourceSha: base,
    planDigest: '1'.repeat(64),
    workflowRunId: 10,
    workflowAttempt: 1,
    workflowId: workflow_id,
    repositoryId: repo.id,
    jobId: 40,
    workflowJob: 'types',
    artifactId: 50,
    artifactName: 'ci-evidence-types-tests',
    artifactDigest: digest,
    inputClosure: Object.fromEntries(
      ['source', 'tests', 'dependencies', 'environment', 'toolchain', 'recipe', 'producers'].map(input => [input, '2'.repeat(64)]),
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
      sourceSha: base,
      workflowRunId: 10,
      workflowAttempt: 1,
      workflowId: workflow_id,
      repositoryId: repo.id,
      jobId: 41,
      step: 'Certify every required exact-source matrix element',
    },
  };
  state.contents.set(artifact.id, { ...plan, coverageReuse: coverage });
  assert.equal((await verifyReusableMainProof(args)).planDigest, planDigest(plan));
  state.contents.set(artifact.id, { ...plan, taskInputReuse: { coverage } });
  await assert.rejects(verifyReusableMainProof(args), /canonical impact rules/);
});

test('compact main evidence resolves from an exact PR checkout without relaxing main identity', async () => {
  const { args, git } = fixture();
  const currentPrHead = 'f'.repeat(40);
  const prGit = command => (command[0] === 'rev-parse' && command[1] === 'HEAD' ? `${currentPrHead}\n` : git(command));
  await assert.rejects(verifyReusableMainProof({ ...args, git: prGit }), /Checkout is not the expected exact source/);
  const receipt = await verifyReusableMainProof({ ...args, git: prGit, checkoutSha: currentPrHead });
  assert.equal(receipt.sourceSha, sourceSha);
  assert.equal(receipt.headSha, head);
  await assert.rejects(verifyReusableMainProof({ ...args, git: prGit, checkoutSha: base }), /Checkout is not the expected exact source/);
});

test('closed PR runs with cleared associations resolve only the actual merged PR', async () => {
  const { state, args } = fixture();
  state.prRun.pull_requests = [];
  assert.equal((await verifyReusableMainProof(args)).prNumber, 7);
  state.mergedPulls = [];
  await assert.rejects(verifyReusableMainProof(args), /merge commit PR association/);
  state.mergedPulls = [state.pr, { ...state.pr, number: 8 }];
  await assert.rejects(verifyReusableMainProof(args), /merge commit PR association/);
});

test('an affected plan cannot silently replace omitted main obligations', async () => {
  const affected = fixture(['docs/README.md']);
  await assert.rejects(verifyReusableMainProof(affected.args), /Affected PR proof/);
});

test('merge identity uses actual Git ancestry and rejects missing history or altered trees', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-merge-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runGit = (args, cwd = directory) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const git = args => runGit(args);
  git(['init', '--quiet', '--initial-branch=main']);
  git(['config', 'user.email', 'fixture@example.test']);
  git(['config', 'user.name', 'CI fixture']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['commit', '--quiet', '--allow-empty', '-m', 'Base']);
  const originalBase = git(['rev-parse', 'HEAD']).trim();
  git(['switch', '--quiet', '-c', 'candidate']);
  await writeFile(path.join(directory, 'candidate.txt'), 'tested content');
  git(['add', 'candidate.txt']);
  git(['commit', '--quiet', '-m', 'Tested candidate']);
  const originalHead = git(['rev-parse', 'HEAD']).trim();

  git(['switch', '--quiet', 'main']);
  git(['merge', '--quiet', '--no-ff', '--no-edit', 'candidate']);
  const originalMerge = git(['rev-parse', 'HEAD']).trim();
  assert.deepEqual(mergeCandidate(originalMerge, originalBase, git), {
    sourceSha: originalMerge,
    base: originalBase,
    head: originalHead,
    tree: git(['rev-parse', 'candidate^{tree}']).trim(),
    files: ['candidate.txt'],
  });
  assert.throws(() => mergeCandidate(originalMerge, originalHead, git), /exactly one merge/u);
  assert.throws(() => mergeCandidate(originalHead, originalBase, git, originalMerge), /two-parent/u);

  const shallow = path.join(directory, 'shallow');
  git(['clone', '--quiet', '--depth=1', pathToFileURL(directory).href, shallow]);
  assert.throws(() => mergeCandidate(originalMerge, originalBase, args => runGit(args, shallow)), /two-parent/u);

  git(['switch', '--quiet', '-c', 'changed', originalBase]);
  git(['merge', '--quiet', '--no-ff', '--no-commit', 'candidate']);
  await writeFile(path.join(directory, 'candidate.txt'), 'changed during merge');
  git(['add', 'candidate.txt']);
  git(['commit', '--quiet', '-m', 'Altered merge content']);
  assert.throws(() => mergeCandidate(git(['rev-parse', 'HEAD']).trim(), originalBase, git), /Merged tree differs/u);

  git(['switch', '--quiet', '-c', 'stale', originalBase]);
  await writeFile(path.join(directory, 'stale.txt'), 'based on old main');
  git(['add', 'stale.txt']);
  git(['commit', '--quiet', '-m', 'Stale candidate']);
  git(['switch', '--quiet', 'main']);
  git(['merge', '--quiet', '--no-ff', '--no-edit', 'stale']);
  assert.throws(() => mergeCandidate(git(['rev-parse', 'HEAD']).trim(), originalMerge, git), /PR head is not based/u);

  // Main push checkout is bounded to 32 commits: a PR within the bound keeps its proof, a longer one fails closed.
  const mergeBranch = (name, commits) => {
    const before = git(['rev-parse', 'main']).trim();
    git(['switch', '--quiet', '-c', name, 'main']);
    for (let index = 0; index < commits; index++) git(['commit', '--quiet', '--allow-empty', '-m', `${name} ${index}`]);
    git(['switch', '--quiet', 'main']);
    git(['merge', '--quiet', '--no-ff', '--no-edit', name]);
    return { before, merge: git(['rev-parse', 'HEAD']).trim() };
  };
  for (const [name, commits, accepted] of [
    ['bounded-short', 3, true],
    ['bounded-long', 40, false],
  ]) {
    const { before, merge } = mergeBranch(name, commits);
    const bounded = path.join(directory, `${name}-clone`);
    git(['clone', '--quiet', '--depth=32', pathToFileURL(directory).href, bounded]);
    const inspect = () => mergeCandidate(merge, before, args => runGit(args, bounded));
    if (accepted) assert.equal(inspect().base, before);
    else assert.throws(inspect);
  }
});

test('[TEST-QUAL-002-002] rejected proof paths fail closed instead of accepting an older green or incomplete result', async () => {
  const mutations = [
    s => {
      s.prRun.pull_requests[0].base.sha = tree;
    },
    s => {
      s.pr.head = { ...s.pr.head, repo: { id: 999 } };
    },
    s => {
      s.prRun.head_repository = { id: 999 };
    },
    s => {
      s.prRun.head_branch = 'unrelated';
    },
    s => {
      s.runs.push({ ...s.prRun, id: 21, run_number: 21, conclusion: 'cancelled' });
    },
    s => {
      s.runs.push({ ...s.prRun, id: 21, run_number: 21, status: 'in_progress', conclusion: null });
    },
    s => {
      s.prRun.run_attempt = 2;
    },
    s => {
      s.jobs = s.jobs.filter(job => job.name !== 'certification');
    },
    s => {
      s.jobs.find(job => job.name === 'certification').steps[0].conclusion = 'skipped';
    },
    s => {
      s.artifacts[0].expired = true;
    },
    s => {
      s.artifacts[0].digest = 'bad';
    },
    s => {
      s.artifacts = s.artifacts.filter(item => !item.name.startsWith('ci-evidence-'));
    },
    s => {
      [...s.reports.values()][0].results[0].status = 'failed';
    },
  ];
  for (const mutate of mutations) {
    const { state, args } = fixture();
    mutate(state);
    await assert.rejects(verifyReusableMainProof(args), undefined, String(mutate));
  }
});

test('merged PR source proof carries the verified merge time for artifact producer ordering', async () => {
  const { args } = fixture(['package.json']);
  const receipt = await verifyReusableMainProof(args);
  assert.equal(receipt.mergedAt, new Date(merged).toISOString());
  assert.equal(receipt.headRef, 'feature/example');
});

test('selected producer evidence must still be valid for full proof', async () => {
  const next = fixture(['package.json']);
  next.state.reports.get('browser-full-writing').profileArtifact.artifactId = 999;
  await assert.rejects(verifyReusableMainProof(next.args), /stale producer artifact/);
});

function dedicatedFixture(workflowPath, files, extraSteps = []) {
  const { state, args } = fixture(files);
  const definition = DEDICATED_PROOFS[workflowPath];
  const model = workflowPath === '.github/workflows/full-model-oci-acceptance.yml';
  state.currentRun.path = workflowPath;
  if (model) state.currentRun.workflow_id = 43;
  else state.prRun.path = workflowPath;
  const job = {
    ...state.jobs[0],
    name: definition.job,
    id: 500,
    steps: [...definition.steps, ...extraSteps].map(name => ({ name, ...status })),
  };
  if (model) {
    state.jobs = state.jobs.filter(item => !item.name.startsWith('full-model-oci'));
    state.jobs.push(job);
  } else state.jobs = [job];
  const request = args.request;
  args.request = endpoint =>
    endpoint === 'actions/workflows/verify.yml'
      ? Promise.resolve({
          id: workflow_id,
          path: workflowPath === '.github/workflows/full-model-oci-acceptance.yml' ? '.github/workflows/verify.yml' : workflowPath,
        })
      : request(endpoint);
  args.request.paginate = request.paginate;
  return { state, args, job };
}

test('Ansible configuration reuse requires successful validation for the exact input tree', async () => {
  const workflow = '.github/workflows/deployment-config.yml';
  const { args, job } = dedicatedFixture(workflow, ['deploy/ansible/site.yml']);
  assert.equal((await verifyReusableDedicatedProof(args)).jobId, 500);
  job.steps.find(step => step.name === 'Check Ansible configuration').conclusion = 'skipped';
  await assert.rejects(verifyReusableDedicatedProof(args), /Check Ansible configuration/u);
});

test('standalone main model job reuses only the successful Verify PR caller lifecycle proof', async () => {
  const { args, job } = dedicatedFixture('.github/workflows/full-model-oci-acceptance.yml', ['package.json']);
  const receipt = await verifyReusableDedicatedProof(args);
  assert.equal(receipt.proofWorkflowPath, '.github/workflows/verify.yml');
  job.steps.find(step => step.name === 'Fail on missing or altered model cache files').conclusion = 'failure';
  await assert.rejects(verifyReusableDedicatedProof(args), /Required proof step/);
});

test('push backup reuse requires exact pre-merge lock and recovery proof', async () => {
  const workflowPath = '.github/workflows/push-backup.yml';
  const { state, args, job } = dedicatedFixture(workflowPath, ['deploy/backup/backup.sh']);
  const receipt = await verifyReusableDedicatedProof(args);
  assert.equal(receipt.workflowPath, workflowPath);
  assert.equal(receipt.proofWorkflowPath, workflowPath);
  assert.equal(receipt.jobId, 500);
  for (const step of job.steps) {
    step.conclusion = 'skipped';
    await assert.rejects(verifyReusableDedicatedProof(args), /Required proof step/);
    step.conclusion = 'success';
  }
  state.prRun.run_attempt = 2;
  await assert.rejects(verifyReusableDedicatedProof(args), /latest attempt/);
  state.prRun.run_attempt = 1;
  job.completed_at = '2026-11-17T10:07:00Z';
  await assert.rejects(verifyReusableDedicatedProof(args), /completed after merge/);
  job.completed_at = end;
  state.prRun.conclusion = 'failure';
  await assert.rejects(verifyReusableDedicatedProof(args), /not successful/);
});

test('merge queue plan binds the exact commit, base and diff and the complete graph', () => {
  const { git } = fixture(['package.json']);
  const candidate = mergeCandidate(sourceSha, base, git);
  const plan = createVerificationPlan({ files: ['package.json'], event: 'merge_group', sha: sourceSha, base });
  assert.doesNotThrow(() => assertQueuePlan(plan, candidate));
  const derive = overrides => createVerificationPlan({ files: ['package.json'], event: 'merge_group', sha: sourceSha, base, ...overrides });
  assert.throws(() => assertQueuePlan(derive({ sha: head }), candidate), /source mismatch/u);
  assert.throws(() => assertQueuePlan(derive({ base: tree }), candidate), /merged base/u);
  assert.throws(() => assertQueuePlan(derive({ files: ['docs/other.md'] }), candidate), /actual merge diff/u);
  assert.throws(
    () => assertQueuePlan(createVerificationPlan({ files: ['package.json'], event: 'pull_request', sha: sourceSha, base }), candidate),
    /not a merge group plan/u,
  );
});

function openQueueFixture(files = ['package.json']) {
  const { args, state, plan } = fixture(files);
  state.pr = { ...state.pr, state: 'open', merged: false, merged_at: null, merge_commit_sha: null };
  args.currentRun = {
    ...args.currentRun,
    event: 'merge_group',
    head_branch: `gh-readonly-queue/main/pr-7-${base}`,
    created_at: '2026-11-17T10:05:30Z',
  };
  return { args, state, plan };
}

test('single same-tree queue candidate reuses the original full PR source proof', async () => {
  const { args, plan, state } = openQueueFixture();
  const evidence = await readReusableQueueEvidence(args);
  assert.deepEqual(evidence.plan, plan);
  assert.equal(evidence.receipt.sourceSha, sourceSha);
  assert.equal(evidence.receipt.headSha, head);
  assert.equal(evidence.receipt.baseSha, base);
  assert.equal(evidence.receipt.tree, tree);
  assert.equal(evidence.receipt.prNumber, 7);
  assert.equal(evidence.receipt.runId, state.prRun.id);
  // A cleared run association does not weaken the exact queue-ref, open-PR,
  // repository, head, base and original plan identity checks.
  state.prRun.pull_requests = [];
  assert.equal((await readReusableQueueEvidence(args)).receipt.prNumber, 7);
});

test('queue proof cannot replace complete main obligations with an affected PR plan', async () => {
  await assert.rejects(readReusableQueueEvidence(openQueueFixture(['docs/README.md']).args), /Affected PR proof/u);
});

// Each rejection must come from its own guard: a message-only match shows which contract refused the proof.
const GENERIC = {
  EQ: /^Expected values to be strictly equal/u,
  MATCH: /^The input did not match the regular expression/u,
  OK: /^The expression evaluated to a falsy value/u,
};
const reasons = (error, expected) => {
  const first = String(error?.message).split('\n')[0];
  if (typeof expected === 'string' && Object.hasOwn(GENERIC, expected)) return GENERIC[expected].test(first);
  return expected instanceof RegExp ? expected.test(first) : first === expected;
};
const PROBE = process.env.CODEXIA_PROBE_REASONS === '1';
const expectReason = async (promise, expected, label) => {
  await assert.rejects(promise, error => {
    if (PROBE) {
      console.log(label, '=>', JSON.stringify(String(error?.message).split('\n')[0]));
      return true;
    }
    assert.ok(reasons(error, expected), `${label}: ${String(error?.message).split('\n')[0]}`);
    return true;
  });
};

test('[TEST-QUAL-002-003] merged PR main proof refuses every single malformed identity field for its own reason', async () => {
  const cases = [
    [
      'run id',
      'Invalid run number',
      ({ state }) => {
        state.prRun.id = 0;
      },
    ],
    [
      'run number',
      'Invalid run number',
      ({ state }) => {
        state.prRun.run_number = 0;
      },
    ],
    [
      'run attempt',
      'Invalid workflow run identity',
      ({ state }) => {
        state.prRun.run_attempt = 0;
      },
    ],
    [
      'workflow id',
      'No exact verification run',
      ({ state }) => {
        state.prRun.workflow_id = 99;
      },
    ],
    [
      'workflow path',
      'No exact verification run',
      ({ state }) => {
        state.prRun.path = '.github/workflows/other.yml';
      },
    ],
    [
      'no runs',
      'No exact verification run',
      ({ state }) => {
        state.runs = [];
      },
    ],
    [
      'duplicate run id',
      'Ambiguous workflow run inventory',
      ({ state }) => {
        state.runs.push({ ...state.prRun, run_number: 21 });
      },
    ],
    [
      'duplicate run number',
      'Ambiguous workflow run inventory',
      ({ state }) => {
        state.runs.push({ ...state.prRun, id: 21 });
      },
    ],
    [
      'jobs empty',
      'OK',
      ({ state }) => {
        state.jobs = [];
      },
    ],
    [
      'job source',
      'Job source mismatch',
      ({ state }) => {
        state.jobs[0].head_sha = tree;
      },
    ],
    [
      'job run',
      'Job run mismatch',
      ({ state }) => {
        state.jobs[0].run_id = 99;
      },
    ],
    [
      'job attempt zero',
      'Job attempt mismatch',
      ({ state }) => {
        state.jobs[0].run_attempt = 0;
      },
    ],
    [
      'job attempt future',
      'Job attempt mismatch',
      ({ state }) => {
        state.jobs[0].run_attempt = 2;
      },
    ],
    [
      'job unfinished',
      'Unfinished job',
      ({ state }) => {
        state.jobs[0].status = 'in_progress';
      },
    ],
    [
      'certification duplicate',
      'Missing or duplicate certification job',
      ({ state }) => {
        state.jobs.push({ ...state.jobs.find(j => j.name === 'certification') });
      },
    ],
    [
      'certification failed',
      'Certification did not succeed',
      ({ state }) => {
        state.jobs.find(j => j.name === 'certification').conclusion = 'failure';
      },
    ],
    [
      'associations not array',
      'OK',
      ({ state }) => {
        state.prRun.pull_requests = null;
      },
    ],
    [
      'association ambiguous',
      'Missing or ambiguous PR association',
      ({ state }) => {
        state.prRun.pull_requests.push({ ...state.prRun.pull_requests[0] });
      },
    ],
    [
      'association foreign head',
      'Missing or ambiguous PR association',
      ({ state }) => {
        state.prRun.pull_requests[0] = { ...state.prRun.pull_requests[0], head: { ...state.pr.head, sha: tree } };
      },
    ],
    [
      'association number',
      'Invalid associated PR number',
      ({ state }) => {
        state.prRun.pull_requests[0] = { ...state.prRun.pull_requests[0], number: 0 };
      },
    ],
    [
      'merged number mismatch',
      'EQ',
      ({ state }) => {
        state.pr.number = 8;
      },
    ],
    [
      'merged state',
      'EQ',
      ({ state }) => {
        state.pr.state = 'open';
      },
    ],
    [
      'merged head',
      'EQ',
      ({ state }) => {
        state.pr.head = { ...state.pr.head, sha: tree };
      },
    ],
    [
      'merged base ref',
      'EQ',
      ({ state }) => {
        state.pr.base = { ...state.pr.base, ref: 'dev' };
      },
    ],
    [
      'merged timestamp',
      'Invalid merge timestamp',
      ({ state }) => {
        state.pr.merged_at = 'never';
      },
    ],
    [
      'merged flag',
      'PR is not merged',
      ({ state }) => {
        state.pr.merged = false;
      },
    ],
    [
      'merge commit',
      'PR does not identify this merge commit',
      ({ state }) => {
        state.pr.merge_commit_sha = base;
      },
    ],
    [
      'foreign merged PR',
      'Foreign merged PR',
      ({ state }) => {
        state.pr.base = { ...state.pr.base, repo: { id: 999 } };
      },
    ],
    [
      'current run repo id',
      'OK',
      ({ args }) => {
        args.currentRun = { ...args.currentRun, repository: { ...repo, id: 0 } };
      },
    ],
    [
      'current run owner id',
      'OK',
      ({ args }) => {
        args.currentRun = { ...args.currentRun, repository: { ...repo, owner: { id: 0 } } };
      },
    ],
    [
      'current run workflow id',
      'OK',
      ({ args }) => {
        args.currentRun = { ...args.currentRun, workflow_id: 0 };
      },
    ],
    [
      'current run source',
      'Workflow source mismatch',
      ({ args }) => {
        args.currentRun = { ...args.currentRun, head_sha: tree };
      },
    ],
    [
      'current run event',
      'Workflow event mismatch',
      ({ args }) => {
        args.currentRun = { ...args.currentRun, event: 'workflow_dispatch' };
      },
    ],
    [
      'current run branch',
      'EQ',
      ({ args }) => {
        args.currentRun = { ...args.currentRun, head_branch: 'dev' };
      },
    ],
    [
      'current run repo foreign',
      'Foreign repository proof',
      ({ args }) => {
        args.currentRun = { ...args.currentRun, head_repository: { id: 999 } };
      },
    ],
    [
      'model missing',
      'Missing or duplicate Full-model job',
      ({ state }) => {
        state.jobs = state.jobs.filter(j => !j.name.startsWith('full-model-oci'));
      },
    ],
    [
      'model failed',
      'Selected Full-model proof did not succeed',
      ({ state }) => {
        state.jobs.find(j => j.name.startsWith('full-model-oci')).conclusion = 'failure';
      },
    ],
    [
      'model renamed',
      'EQ',
      ({ state }) => {
        state.jobs.find(j => j.name.startsWith('full-model-oci')).name = 'full-model-oci';
      },
    ],
  ];
  for (const [label, expected, mutate] of cases) {
    const f = fixture();
    mutate(f);
    await expectReason(readReusableMainEvidence(f.args), expected, label);
  }
});

test('queue candidate proof refuses every single malformed field for its own reason', async () => {
  const cases = [
    [
      'queue ref names another base',
      'Queue ref does not identify the exact base and PR',
      ({ args }) => {
        args.currentRun.head_branch = `gh-readonly-queue/main/pr-7-${tree}`;
      },
    ],
    [
      'queue ref missing',
      'Queue ref does not identify the exact base and PR',
      ({ args }) => {
        args.currentRun.head_branch = undefined;
      },
    ],
    [
      'queue ref pr zero',
      'Queue ref does not identify the exact base and PR',
      ({ args }) => {
        args.currentRun.head_branch = `gh-readonly-queue/main/pr-0-${base}`;
      },
    ],
    [
      'queue pr number',
      'EQ',
      ({ state }) => {
        state.pr.number = 8;
      },
    ],
    [
      'queue pr closed',
      'Queue PR is not open',
      ({ state }) => {
        state.pr.state = 'closed';
      },
    ],
    [
      'queue pr merged',
      'Queue PR is already merged',
      ({ state }) => {
        state.pr.merged = true;
      },
    ],
    [
      'queue pr head',
      'Queue PR head mismatch',
      ({ state }) => {
        state.pr.head = { ...state.pr.head, sha: tree };
      },
    ],
    [
      'queue pr base ref',
      'EQ',
      ({ state }) => {
        state.pr.base = { ...state.pr.base, ref: 'dev' };
      },
    ],
    [
      'queue pr base sha',
      'Queue PR base mismatch',
      ({ state }) => {
        state.pr.base = { ...state.pr.base, sha: tree };
      },
    ],
    [
      'queue pr foreign',
      'Foreign queue PR',
      ({ state }) => {
        state.pr.head = { ...state.pr.head, repo: { id: 999 } };
      },
    ],
    [
      'queue pr branch',
      'Workflow branch does not identify the queue PR head',
      ({ state }) => {
        state.pr.head = { ...state.pr.head, ref: 'other' };
      },
    ],
    [
      'queue associations not array',
      'Invalid PR association inventory',
      ({ state }) => {
        state.prRun.pull_requests = null;
      },
    ],
    [
      'queue association ambiguous',
      'Missing or ambiguous queue PR association',
      ({ state }) => {
        state.prRun.pull_requests.push({ ...state.prRun.pull_requests[0] });
      },
    ],
    [
      'queue association other number',
      'Missing or ambiguous queue PR association',
      ({ state }) => {
        state.prRun.pull_requests[0] = { ...state.prRun.pull_requests[0], number: 8 };
      },
    ],
    [
      'queue created invalid',
      'Invalid queue creation timestamp',
      ({ args }) => {
        args.currentRun.created_at = 'soon';
      },
    ],
    [
      'queue job after cutoff',
      'PR proof was completed after merge or queue creation',
      ({ state }) => {
        state.jobs[0].completed_at = '2026-11-17T10:06:00Z';
      },
    ],
    [
      'queue plan lacks obligations',
      'Verification plan does not match canonical impact rules',
      ({ state }) => {
        const plan = structuredClone(state.contents.get(100));
        plan.tasks = plan.tasks.slice(1);
        state.contents.set(100, plan);
      },
    ],
  ];
  for (const [label, expected, mutate] of cases) {
    const f = openQueueFixture();
    mutate(f);
    await expectReason(readReusableQueueEvidence(f.args), expected, label);
  }
});

test('candidate and plan helpers refuse every single malformed argument for its own reason', () => {
  const { git } = fixture(['package.json']);
  const rejectsReason = (fn, expected) => assert.throws(fn, error => reasons(error, expected), fn.toString());
  const MATCH = 'MATCH';
  rejectsReason(() => mergeCandidate('zz', base, git), MATCH);
  rejectsReason(() => mergeCandidate(sourceSha, 'zz', git), MATCH);
  rejectsReason(() => mergeCandidate(sourceSha, base, git, 'zz'), MATCH);
  rejectsReason(() => mergeCandidate(sourceSha, base, git, tree), 'Checkout is not the expected exact source');
  rejectsReason(() => mergeCandidate(sourceSha, tree, git), 'Push must advance exactly one merge commit');
  rejectsReason(() => mergeCandidate(sourceSha, base, c => (c[0] === 'rev-list' ? [head, base, head].join(' ') : git(c))), 'EQ');
  rejectsReason(() => mergeCandidate(sourceSha, base, c => (c[0] === 'rev-list' ? [sourceSha, base, 'zz'].join(' ') : git(c))), MATCH);
  rejectsReason(() => mergeCandidate(sourceSha, base, c => (c[1] === `${sourceSha}^{tree}` ? 'zz' : git(c))), MATCH);
  const prPlan = createVerificationPlan({ files: ['package.json'], event: 'pull_request', sha: head, base });
  const merge = mergeCandidate(sourceSha, base, git);
  assert.doesNotThrow(() => assertCandidatePlan(prPlan, merge));
  rejectsReason(
    () => assertCandidatePlan(createVerificationPlan({ files: ['package.json'], event: 'push', sha: head, base }), merge),
    'EQ',
  );
  rejectsReason(
    () => assertCandidatePlan(createVerificationPlan({ files: ['package.json'], event: 'pull_request', sha: tree, base }), merge),
    'PR plan source mismatch',
  );
  rejectsReason(
    () => assertCandidatePlan(createVerificationPlan({ files: ['package.json'], event: 'pull_request', sha: head, base: tree }), merge),
    'PR was not verified against the merged base',
  );
  rejectsReason(
    () => assertCandidatePlan(createVerificationPlan({ files: ['docs/x.md'], event: 'pull_request', sha: head, base }), merge),
    'PR impact does not cover actual merge diff',
  );
  const affected = fixture(['docs/README.md']);
  rejectsReason(
    () => assertCandidatePlan(affected.plan, mergeCandidate(sourceSha, base, affected.git)),
    'Affected PR proof cannot yet replace complete main verification',
  );
  const names = ['plan', 'full_model_oci', 'biome', 'unit', 'types', 'profile_core', 'profile_full', 'oci'];
  const needs = Object.fromEntries(names.map(name => [name, { result: name === 'plan' ? 'success' : 'skipped' }]));
  rejectsReason(() => assertCompactNeeds({ ...needs, extra: { result: 'skipped' } }), 'Incomplete compact DAG outcomes');
  rejectsReason(() => assertCompactNeeds(Object.fromEntries(Object.entries(needs).slice(1))), 'Incomplete compact DAG outcomes');
  rejectsReason(() => assertCompactNeeds({ ...needs, plan: { result: 'failure' } }), 'EQ');
  rejectsReason(
    () => assertCompactNeeds({ ...needs, oci: { result: 'success' } }),
    'Compact certification requires every expensive group to be skipped',
  );
});

test('dedicated proof refuses every single malformed workflow, job and step for its own reason', async () => {
  const workflow = '.github/workflows/push-backup.yml';
  const model = '.github/workflows/full-model-oci-acceptance.yml';
  const cases = [
    [
      'not dedicated',
      'Not an independent verification workflow',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ args }) => {
        args.currentRun.path = '.github/workflows/other.yml';
      },
    ],
    [
      'verify path',
      'EQ',
      () => dedicatedFixture(model, ['package.json']),
      ({ args }) => {
        const request = args.request;
        args.request = e => (e === 'actions/workflows/verify.yml' ? Promise.resolve({ id: workflow_id, path: 'x.yml' }) : request(e));
        args.request.paginate = request.paginate;
      },
    ],
    [
      'verify id',
      'Invalid Verify workflow identity',
      () => dedicatedFixture(model, ['package.json']),
      ({ args }) => {
        const request = args.request;
        args.request = e =>
          e === 'actions/workflows/verify.yml' ? Promise.resolve({ id: 0, path: '.github/workflows/verify.yml' }) : request(e);
        args.request.paginate = request.paginate;
      },
    ],
    [
      'duplicate job',
      'Unexpected dedicated PR job inventory',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ state, job }) => {
        state.jobs.push({ ...job, id: 501 });
      },
    ],
    [
      'missing job',
      'Missing or duplicate dedicated proof job',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ job }) => {
        job.name = 'other';
      },
    ],
    [
      'job failed',
      'Dedicated PR proof did not succeed',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ job }) => {
        job.conclusion = 'failure';
      },
    ],
    [
      'job id',
      'Dedicated PR proof did not succeed',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ job }) => {
        job.id = 0;
      },
    ],
    [
      'duplicate step',
      'Missing or duplicate proof step: Check backup Bash and native lifecycle syntax',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ job }) => {
        job.steps.push({ ...job.steps[0] });
      },
    ],
    [
      'no steps',
      'Missing or duplicate proof step: Check backup Bash and native lifecycle syntax',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ job }) => {
        delete job.steps;
      },
    ],
    [
      'step failed',
      'Required proof step did not succeed: Check backup Bash and native lifecycle syntax',
      () => dedicatedFixture(workflow, ['deploy/backup/backup.sh']),
      ({ job }) => {
        job.steps[0].conclusion = 'failure';
      },
    ],
  ];
  for (const [label, expected, make, mutate] of cases) {
    const f = make();
    mutate(f);
    await expectReason(verifyReusableDedicatedProof(f.args), expected, label);
  }
});

test('proof commands refuse a wrong event, ref, identity or payload before trusting any run', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-reuse-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = new URL('./reuse-merged-pr.mjs', import.meta.url).pathname;
  const queueRef = `refs/heads/gh-readonly-queue/main/pr-7-${base}`;
  let counter = 0;
  const run = async ({ command = 'dedicated', env = {}, payload = {} }) => {
    const eventPath = path.join(directory, `event-${counter}.json`);
    const output = path.join(directory, `output-${counter++}.txt`);
    await writeFile(eventPath, JSON.stringify(payload));
    await writeFile(output, '');
    const result = spawnSync(process.execPath, [script, command], {
      encoding: 'utf8',
      timeout: 20000,
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: repository,
        GITHUB_REPOSITORY_ID: '123',
        GITHUB_REPOSITORY_OWNER_ID: '10',
        GITHUB_SHA: sourceSha,
        GITHUB_RUN_ID: '30',
        GH_TOKEN: 'token',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: output,
        HTTPS_PROXY: 'http://127.0.0.1:9',
        HTTP_PROXY: 'http://127.0.0.1:9',
        ...env,
      },
    });
    return { ...result, output: await readFile(output, 'utf8') };
  };
  const pushPayload = { ref: 'refs/heads/main', after: sourceSha, forced: false, deleted: false, before: base };
  const queuePayload = { merge_group: { head_sha: sourceSha, head_ref: queueRef, base_ref: 'refs/heads/main', base_sha: base } };
  const queueEnv = { GITHUB_EVENT_NAME: 'merge_group', GITHUB_REF: queueRef };
  const refusedEarly = [
    ['unknown command', { command: 'bogus' }, /falsy value/u],
    ['queue cannot be dedicated', { env: queueEnv, payload: queuePayload }, /strictly equal/u],
    [
      'manual run cannot plan queue reuse',
      { command: 'plan', env: { GITHUB_EVENT_NAME: 'workflow_dispatch' }, payload: pushPayload },
      /strictly equal/u,
    ],
    [
      'PR cannot certify queue reuse',
      { command: 'certify', env: { GITHUB_EVENT_NAME: 'pull_request' }, payload: pushPayload },
      /strictly equal/u,
    ],
    [
      'queue ref',
      { command: 'plan', env: { ...queueEnv, GITHUB_REF: 'refs/heads/main' }, payload: queuePayload },
      /Not a main merge queue ref/u,
    ],
    ['push on a branch', { env: { GITHUB_REF: 'refs/heads/dev' }, payload: pushPayload }, /strictly equal/u],
    ['pull request event', { env: { GITHUB_EVENT_NAME: 'pull_request' }, payload: pushPayload }, /strictly equal/u],
    ['bad sha', { env: { GITHUB_SHA: 'zz' }, payload: pushPayload }, /did not match/u],
    ['bad run id', { env: { GITHUB_RUN_ID: '0' }, payload: pushPayload }, /did not match/u],
    ['no token', { env: { GH_TOKEN: '' }, payload: pushPayload }, /falsy value/u],
    ['no event path', { env: { GITHUB_EVENT_PATH: '' }, payload: pushPayload }, /falsy value/u],
  ];
  for (const [label, options, expected] of refusedEarly) {
    const result = await run(options);
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, expected, label);
    assert.equal(result.output, '', label);
  }
  const unavailable = [
    ['push ref', { payload: { ...pushPayload, ref: 'refs/heads/dev' } }, 'Expected values to be strictly equal:'],
    ['push after', { payload: { ...pushPayload, after: base } }, 'Expected values to be strictly equal:'],
    ['push forced', { payload: { ...pushPayload, forced: true } }, 'Expected values to be strictly equal:'],
    [
      'main queue proof rejects forced push',
      { command: 'plan', payload: { ...pushPayload, forced: true } },
      'Expected values to be strictly equal:',
    ],
    ['push deleted', { payload: { ...pushPayload, deleted: true } }, 'Expected values to be strictly equal:'],
    [
      'queue source',
      { command: 'plan', env: queueEnv, payload: { merge_group: { ...queuePayload.merge_group, head_sha: base } } },
      'Queue event source mismatch',
    ],
    [
      'queue head ref',
      { command: 'plan', env: queueEnv, payload: { merge_group: { ...queuePayload.merge_group, head_ref: 'other' } } },
      'Queue event ref mismatch',
    ],
    [
      'queue base ref',
      { command: 'plan', env: queueEnv, payload: { merge_group: { ...queuePayload.merge_group, base_ref: 'refs/heads/dev' } } },
      'Queue event base ref mismatch',
    ],
    [
      'queue base sha',
      { command: 'plan', env: queueEnv, payload: { merge_group: { ...queuePayload.merge_group, base_sha: 'zz' } } },
      'The input did not match the regular expression',
    ],
    ['queue no merge group', { command: 'plan', env: queueEnv, payload: {} }, 'Queue event source mismatch'],
  ];
  for (const [label, options, expected] of unavailable) {
    const result = await run(options);
    assert.equal(result.status, 0, label + result.stderr);
    const reason = result.stdout.split('\n')[0].replace('Source proof unavailable; execute full graph: ', '');
    assert.ok(reason.startsWith(expected), `${label}: ${reason}`);
    if (!expected.startsWith('Expected values')) assert.ok(!reason.startsWith('Expected values'), label);
    assert.equal(result.output, 'eligible=false\n', label);
  }
});

test('an unselected Full-model job must be the skipped placeholder', async () => {
  const make = () => fixture(['packages/core/test/a.test.ts']);
  const ok = make();
  assert.equal(ok.plan.full_model_oci, false);
  await readReusableMainEvidence(ok.args);
  const renamed = make();
  renamed.state.jobs.find(j => j.name === 'full-model-oci').name = 'full-model-oci / Run pinned Full model lifecycle on rootless Podman';
  await expectReason(readReusableMainEvidence(renamed.args), 'EQ', 'unselected model renamed');
  const executed = make();
  executed.state.jobs.find(j => j.name === 'full-model-oci').conclusion = 'success';
  await expectReason(readReusableMainEvidence(executed.args), 'EQ', 'unselected model executed');
});

test('main revalidates a completed full queue run of exactly the same SHA and configuration-bound plan', async () => {
  const { args, state, plan } = fixture(['package.json'], 'merge_group');
  const configurationIdentity = 'e'.repeat(64);
  const mainPlan = createVerificationPlan({ files: plan.files, event: 'push', sha: sourceSha, base, configurationIdentity });
  const { get: request } = createGitHubProofClient({
    repository,
    token: 'fixture-token',
    request: async address => {
      const url = new URL(String(address));
      return Response.json(await args.request(url.pathname.replace(`/repos/${repository}/`, '') + url.search));
    },
  });
  const input = { ...args, request, currentRun: { ...args.currentRun, created_at: merged }, mainPlan, configurationIdentity };
  const evidence = await sourceProof.readReusableMainQueueEvidence(input);
  assert.equal(evidence.receipt.headSha, sourceSha);
  assert.equal(evidence.receipt.runId, state.prRun.id);
  await assert.rejects(
    sourceProof.readReusableMainQueueEvidence({ ...input, configurationIdentity: tree + tree.slice(0, 24) }),
    /configuration/u,
  );
  state.prRun.head_sha = head;
  await assert.rejects(sourceProof.readReusableMainQueueEvidence(input), /No exact verification run/u);
  state.prRun.head_sha = sourceSha;
  state.runs.push({ ...state.prRun, id: 21, run_number: 21, conclusion: 'failure' });
  await assert.rejects(sourceProof.readReusableMainQueueEvidence(input), /Latest Queue verification is not successful/u);
  state.runs.pop();
  state.jobs.at(-1).steps = [{ name: 'Certify reused exact-tree queue proof', ...status }];
  await assert.rejects(sourceProof.readReusableMainQueueEvidence(input), /proof step/u);
  state.jobs.at(-1).steps = [{ name: 'Certify every required exact-source matrix element', ...status }];
  state.artifacts[0].expired = true;
  await assert.rejects(sourceProof.readReusableMainQueueEvidence(input));
});
