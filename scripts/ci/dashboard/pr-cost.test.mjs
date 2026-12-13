import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizePrCost } from './pr-cost.mjs';

const sha = char => char.repeat(40);
const run = (id, commit, result, pr = 42) => ({
  id,
  head_sha: sha(commit),
  pull_requests: [{ number: pr }],
  status: 'completed',
  conclusion: result,
});

test('PR cost counts unique executed HEADs, runs and observed runner seconds', () => {
  const inventory = [
    run(1, 'a', 'success'),
    run(2, 'a', 'cancelled'),
    run(3, 'b', 'failure'),
    run(2, 'a', 'cancelled'),
    run(4, 'c', 'success', 43),
  ];
  const revisions = [
    {
      number: 42,
      runs: [
        { id: 1, timing: { observedRunnerSeconds: 18 } },
        { id: 2, timing: { observedRunnerSeconds: 12 } },
      ],
    },
  ];
  const cost = summarizePrCost(42, inventory, revisions);
  assert.equal(cost.headCount, 2);
  assert.equal(cost.workflowCount, 3);
  assert.deepEqual(cost.results, { success: 1, failure: 1, cancelled: 1, inProgress: 0, other: 0 });
  assert.equal(cost.runnerSecondsObservedLowerBound, 30);
  assert.equal(cost.cancelledRunnerSecondsObservedLowerBound, 12);
  assert.equal(cost.unobservedWorkflowCount, 1);
  assert.equal(cost.completeRunnerAccounting, false);
});

test('missing inventories and ambiguous PR association never imply zero runner cost', () => {
  const ambiguous = run(5, 'a', 'cancelled');
  ambiguous.pull_requests = [{ number: 42 }, { number: 43 }];
  const result = summarizePrCost(42, [ambiguous, run(6, 'c', 'cancelled')], []);
  assert.equal(result.workflowCount, 1);
  assert.equal(result.runnerSecondsObservedLowerBound, null);
  assert.equal(result.unobservedWorkflowCount, 1);
});

test('a partial cancelled execution counts real observed work, not queued placeholders', () => {
  const observed = [{ number: 42, runs: [{ id: 1, timing: { observedRunnerSeconds: 210 } }] }];
  const summary = summarizePrCost(42, [run(1, 'a', 'cancelled')], observed);
  assert.equal(summary.cancelledRunnerSecondsObservedLowerBound, 210);
});
