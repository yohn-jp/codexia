import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createVerificationPlan } from '../impact/plan.mjs';
import { assessMergeReadiness, isMergeObservationCurrent } from './merge-readiness.mjs';

const mainSha = 'a'.repeat(40),
  head = 'b'.repeat(40);
const repo = { id: 1, full_name: 'yohn-jp/codexia' };
const pr = { state: 'open', head: { sha: head, repo }, base: { ref: 'main', sha: mainSha, repo } };
const run = {
  id: 2,
  run_number: 3,
  workflow_id: 4,
  path: '.github/workflows/verify.yml',
  event: 'pull_request',
  head_sha: head,
  repository: repo,
  head_repository: repo,
  status: 'completed',
  conclusion: 'success',
};
const input = { pr, mainSha, mergeBase: mainSha, runs: [run], workflowId: 4 };
const plan = files => createVerificationPlan({ files, event: 'pull_request', sha: head, base: mainSha });

test('merge readiness distinguishes full proof, affected proof, stale base and latest failed or pending runs', () => {
  assert.equal(assessMergeReadiness(input).status, 'inspect-plan');
  assert.equal(assessMergeReadiness({ ...input, plan: plan(['package.json']) }).status, 'compact-candidate');
  assert.equal(assessMergeReadiness({ ...input, plan: plan(['docs/authoring.sdoc']) }).status, 'full-main-required');
  assert.equal(assessMergeReadiness({ ...input, mergeBase: 'c'.repeat(40) }).status, 'not-ready');
  assert.equal(
    assessMergeReadiness({ ...input, runs: [run, { ...run, id: 3, run_number: 4, status: 'in_progress', conclusion: null }] }).status,
    'not-ready',
  );
  assert.equal(
    assessMergeReadiness({ ...input, runs: [run, { ...run, id: 3, run_number: 4, conclusion: 'failure' }] }).status,
    'not-ready',
  );
  assert.equal(
    assessMergeReadiness({
      ...input,
      plan: createVerificationPlan({ files: null, event: 'pull_request', sha: head, base: 'c'.repeat(40) }),
    }).status,
    'not-ready',
  );
  assert.equal(assessMergeReadiness({ ...input, runs: [run, run] }).status, 'not-ready');
});

test('merge readiness rejects a PR whose base changes during observation', () => {
  assert.equal(isMergeObservationCurrent({ initialPr: pr, currentPr: pr, mainSha, currentMainSha: mainSha }), true);
  assert.equal(
    isMergeObservationCurrent({
      initialPr: pr,
      currentPr: { ...pr, base: { ...pr.base, ref: 'release' } },
      mainSha,
      currentMainSha: mainSha,
    }),
    false,
  );
  assert.equal(
    isMergeObservationCurrent({
      initialPr: pr,
      currentPr: { ...pr, base: { ...pr.base, sha: 'c'.repeat(40) } },
      mainSha,
      currentMainSha: mainSha,
    }),
    false,
  );
  assert.equal(
    isMergeObservationCurrent({
      initialPr: pr,
      currentPr: { ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } },
      mainSha,
      currentMainSha: mainSha,
    }),
    false,
  );
  assert.equal(isMergeObservationCurrent({ initialPr: pr, currentPr: pr, mainSha, currentMainSha: 'd'.repeat(40) }), false);
});

test('queue mode drops only the main-base requirement; direct merge keeps it', () => {
  const stale = { ...input, mergeBase: 'c'.repeat(40) };
  assert.equal(assessMergeReadiness(stale).status, 'not-ready');
  assert.equal(assessMergeReadiness({ ...stale, queue: true }).status, 'queue-candidate');
  // The exact-head Verify, repository, state and inventory obligations remain.
  assert.equal(assessMergeReadiness({ ...stale, queue: true, runs: [{ ...run, conclusion: 'failure' }] }).status, 'not-ready');
  assert.equal(assessMergeReadiness({ ...stale, queue: true, runs: [run, run] }).status, 'not-ready');
  assert.equal(assessMergeReadiness({ ...stale, queue: true, runs: [] }).status, 'not-ready');
  assert.equal(assessMergeReadiness({ ...stale, queue: true, pr: { ...pr, state: 'closed' } }).status, 'not-ready');
  assert.equal(assessMergeReadiness({ ...stale, queue: true, pr: { ...pr, base: { ...pr.base, ref: 'release' } } }).status, 'not-ready');
  const moved = { initialPr: pr, currentPr: { ...pr, base: { ...pr.base, sha: 'c'.repeat(40) } }, mainSha, currentMainSha: 'd'.repeat(40) };
  assert.equal(isMergeObservationCurrent(moved), false);
  assert.equal(isMergeObservationCurrent({ ...moved, queue: true }), true);
  assert.equal(
    isMergeObservationCurrent({ ...moved, queue: true, currentPr: { ...pr, head: { ...pr.head, sha: 'e'.repeat(40) } } }),
    false,
  );
});

test('merge readiness refuses a malformed main SHA and an invalid command line before any network use', () => {
  const pr = { state: 'open', base: { ref: 'main' }, head: { sha: 'c'.repeat(40) } };
  assert.throws(
    () => assessMergeReadiness({ pr, mainSha: 'zz', mergeBase: 'zz', runs: [], workflowId: 1 }),
    error => error.code === 'ERR_ASSERTION' && /^The input did not match the regular expression/u.test(error.message),
  );
  const script = new URL('./merge-readiness.mjs', import.meta.url).pathname;
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      timeout: 20000,
      env: { PATH: process.env.PATH, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' },
    });
  for (const [args, expected] of [
    [[], /^Merge readiness unavailable: Usage: merge-readiness\.mjs PR_NUMBER \[--queue\]/u],
    [['abc'], /^Merge readiness unavailable: Usage: merge-readiness\.mjs PR_NUMBER \[--queue\]/u],
    [['0'], /^Merge readiness unavailable: Usage: merge-readiness\.mjs PR_NUMBER \[--queue\]/u],
    [['7', '8'], /^Merge readiness unavailable: Expected values to be strictly equal/u],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr.replace(/\s+/gu, ' '), expected, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
  }
});
