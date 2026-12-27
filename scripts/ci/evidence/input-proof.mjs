import assert from 'node:assert/strict';
import path from 'node:path';
import { VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { planDigest, validateVerificationPlan } from '../impact/plan.mjs';
import { taskInvocation } from './task-inputs.mjs';

export const TASK_INPUT_DIMENSIONS = Object.freeze(['source', 'tests', 'dependencies', 'environment', 'toolchain', 'recipe', 'producers']);

const sha256Pattern = /^[a-f0-9]{64}$/u;
const sourceShaPattern = /^[a-f0-9]{40}$/u;

export function sanitizeProducerArguments(args) {
  assert.ok(Array.isArray(args) && args.every(value => typeof value === 'string'), 'Invalid producer arguments');
  const output = [];
  let redactNext = false;
  for (const value of args) {
    if (redactNext) {
      output.push('[redacted]');
      redactNext = false;
    } else if (/^--?(?:token|password|secret|credential|private[-_]?key|authorization)$/iu.test(value)) {
      output.push(value);
      redactNext = true;
    } else if (/^(.*(?:token|password|secret|credential|private[-_]?key|authorization))=(.*)$/iu.test(value)) {
      output.push(value.replace(/=.*/u, '=[redacted]'));
    } else output.push(value);
  }
  return output;
}

function assertInvocationList(invocations, label, { required = false } = {}) {
  assert.ok(Array.isArray(invocations), `Missing ${label} invocation inventory`);
  if (required) assert.ok(invocations.length > 0, `Passed task has no ${label} invocation`);
  for (const invocation of invocations) {
    assert.ok(invocation && typeof invocation === 'object', `Invalid ${label} invocation`);
    assert.ok(typeof invocation.executable === 'string' && invocation.executable.length > 0, `Invalid ${label} executable`);
    assert.ok(
      Array.isArray(invocation.arguments) && invocation.arguments.every(value => typeof value === 'string'),
      `Invalid ${label} arguments`,
    );
    assert.ok(
      Array.isArray(invocation.environmentKeys) && invocation.environmentKeys.every(value => typeof value === 'string'),
      `Invalid ${label} environment inventory`,
    );
    assert.deepEqual(
      [...invocation.environmentKeys].sort(),
      [...new Set(invocation.environmentKeys)].sort(),
      `Duplicate ${label} environment key`,
    );
  }
}

/** Validate report-only execution provenance. It is not an input-closure proof and cannot authorize task reuse. */
export function assertTaskProducerInventory({ plan, report, inventory }) {
  validateVerificationPlan(plan);
  assert.ok(inventory && typeof inventory === 'object', 'Missing producer inventory');
  assert.equal(inventory.format, 'codexia-ci-task-producer-inventory/v1', 'Unknown producer inventory format');
  assert.ok(typeof inventory.group === 'string' && Object.hasOwn(VERIFICATION_GROUPS, inventory.group), 'Invalid producer inventory group');
  assert.ok(plan.groups.includes(inventory.group), 'Producer inventory group is not selected');
  assert.equal(report?.group, inventory.group, 'Producer inventory report group mismatch');
  assert.equal(report?.sha, plan.sha, 'Producer inventory report source mismatch');
  assert.equal(report?.planDigest, planDigest(plan), 'Producer inventory report plan mismatch');
  for (const key of ['workflowRunId', 'workflowAttempt', 'workflowJob', 'workflowRef', 'workflowSha']) {
    assert.equal(inventory[key], report[key], `Producer inventory ${key} mismatch`);
  }
  assert.equal(inventory.sourceSha, plan.sha, 'Producer inventory source mismatch');
  assert.equal(inventory.planDigest, planDigest(plan), 'Producer inventory plan mismatch');
  assert.ok(Number.isSafeInteger(inventory.workflowRunId) && inventory.workflowRunId > 0, 'Invalid producer workflow run');
  assert.ok(Number.isSafeInteger(inventory.workflowAttempt) && inventory.workflowAttempt > 0, 'Invalid producer workflow attempt');
  assert.ok(typeof inventory.workflowJob === 'string' && /^[a-z0-9_-]+$/iu.test(inventory.workflowJob), 'Invalid producer workflow job');
  assert.ok(typeof inventory.workflowRef === 'string' && inventory.workflowRef.length > 0, 'Missing producer workflow ref');
  assert.match(inventory.workflowSha, sourceShaPattern, 'Invalid producer workflow source');
  assert.ok(inventory.runner && typeof inventory.runner === 'object', 'Missing producer runner identity');
  for (const key of ['os', 'arch', 'nodeVersion'])
    assert.ok(typeof inventory.runner[key] === 'string' && inventory.runner[key].length > 0, `Missing producer runner ${key}`);
  for (const key of ['imageOS', 'imageVersion'])
    assert.ok(inventory.runner[key] === null || typeof inventory.runner[key] === 'string', `Invalid producer runner ${key}`);

  const expectedTasks = VERIFICATION_GROUPS[inventory.group].filter(task => plan.tasks.includes(task));
  assert.deepEqual(inventory.selectedTasks, expectedTasks, 'Producer selected-task inventory mismatch');
  assert.deepEqual(
    report.results?.map(item => item.task),
    expectedTasks,
    'Producer report task inventory mismatch',
  );
  assert.ok(Array.isArray(inventory.taskInvocations), 'Missing task invocation inventory');
  assert.deepEqual(
    inventory.taskInvocations.map(item => item.task),
    expectedTasks,
    'Producer task invocation inventory mismatch',
  );
  for (let index = 0; index < expectedTasks.length; index += 1) {
    const recorded = inventory.taskInvocations[index];
    const result = report.results[index];
    assert.equal(recorded.status, result.status, 'Producer task result mismatch');
    assert.deepEqual(recorded.invocations, result.invocations, 'Producer task invocation mismatch');
    assert.deepEqual(recorded.inputProof, result.inputProof, 'Producer task input proof mismatch');
    if (recorded.inputProof !== undefined) {
      const proof = recorded.inputProof;
      assert.equal(proof.task, recorded.task, 'Input closure task mismatch');
      assert.equal(result.status, 'passed', 'Input closure requires a passed task');
      assert.equal(proof.format, 'codexia-ci-task-input-proof/v2', 'Unknown task input proof format');
      assert.ok(
        proof.task === 'coverage' ? proof.mode === 'static-coverage' : proof.mode === 'task-execution',
        'Unsupported task input proof mode',
      );
      assert.equal(proof.status, 'passed', 'Task input proof did not pass');
      assert.equal(proof.sourceSha, plan.sha, 'Task input proof source mismatch');
      assert.equal(proof.planDigest, planDigest(plan), 'Task input proof plan mismatch');
      assert.equal(proof.workflowRunId, report.workflowRunId, 'Task input proof run mismatch');
      assert.equal(proof.workflowAttempt, report.workflowAttempt, 'Task input proof attempt mismatch');
      assert.equal(proof.workflowJob, report.workflowJob, 'Task input proof job mismatch');
      assert.equal(proof.reusedFrom, undefined, 'Task evidence must come from actual execution');
      assert.ok(proof.runtime && typeof proof.runtime === 'object', 'Missing task input proof runtime');
      for (const key of ['platform', 'arch', 'nodeVersion', 'execPath', 'cwd']) {
        assert.ok(typeof proof.runtime[key] === 'string' && proof.runtime[key].length > 0, `Missing task input proof runtime ${key}`);
      }
      assert.ok(
        path.isAbsolute(proof.runtime.execPath) && path.isAbsolute(proof.runtime.cwd),
        'Task input proof runtime paths must be absolute',
      );
      for (const key of ['imageOS', 'imageVersion'])
        assert.ok(proof.runtime[key] === null || typeof proof.runtime[key] === 'string', `Invalid task input proof runtime ${key}`);
      assert.ok(proof.inputClosure && typeof proof.inputClosure === 'object', 'Missing task input closure');
      assert.deepEqual(Object.keys(proof.inputClosure).sort(), [...TASK_INPUT_DIMENSIONS].sort(), 'Incomplete task input closure');
      for (const dimension of TASK_INPUT_DIMENSIONS)
        assert.match(proof.inputClosure[dimension], sha256Pattern, `Invalid ${dimension} input closure digest`);
      assert.equal(proof.runtime.nodeVersion, inventory.runner.nodeVersion, 'Task input proof Node runtime mismatch');
      assert.equal(proof.runtime.imageOS, inventory.runner.imageOS, 'Task input proof image OS mismatch');
      assert.equal(proof.runtime.imageVersion, inventory.runner.imageVersion, 'Task input proof image version mismatch');
      assert.equal(proof.runtime.platform, inventory.runner.os.toLowerCase(), 'Task input proof platform mismatch');
      assert.equal(proof.runtime.arch, inventory.runner.arch.toLowerCase(), 'Task input proof architecture mismatch');
      if (proof.mode === 'task-execution') {
        const expectedInvocations = taskInvocation(recorded.task, proof.runtime.execPath);
        assert.deepEqual(
          recorded.invocations,
          Array.isArray(expectedInvocations) ? expectedInvocations : [expectedInvocations],
          'Task input proof invocation does not match the canonical runner',
        );
      }
    }
    assertInvocationList(recorded.invocations, recorded.task, {
      required: result.status === 'passed',
    });
  }
  assertInvocationList(inventory.groupInvocations, 'group');
  return inventory;
}
