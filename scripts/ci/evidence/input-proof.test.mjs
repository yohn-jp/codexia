import assert from 'node:assert/strict';
import test from 'node:test';
import { VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { planDigest as createPlanDigest, createVerificationPlan } from '../impact/plan.mjs';
import { assertTaskProducerInventory, sanitizeProducerArguments } from './input-proof.mjs';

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
    runtime: {
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.22.3',
      execPath: '/opt/node/bin/node',
      cwd: '/home/runner/work/codexia/codexia',
      imageOS: 'ubuntu24',
      imageVersion: '20261115.1',
    },
    inputClosure: Object.fromEntries(dimensions.map(name => [name, name.charCodeAt(0).toString(16).padStart(64, '0')])),
    ...overrides,
  };
}

const rejectsWith = message => error => error.message.split('\n')[0] === message;

test('producer inventory rejects every single field that stops binding it to its report, plan, runner and task proof', () => {
  const plan = createVerificationPlan({ files: null, event: 'push', sha: sourceSha });
  const tasks = VERIFICATION_GROUPS['unit-core'].filter(task => plan.tasks.includes(task));
  const digest = createPlanDigest(plan);
  const workflowIdentity = {
    workflowRunId: 501,
    workflowAttempt: 2,
    workflowJob: 'unit',
    workflowRef: 'yohn-jp/codexia/.github/workflows/verify.yml@refs/heads/main',
    workflowSha: sourceSha,
  };
  const runtime = {
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v24.22.3',
    execPath: '/opt/node/bin/node',
    cwd: '/home/runner/work/codexia/codexia',
    imageOS: 'ubuntu24',
    imageVersion: '20261115.1',
  };
  const taskInputProof = proof('unit-contracts', {
    planDigest: digest,
    workflowRunId: 501,
    workflowAttempt: 2,
    workflowJob: 'unit',
    mode: 'task-execution',
    runtime,
  });
  const baseReport = {
    group: 'unit-core',
    sha: sourceSha,
    planDigest: digest,
    ...workflowIdentity,
    results: tasks.map((task, i) => ({
      task,
      status: 'passed',
      seconds: i + 1,
      invocations: [
        { executable: '/opt/node/bin/node', arguments: ['scripts/ci/execution/workspace.mjs', 'unit', task.slice(5)], environmentKeys: [] },
      ],
      ...(task === 'unit-contracts' ? { inputProof: taskInputProof } : {}),
    })),
  };
  const baseInventory = {
    format: 'codexia-ci-task-producer-inventory/v1',
    group: 'unit-core',
    sourceSha,
    planDigest: digest,
    ...workflowIdentity,
    runner: { os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261115.1', nodeVersion: 'v24.22.3' },
    selectedTasks: tasks,
    groupInvocations: [],
    taskInvocations: baseReport.results.map(({ task, status, invocations, inputProof: taskProof }) => ({
      task,
      status,
      invocations,
      ...(taskProof ? { inputProof: taskProof } : {}),
    })),
  };
  const proofIndex = tasks.indexOf('unit-contracts');
  assert.ok(proofIndex >= 0 && tasks.length > 1, 'the unit-core group must select the proof-carrying task and at least one other');
  const plainIndex = proofIndex === 0 ? 1 : 0;
  const other = 'd'.repeat(40);
  const both =
    change =>
    ({ report, inventory }) => {
      change(report.results[proofIndex].inputProof);
      change(inventory.taskInvocations[proofIndex].inputProof);
    };
  const bothTop =
    (key, value) =>
    ({ report, inventory }) => {
      report[key] = value;
      inventory[key] = value;
    };
  const bothTask =
    change =>
    ({ report, inventory }) => {
      change(report.results[proofIndex]);
      change(inventory.taskInvocations[proofIndex]);
    };
  const cases = [
    [
      'inventory.format',
      ({ inventory }) => {
        inventory.format = 'codexia-ci-task-producer-inventory/v0';
      },
      'Unknown producer inventory format',
    ],
    [
      'inventory.group',
      ({ inventory }) => {
        inventory.group = 'unknown-group';
      },
      'Invalid producer inventory group',
    ],
    [
      'report.group',
      ({ report }) => {
        report.group = 'unit-api';
      },
      'Producer inventory report group mismatch',
    ],
    [
      'report.sha',
      ({ report }) => {
        report.sha = other;
      },
      'Producer inventory report source mismatch',
    ],
    [
      'report.planDigest',
      ({ report }) => {
        report.planDigest = 'e'.repeat(64);
      },
      'Producer inventory report plan mismatch',
    ],
    [
      'inventory.workflowRunId',
      ({ inventory }) => {
        inventory.workflowRunId = 502;
      },
      'Producer inventory workflowRunId mismatch',
    ],
    [
      'inventory.workflowAttempt',
      ({ inventory }) => {
        inventory.workflowAttempt = 1;
      },
      'Producer inventory workflowAttempt mismatch',
    ],
    [
      'inventory.workflowJob',
      ({ inventory }) => {
        inventory.workflowJob = 'types';
      },
      'Producer inventory workflowJob mismatch',
    ],
    [
      'inventory.workflowRef',
      ({ inventory }) => {
        inventory.workflowRef = 'other';
      },
      'Producer inventory workflowRef mismatch',
    ],
    [
      'inventory.workflowSha',
      ({ inventory }) => {
        inventory.workflowSha = other;
      },
      'Producer inventory workflowSha mismatch',
    ],
    [
      'inventory.sourceSha',
      ({ inventory }) => {
        inventory.sourceSha = other;
      },
      'Producer inventory source mismatch',
    ],
    [
      'inventory.planDigest',
      ({ inventory }) => {
        inventory.planDigest = 'e'.repeat(64);
      },
      'Producer inventory plan mismatch',
    ],
    ['both.workflowRunId', bothTop('workflowRunId', 0), 'Invalid producer workflow run'],
    ['both.workflowAttempt', bothTop('workflowAttempt', 0), 'Invalid producer workflow attempt'],
    ['both.workflowJob', bothTop('workflowJob', 'not a job'), 'Invalid producer workflow job'],
    ['both.workflowRef', bothTop('workflowRef', ''), 'Missing producer workflow ref'],
    ['both.workflowSha', bothTop('workflowSha', 'not-a-sha'), 'Invalid producer workflow source'],
    [
      'inventory.runner',
      ({ inventory }) => {
        inventory.runner = null;
      },
      'Missing producer runner identity',
    ],
    [
      'inventory.runner.os',
      ({ inventory }) => {
        inventory.runner.os = '';
      },
      'Missing producer runner os',
    ],
    [
      'inventory.runner.arch',
      ({ inventory }) => {
        inventory.runner.arch = '';
      },
      'Missing producer runner arch',
    ],
    [
      'inventory.runner.nodeVersion',
      ({ inventory }) => {
        inventory.runner.nodeVersion = '';
      },
      'Missing producer runner nodeVersion',
    ],
    [
      'inventory.runner.imageOS',
      ({ inventory }) => {
        inventory.runner.imageOS = 5;
      },
      'Invalid producer runner imageOS',
    ],
    [
      'inventory.runner.imageVersion',
      ({ inventory }) => {
        inventory.runner.imageVersion = 5;
      },
      'Invalid producer runner imageVersion',
    ],
    [
      'inventory.selectedTasks',
      ({ inventory }) => {
        inventory.selectedTasks = [];
      },
      'Producer selected-task inventory mismatch',
    ],
    [
      'report.results',
      ({ report }) => {
        report.results = report.results.slice(1);
      },
      'Producer report task inventory mismatch',
    ],
    [
      'inventory.taskInvocations missing',
      ({ inventory }) => {
        inventory.taskInvocations = undefined;
      },
      'Missing task invocation inventory',
    ],
    [
      'inventory.taskInvocations order',
      ({ inventory }) => {
        inventory.taskInvocations.reverse();
      },
      'Producer task invocation inventory mismatch',
    ],
    [
      'inventory task status',
      ({ inventory }) => {
        inventory.taskInvocations[0].status = 'failed';
      },
      'Producer task result mismatch',
    ],
    [
      'inventory task invocations',
      ({ inventory }) => {
        inventory.taskInvocations[0].invocations = [];
      },
      'Producer task invocation mismatch',
    ],
    [
      'inventory task input proof',
      ({ inventory }) => {
        inventory.taskInvocations[proofIndex].inputProof = { ...inventory.taskInvocations[proofIndex].inputProof, status: 'failed' };
      },
      'Producer task input proof mismatch',
    ],
    [
      'proof.task',
      both(item => {
        item.task = 'unit-core';
      }),
      'Input closure task mismatch',
    ],
    [
      'task not passed',
      bothTask(item => {
        item.status = 'failed';
      }),
      'Input closure requires a passed task',
    ],
    [
      'proof.format',
      both(item => {
        item.format = 'codexia-ci-task-input-proof/v1';
      }),
      'Unknown task input proof format',
    ],
    [
      'proof.mode',
      both(item => {
        item.mode = 'static-coverage';
      }),
      'Unsupported task input proof mode',
    ],
    [
      'proof.status',
      both(item => {
        item.status = 'failed';
      }),
      'Task input proof did not pass',
    ],
    [
      'proof.sourceSha',
      both(item => {
        item.sourceSha = other;
      }),
      'Task input proof source mismatch',
    ],
    [
      'proof.planDigest',
      both(item => {
        item.planDigest = 'e'.repeat(64);
      }),
      'Task input proof plan mismatch',
    ],
    [
      'proof.workflowRunId',
      both(item => {
        item.workflowRunId = 502;
      }),
      'Task input proof run mismatch',
    ],
    [
      'proof.workflowAttempt',
      both(item => {
        item.workflowAttempt = 1;
      }),
      'Task input proof attempt mismatch',
    ],
    [
      'proof.workflowJob',
      both(item => {
        item.workflowJob = 'types';
      }),
      'Task input proof job mismatch',
    ],
    [
      'proof.runtime',
      both(item => {
        item.runtime = null;
      }),
      'Missing task input proof runtime',
    ],
    [
      'proof.runtime.platform',
      both(item => {
        item.runtime = { ...item.runtime, platform: '' };
      }),
      'Missing task input proof runtime platform',
    ],
    [
      'proof.runtime.execPath relative',
      both(item => {
        item.runtime = { ...item.runtime, execPath: 'bin/node' };
      }),
      'Task input proof runtime paths must be absolute',
    ],
    [
      'proof.runtime.cwd relative',
      both(item => {
        item.runtime = { ...item.runtime, cwd: 'work' };
      }),
      'Task input proof runtime paths must be absolute',
    ],
    [
      'proof.runtime.imageOS',
      both(item => {
        item.runtime = { ...item.runtime, imageOS: 5 };
      }),
      'Invalid task input proof runtime imageOS',
    ],
    [
      'proof.inputClosure missing',
      both(item => {
        item.inputClosure = null;
      }),
      'Missing task input closure',
    ],
    [
      'proof.inputClosure incomplete',
      both(item => {
        delete item.inputClosure.producers;
      }),
      'Incomplete task input closure',
    ],
    [
      'proof.inputClosure digest',
      both(item => {
        item.inputClosure.source = 'not-a-digest';
      }),
      'Invalid source input closure digest',
    ],
    [
      'proof.runtime.nodeVersion',
      both(item => {
        item.runtime = { ...item.runtime, nodeVersion: 'v1.0.0' };
      }),
      'Task input proof Node runtime mismatch',
    ],
    [
      'proof.runtime.imageOS mismatch',
      both(item => {
        item.runtime = { ...item.runtime, imageOS: 'ubuntu22' };
      }),
      'Task input proof image OS mismatch',
    ],
    [
      'proof.runtime.imageVersion mismatch',
      both(item => {
        item.runtime = { ...item.runtime, imageVersion: '1' };
      }),
      'Task input proof image version mismatch',
    ],
    [
      'proof.runtime.platform mismatch',
      both(item => {
        item.runtime = { ...item.runtime, platform: 'darwin' };
      }),
      'Task input proof platform mismatch',
    ],
    [
      'proof.runtime.arch mismatch',
      both(item => {
        item.runtime = { ...item.runtime, arch: 'arm64' };
      }),
      'Task input proof architecture mismatch',
    ],
    [
      'non-canonical runner invocation',
      bothTask(item => {
        item.invocations = [];
      }),
      'Task input proof invocation does not match the canonical runner',
    ],
    [
      'group invocations missing',
      ({ inventory }) => {
        inventory.groupInvocations = undefined;
      },
      'Missing group invocation inventory',
    ],
    [
      'group invocation shape',
      ({ inventory }) => {
        inventory.groupInvocations = [null];
      },
      'Invalid group invocation',
    ],
    [
      'group invocation executable',
      ({ inventory }) => {
        inventory.groupInvocations = [{ executable: '', arguments: [], environmentKeys: [] }];
      },
      'Invalid group executable',
    ],
    [
      'group invocation arguments',
      ({ inventory }) => {
        inventory.groupInvocations = [{ executable: '/opt/node/bin/node', arguments: [1], environmentKeys: [] }];
      },
      'Invalid group arguments',
    ],
    [
      'group invocation environment keys',
      ({ inventory }) => {
        inventory.groupInvocations = [{ executable: '/opt/node/bin/node', arguments: [], environmentKeys: [1] }];
      },
      'Invalid group environment inventory',
    ],
    [
      'group invocation duplicate environment key',
      ({ inventory }) => {
        inventory.groupInvocations = [{ executable: '/opt/node/bin/node', arguments: [], environmentKeys: ['PATH', 'PATH'] }];
      },
      'Duplicate group environment key',
    ],
    [
      'task invocations missing',
      ({ report, inventory }) => {
        report.results[plainIndex].invocations = undefined;
        inventory.taskInvocations[plainIndex].invocations = undefined;
      },
      `Missing ${tasks[plainIndex]} invocation inventory`,
    ],
  ];
  assert.doesNotThrow(() => assertTaskProducerInventory({ plan, report: baseReport, inventory: baseInventory }));
  const docsPlan = createVerificationPlan({ files: ['docs/README.md'], event: 'pull_request', sha: sourceSha, base: other });
  assert.ok(!docsPlan.groups.includes('unit-core'), 'a documentation-only plan must not select the unit-core group');
  assert.throws(
    () => assertTaskProducerInventory({ plan: docsPlan, report: baseReport, inventory: baseInventory }),
    rejectsWith('Producer inventory group is not selected'),
  );
  assert.throws(
    () => assertTaskProducerInventory({ plan, report: baseReport, inventory: null }),
    rejectsWith('Missing producer inventory'),
  );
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
    workflowRunId: 701,
    workflowAttempt: 1,
    workflowJob: 'types',
    workflowRef: 'yohn-jp/codexia/.github/workflows/verify.yml@refs/heads/main',
    workflowSha: sourceSha,
  };
  const runtime = {
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v24.22.3',
    execPath: '/opt/node/bin/node',
    cwd: '/home/runner/work/codexia/codexia',
    imageOS: 'ubuntu24',
    imageVersion: '20261115.1',
  };
  const inputProof = {
    format: 'codexia-ci-task-input-proof/v2',
    task: 'coverage',
    mode: 'static-coverage',
    status: 'passed',
    runtime,
    sourceSha,
    planDigest: digest,
    workflowRunId: 701,
    workflowAttempt: 1,
    workflowJob: 'types',
    inputClosure: Object.fromEntries(dimensions.map(name => [name, name.charCodeAt(0).toString(16).padStart(64, '0')])),
  };
  const report = {
    group: 'types-tests',
    sha: sourceSha,
    planDigest: digest,
    ...workflowIdentity,
    results: tasks.map(task => ({
      task,
      status: 'passed',
      seconds: 1,
      invocations: [
        {
          executable: 'node',
          arguments: ['scripts/ci/execution/workspace.mjs', task === 'coverage' ? 'coverage' : 'test-types'],
          environmentKeys: [],
        },
      ],
      ...(task === 'coverage' ? { inputProof } : {}),
    })),
  };
  const inventory = {
    format: 'codexia-ci-task-producer-inventory/v1',
    group: 'types-tests',
    sourceSha,
    planDigest: digest,
    ...workflowIdentity,
    runner: { os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261115.1', nodeVersion: 'v24.22.3' },
    selectedTasks: tasks,
    groupInvocations: [],
    taskInvocations: report.results.map(({ task, status, invocations, inputProof }) => ({
      task,
      status,
      invocations,
      ...(inputProof ? { inputProof } : {}),
    })),
  };
  assert.doesNotThrow(() => assertTaskProducerInventory({ plan, report, inventory }));
  const unsupported = structuredClone(report);
  unsupported.results.find(item => item.task === 'coverage').inputProof.mode = 'supplemental-tests';
  const unsupportedInventory = structuredClone(inventory);
  unsupportedInventory.taskInvocations.find(item => item.task === 'coverage').inputProof.mode = 'supplemental-tests';
  assert.throws(
    () => assertTaskProducerInventory({ plan, report: unsupported, inventory: unsupportedInventory }),
    /Unsupported task input proof mode/,
  );
});

test('producer command inventory redacts secret-like argument values', () => {
  const safe = sanitizeProducerArguments(['--token', 'secret-token-value', '--password=secret', 'scripts/test.mjs']);
  assert.deepEqual(safe, ['--token', '[redacted]', '--password=[redacted]', 'scripts/test.mjs']);
  assert.doesNotMatch(safe.join(' '), /secret-token-value|password=secret/u);
});
