import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { VERIFICATION_TASKS } from './contract.mjs';
import { createVerificationPlan, readVerificationFiles, validateVerificationPlan } from './plan.mjs';
import { assertMergeGroupIdentity, selectScanAdmission } from './security-admission.mjs';

const { parse } = createRequire(new URL('../../../packages/core/package.json', import.meta.url))('yaml');
const workflow = name => parse(readFileSync(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const other = 'c'.repeat(40);

test('Merge Queue candidates always run full verification regardless of the diff', () => {
  for (const files of [[], ['docs/README.md'], ['app/src/editor.tsx'], null]) {
    const plan = createVerificationPlan({ files, event: 'merge_group', sha: head, base });
    assert.equal(plan.mode, 'full');
    assert.equal(plan.event, 'merge_group');
    assert.equal(plan.base, base);
    assert.deepEqual(plan.tasks.filter(task => task !== 'swift-linux'), VERIFICATION_TASKS.filter(task => task !== 'swift-linux'));
    assert.equal(validateVerificationPlan(plan), plan);
  }
});

test('Merge Queue plans reject missing, self or malformed identities and recertification', () => {
  assert.throws(() => createVerificationPlan({ files: [], event: 'merge_group', sha: head }), /exact base/u);
  assert.throws(() => createVerificationPlan({ files: [], event: 'merge_group', sha: head, base: head }), /exact base/u);
  assert.throws(() => createVerificationPlan({ files: [], event: 'merge_group', sha: head, base: 'bad' }), /identity/u);
  assert.throws(() => createVerificationPlan({ files: [], event: 'merge_group', sha: head, base, configurationIdentity: 'f'.repeat(64) }),
    /restricted/u);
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
        env: { ...process.env, GITHUB_EVENT_NAME: 'merge_group', GITHUB_EVENT_PATH: file, CODEXIA_EXPECTED_SHA: head,
          CODEXIA_CI_PLAN_PATH: `${dir}/plan.json` },
        stdio: 'pipe',
      });
      return 0;
    } catch (error) {
      return error.status;
    } finally {
      execFileSync('rm', ['-rf', dir]);
    }
  };
  for (const payload of [{}, { merge_group: {} }, { merge_group: { head_sha: head } }, { merge_group: { base_sha: base } },
    { merge_group: { head_sha: other, base_sha: base } }, { merge_group: { head_sha: head, base_sha: 'bad' } },
    { pull_request: { base: { sha: base } } }]) {
    assert.notEqual(run(payload), 0, JSON.stringify(payload));
  }
});

test('security admission scans a queue candidate fully and rejects incomplete identity', () => {
  assert.deepEqual(selectScanAdmission(['docs/a.sdoc'], 'merge_group'), {
    codeql: true, trivy: true, reason: 'main, merge group, scheduled, invalid or unavailable PR diff',
  });
  assertMergeGroupIdentity({ base, head, checkoutSha: head });
  for (const value of [
    { base: '', head, checkoutSha: head }, { base, head: '', checkoutSha: head }, { base, head, checkoutSha: other },
    { base: head, head, checkoutSha: head }, { base: 'x', head, checkoutSha: head }, { head, checkoutSha: head },
  ]) assert.throws(() => assertMergeGroupIdentity(value), /merge group identity/u);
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
  for (const job of Object.values(verify.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.with?.ref) assert.match(String(step.with.ref), /github\.sha|head\.sha|github\.ref/u);
    }
  }
});

test('Merge Queue never starts release, publish or deployment workflows', () => {
  const release = ['backend-release', 'frontend-release', 'publish-oci', 'backend-deployment-handoff', 'production-bootstrap',
    'bootstrap-release', 'push-host', 'push-app-lifecycle', 'push-backup', 'ansible-host', 'deployment-config'];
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
