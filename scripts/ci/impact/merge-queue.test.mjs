import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VERIFICATION_TASKS } from './contract.mjs';
import {
  assertExactMergeGroupImpact,
  assertExactSwiftWorkflowImpact,
  createVerificationPlan,
  readSwiftWorkflowUnchanged,
  readVerificationFiles,
  validateVerificationPlan,
} from './plan.mjs';
import { assertMergeGroupIdentity, selectScanAdmission } from './security-admission.mjs';

const { parse } = createRequire(new URL('../../../packages/core/package.json', import.meta.url))('yaml');
const workflow = name => parse(readFileSync(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const other = 'c'.repeat(40);

test('Merge Queue candidates always plan full verification regardless of the diff', () => {
  for (const files of [[], ['docs/README.md'], ['app/src/editor.tsx'], null]) {
    const plan = createVerificationPlan({ files, event: 'merge_group', sha: head, base });
    assert.equal(plan.mode, 'full');
    assert.equal(plan.event, 'merge_group');
    assert.equal(plan.base, base);
    assert.deepEqual(
      plan.tasks.filter(task => task !== 'swift-linux'),
      VERIFICATION_TASKS.filter(task => task !== 'swift-linux'),
    );
    assert.equal(validateVerificationPlan(plan), plan);
  }
});

test('Merge Queue plans reject missing, self or malformed identities and recertification', () => {
  assert.throws(() => createVerificationPlan({ files: [], event: 'merge_group', sha: head }), /exact base/u);
  assert.throws(() => createVerificationPlan({ files: [], event: 'merge_group', sha: head, base: head }), /exact base/u);
  assert.throws(() => createVerificationPlan({ files: [], event: 'merge_group', sha: head, base: 'bad' }), /identity/u);
  assert.throws(
    () => createVerificationPlan({ files: [], event: 'merge_group', sha: head, base, configurationIdentity: 'f'.repeat(64) }),
    /restricted/u,
  );
  const plan = createVerificationPlan({ files: [], event: 'merge_group', sha: head, base });
  assert.throws(() => validateVerificationPlan({ ...plan, mode: 'affected' }), /canonical/u);
});

test('Merge Queue diff is read from the exact group interval and fails closed when unavailable', () => {
  assert.equal(readVerificationFiles({ event: 'merge_group', base: undefined, sha: head }), null);
  assert.equal(readVerificationFiles({ event: 'merge_group', base: 'not-a-sha', sha: head }), null);
  assert.equal(readVerificationFiles({ event: 'merge_group', base: other, sha: head }), null);
});

test('plan.mjs rejects merge_group events without an exact candidate identity', () => {
  const run = payload => {
    const dir = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
    const file = `${dir}/event.json`;
    execFileSync('node', ['-e', `require('fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(payload))})`]);
    try {
      execFileSync('node', ['scripts/ci/impact/plan.mjs'], {
        cwd: new URL('../../../', import.meta.url),
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: 'merge_group',
          GITHUB_EVENT_PATH: file,
          CODEXIA_EXPECTED_SHA: head,
          CODEXIA_CI_PLAN_PATH: `${dir}/plan.json`,
        },
        stdio: 'pipe',
      });
      return 0;
    } catch (error) {
      return error.status;
    } finally {
      execFileSync('rm', ['-rf', dir]);
    }
  };
  for (const payload of [
    {},
    { merge_group: {} },
    { merge_group: { head_sha: head } },
    { merge_group: { base_sha: base } },
    { merge_group: { head_sha: other, base_sha: base } },
    { merge_group: { head_sha: head, base_sha: 'bad' } },
    { pull_request: { base: { sha: base } } },
  ]) {
    assert.notEqual(run(payload), 0, JSON.stringify(payload));
  }
});

test('security admission scans a queue candidate fully and rejects incomplete identity', () => {
  assert.deepEqual(selectScanAdmission(['docs/a.sdoc'], 'merge_group'), {
    codeql: true,
    trivy: true,
    reason: 'main, merge group, scheduled, invalid or unavailable PR diff',
  });
  assertMergeGroupIdentity({ base, head, checkoutSha: head });
  for (const value of [
    { base: '', head, checkoutSha: head },
    { base, head: '', checkoutSha: head },
    { base, head, checkoutSha: other },
    { base: head, head, checkoutSha: head },
    { base: 'x', head, checkoutSha: head },
    { head, checkoutSha: head },
  ])
    assert.throws(() => assertMergeGroupIdentity(value), /merge group identity/u);
});

test('the three required workflows subscribe to checks_requested and keep their required check names', () => {
  const expected = {
    verify: ['certification'],
    codeql: ['Analyze (javascript-typescript)'],
    'security-scans': ['Trivy (dependencies and IaC)', 'Gitleaks (Git history)'],
  };
  for (const [file, names] of Object.entries(expected)) {
    const doc = workflow(file);
    assert.deepEqual(doc.on.merge_group, { types: ['checks_requested'] }, file);
    assert.ok(doc.on.pull_request !== undefined && doc.on.push, `${file} keeps PR and main triggers`);
    const jobNames = Object.values(doc.jobs).map(job => job.name);
    for (const name of names) assert.ok(jobNames.includes(name), `${file} keeps ${name}`);
  }
});

test('queue runs never cancel each other and never take PR-only paths', () => {
  for (const file of ['verify', 'codeql', 'security-scans']) {
    const doc = workflow(file);
    assert.match(String(doc.concurrency['cancel-in-progress']), /event_name == 'pull_request'/u, file);
  }
  const text = readFileSync(new URL('../../../.github/workflows/verify.yml', import.meta.url), 'utf8');
  assert.match(text, /CODEXIA_MERGE_GROUP_BASE: \$\{\{ github\.event\.merge_group\.base_sha/u);
  const verify = workflow('verify');
  const plan = verify.jobs.plan.steps;
  assert.equal(plan.find(step => step.id === 'taskproof').if, "github.event_name == 'pull_request'");
  assert.match(plan.find(step => step.id === 'reuse').if, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/u);
  assert.match(plan.find(step => step.id === 'reuse').if, /github\.event_name == 'merge_group'/u);
  const compact = verify.jobs.certification.steps.find(step => step.name === 'Certify reused exact-tree queue proof');
  assert.equal(compact.if, "needs.plan.outputs.reuse == 'true' && github.event_name == 'merge_group'");
  for (const job of Object.values(verify.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.with?.ref) assert.match(String(step.with.ref), /github\.sha|head\.sha|github\.ref/u);
    }
  }
});

test('Merge Queue never starts release, publish or deployment workflows', () => {
  const release = [
    'backend-release',
    'frontend-release',
    'publish-oci',
    'backend-deployment-handoff',
    'production-bootstrap',
    'bootstrap-release',
    'push-host',
    'push-app-lifecycle',
    'push-backup',
    'ansible-host',
    'deployment-config',
  ];
  for (const file of release) {
    const doc = workflow(file);
    assert.equal(doc.on.merge_group, undefined, `${file} must not run on merge_group`);
  }
  for (const file of ['backend-release', 'frontend-release']) {
    const trigger = workflow(file).on.workflow_run;
    if (!trigger) continue;
    assert.deepEqual(trigger.branches, ['main'], `${file} accepts only completed main runs`);
  }
});

test('a real generated queue candidate binds base, head, diff and full plan; regenerated groups reject old plans', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'codexia-queue-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (name, text) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  };
  const commit = message => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const planFor = (base, sha) =>
    createVerificationPlan({
      files: readVerificationFiles({ event: 'merge_group', base, sha, cwd: root }),
      event: 'merge_group',
      sha,
      base,
    });
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Codexia CI');
    git('config', 'user.email', 'ci@example.invalid');
    write('README.md', 'base\n');
    const verifyPath = '.github/workflows/verify.yml';
    const verify =
      'name: Verify\njobs:\n  plan:\n    runs-on: ubuntu-24.04\n  unit:\n    needs: [plan]\n    runs-on: ubuntu-24.04\n  certification:\n    needs: [unit]\n    runs-on: ubuntu-24.04\n  repowise_coverage:\n    runs-on: ubuntu-24.04\n';
    write(verifyPath, verify);
    const main0 = commit('base');
    write(verifyPath, verify.replace('repowise_coverage:\n    runs-on: ubuntu-24.04', 'repowise_coverage:\n    runs-on: ubuntu-22.04'));
    const unrelatedWorkflow = commit('independent Verify job');
    const impact = { files: [verifyPath], event: 'merge_group', base: main0, sha: unrelatedWorkflow, cwd: root };
    assert.equal(readSwiftWorkflowUnchanged(impact), true);
    const narrowed = createVerificationPlan({ ...impact, swiftWorkflowUnchanged: true });
    assert.ok(!narrowed.tasks.includes('swift-linux'));
    assert.doesNotThrow(() => assertExactSwiftWorkflowImpact(narrowed, impact));
    assert.throws(() => assertExactSwiftWorkflowImpact(narrowed, { ...impact, sha: other }), /exact source/u);
    write(verifyPath, verify.replace('needs: [plan]\n    runs-on: ubuntu-24.04', 'needs: [plan]\n    runs-on: ubuntu-22.04'));
    const changedUnit = commit('Swift runner change');
    assert.equal(readSwiftWorkflowUnchanged({ ...impact, sha: changedUnit }), false);
    assert.throws(() => assertExactSwiftWorkflowImpact(narrowed, { ...impact, sha: changedUnit }), /exact source/u);
    assert.equal(readSwiftWorkflowUnchanged({ ...impact, files: [verifyPath, 'ios/CodexiaEditor/Package.swift'] }), false);
    git('reset', '--hard', main0);
    git('checkout', '-qb', 'pr-a');
    write('docs/a.md', 'a\n');
    commit('pr a');
    git('checkout', '-q', 'main');
    // Queue generated candidate: PR A merged onto the current base.
    git('checkout', '-qb', 'queue-a');
    git('merge', '--no-ff', '-qm', 'queue candidate A', 'pr-a');
    const groupA = git('rev-parse', 'HEAD');
    const planA = planFor(main0, groupA);
    assert.equal(planA.mode, 'full');
    assert.deepEqual(planA.files, ['docs/a.md']);
    assertExactMergeGroupImpact(planA, main0, ['docs/a.md']);
    // Tampered base, files, event and affected-mode plans never certify the candidate.
    assert.throws(() => assertExactMergeGroupImpact(planA, other, ['docs/a.md']), /base does not match/u);
    assert.throws(() => assertExactMergeGroupImpact(planA, main0, []), /exact merge group diff/u);
    assert.throws(() => assertExactMergeGroupImpact({ ...planA, mode: 'affected' }, main0, ['docs/a.md']), /canonical|every obligation/u);
    assert.throws(
      () =>
        assertExactMergeGroupImpact(
          createVerificationPlan({ files: ['docs/a.md'], event: 'pull_request', sha: groupA, base: main0 }),
          main0,
          ['docs/a.md'],
        ),
      /merge group plan/u,
    );
    // The base advances; the group is regenerated with another SHA and diff. The old plan is rejected.
    git('checkout', '-q', 'main');
    git('merge', '--ff-only', '-q', 'queue-a');
    const main1 = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'pr-b');
    write('docs/b.md', 'b\n');
    commit('pr b');
    git('checkout', '-q', 'main');
    git('checkout', '-qb', 'queue-b');
    git('merge', '--no-ff', '-qm', 'queue candidate B', 'pr-b');
    const groupB = git('rev-parse', 'HEAD');
    const planB = planFor(main1, groupB);
    assert.deepEqual(planB.files, ['docs/b.md']);
    assertExactMergeGroupImpact(planB, main1, ['docs/b.md']);
    assert.notEqual(planA.sha, planB.sha);
    assert.throws(() => assertExactMergeGroupImpact(planA, main1, ['docs/b.md']), /base does not match/u);
    assert.throws(() => assertExactMergeGroupImpact({ ...planA, base: main1 }, main1, ['docs/b.md']), /exact base|exact merge group diff/u);
    // A candidate whose base is not its ancestor yields no diff and no certifiable files.
    assert.equal(readVerificationFiles({ event: 'merge_group', base: 'f'.repeat(40), sha: groupB, cwd: root }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
