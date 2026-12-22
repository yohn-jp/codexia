import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type JobRequest, MAX_JOB_INPUT_BYTES, MAX_JOB_OUTPUT_BYTES, type ModuleId, type SnapshotId } from '@codexia/contracts';
import { type WorkerJobLifecycleSnapshot, WorkerSupervisor } from './index.js';

const workerEntry = fileURLToPath(new URL('./fixtures/worker.mjs', import.meta.url));
const workerServiceEntry = fileURLToPath(new URL('./fixtures/worker-service.mjs', import.meta.url));
const unreadyWorkerServiceEntry = fileURLToPath(new URL('./fixtures/worker-service-unready.mjs', import.meta.url));
const missingNodeExecutable = fileURLToPath(new URL('./fixtures/node-executable-missing', import.meta.url));
const snapshot: SnapshotId = {
  projectId: 'repo-1',
  projectVersion: 12,
};

function request(task = 'echo', input: unknown = { value: 'hello' }, options: Partial<JobRequest> = {}): JobRequest {
  return {
    id: `job-${Math.random().toString(16).slice(2)}`,
    module: 'story' as ModuleId,
    task,
    snapshot,
    model: 'test-model',
    modelVersion: '1.0.0',
    moduleVersion: '0.1.0',
    deadline: Date.now() + 5_000,
    input,
    ...options,
  };
}

async function waitForPid(supervisor: WorkerSupervisor): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const pid = supervisor.activeWorkerPids[0];
    if (pid) return pid;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('worker process did not start');
}

async function waitForJob(supervisor: WorkerSupervisor): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (supervisor.activeJobCount > 0) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('worker service job did not start');
}

async function waitForLifecycle(
  events: readonly WorkerJobLifecycleSnapshot[],
  jobId: string,
  state: WorkerJobLifecycleSnapshot['state'],
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (events.some(event => event.jobId === jobId && event.state === state)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`job ${jobId} did not reach lifecycle state ${state}`);
}

async function within<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${milliseconds} ms`)), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function assertGone(pid: number): void {
  assert.throws(
    () => process.kill(pid, 0),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
  );
}

test('child job uses isolated IPC, strips injected credentials, and exits after a matching result', async () => {
  const supervisor = new WorkerSupervisor();
  const prior = {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    UNDECLARED_SECRET: process.env.UNDECLARED_SECRET,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
  };
  process.env.GITHUB_TOKEN = 'worker-secret-test';
  process.env.OPENAI_API_KEY = 'provider-secret-test';
  process.env.UNDECLARED_SECRET = 'unknown-secret-test';
  process.env.NODE_OPTIONS = '--require=/no/such/preload.js';
  try {
    const outcome = await supervisor.run<{ echo: unknown; pid: number; cwd: string; credentials: Record<string, string | null> }>(
      request(),
      workerEntry,
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.deepEqual(outcome.result.output.echo, { value: 'hello' });
      assert.deepEqual(outcome.result.snapshot, snapshot);
      assert.equal(outcome.result.modelVersion, '1.0.0');
      assert.equal(outcome.result.moduleVersion, '0.1.0');
      assert.equal(outcome.result.output.credentials.github, null);
      assert.equal(outcome.result.output.credentials.openai, null);
      assert.equal(outcome.result.output.credentials.injected, null);
      assert.equal(outcome.result.output.credentials.home, null);
      assert.equal(outcome.result.output.credentials.nodeOptions, null);
      assertGone(outcome.result.output.pid);
    }
    assert.equal(supervisor.activeJobCount, 0);
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await supervisor.shutdown();
  }
});

test('child job receives the documented module settings', async () => {
  const supervisor = new WorkerSupervisor();
  const settings = {
    CODEXIA_TOKENIZER_BACKEND: 'approx',
    CODEXIA_TOKENIZER_MODEL: 'local/tokenizer',
    CODEXIA_TOKENIZER_MODELS_DIR: '/models',
    CODEXIA_VOICE_MIN_DIALOGUES: '3',
  };
  const prior = Object.keys(settings).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, settings);
  try {
    const outcome = await supervisor.run<{ settings: Record<string, string> }>(request(), workerEntry);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result.output.settings, settings);
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await supervisor.shutdown();
  }
});

test('one-shot lifecycle subscription awaits ordered metadata and omits request and result payloads', async () => {
  const supervisor = new WorkerSupervisor();
  const events: WorkerJobLifecycleSnapshot[] = [];
  let releaseQueued!: () => void;
  let markQueuedSeen!: () => void;
  const queuedGate = new Promise<void>(resolve => {
    releaseQueued = resolve;
  });
  const queuedSeen = new Promise<void>(resolve => {
    markQueuedSeen = resolve;
  });
  const job = request('echo', { privateText: 'never store this input' }, { id: 'lifecycle-one-shot' });
  const unsubscribe = supervisor.subscribeJobLifecycle(async event => {
    events.push(event);
    if (event.jobId === job.id && event.state === 'queued') {
      markQueuedSeen();
      await queuedGate;
    }
  });
  try {
    const running = supervisor.run(job, workerEntry);
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        queuedSeen,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('queued lifecycle event was not delivered')), 1000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    assert.equal(supervisor.activeWorkerPids.length, 0, 'the child must not receive work before queued metadata is persisted');
    releaseQueued();
    const outcome = await running;
    assert.equal(outcome.ok, true);
    const jobEvents = events.filter(event => event.jobId === job.id);
    assert.deepEqual(
      jobEvents.map(event => event.state),
      ['queued', 'running', 'succeeded'],
    );
    assert.equal(jobEvents[0]?.module, 'story');
    assert.equal(jobEvents[0]?.task, 'echo');
    assert.deepEqual(jobEvents[0]?.snapshot, snapshot);
    assert.ok(jobEvents[0]?.createdAt && jobEvents[0]?.updatedAt);
    assert.equal(jobEvents[0]?.startedAt, null);
    assert.ok(jobEvents[1]?.startedAt);
    assert.ok(jobEvents[2]?.finishedAt);
    for (const event of jobEvents) {
      assert.ok(
        Object.keys(event).every(key =>
          ['jobId', 'module', 'task', 'snapshot', 'state', 'createdAt', 'updatedAt', 'startedAt', 'finishedAt', 'errorCode'].includes(key),
        ),
      );
      assert.equal('input' in event, false);
      assert.equal('output' in event, false);
      assert.equal('error' in event, false);
    }
    const failedRequest = request('echo', {}, { id: 'lifecycle-one-shot-failed' });
    const failed = await supervisor.run(failedRequest, fileURLToPath(new URL('./fixtures/worker-missing.mjs', import.meta.url)));
    assert.equal(failed.ok, false);
    const failedEvents = events.filter(event => event.jobId === failedRequest.id);
    assert.deepEqual(
      failedEvents.map(event => event.state),
      ['queued', 'failed'],
    );
    assert.equal(failedEvents.at(-1)?.errorCode, 'worker_entry_missing');
    assert.equal('error' in (failedEvents.at(-1) ?? {}), false);
  } finally {
    releaseQueued();
    unsubscribe();
    await supervisor.shutdown();
  }
});

test('persistent worker requests publish successful and AbortSignal-cancelled lifecycle metadata', async () => {
  const supervisor = new WorkerSupervisor({ cancellationGraceMs: 50 });
  const events: WorkerJobLifecycleSnapshot[] = [];
  const unsubscribe = supervisor.subscribeJobLifecycle(event => {
    events.push(event);
  });
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  try {
    const successRequest = request('echo', { privateText: 'service input' }, { id: 'lifecycle-service-success' });
    const success = await service.request(successRequest, new AbortController().signal);
    assert.equal(success.ok, true);
    assert.deepEqual(
      events.filter(event => event.jobId === successRequest.id).map(event => event.state),
      ['queued', 'running', 'succeeded'],
    );

    const cancelRequest = request(
      'hold',
      { privateText: 'service input' },
      { id: 'lifecycle-service-cancel', deadline: Date.now() + 4000 },
    );
    const controller = new AbortController();
    const cancelled = service.request(cancelRequest, controller.signal);
    await waitForLifecycle(events, cancelRequest.id, 'running');
    controller.abort();
    const cancelOutcome = await cancelled;
    assert.equal(cancelOutcome.ok, false);
    if (!cancelOutcome.ok) assert.equal(cancelOutcome.error.code, 'job_cancelled');
    const cancelEvents = events.filter(event => event.jobId === cancelRequest.id);
    assert.deepEqual(
      cancelEvents.map(event => event.state),
      ['queued', 'running', 'cancelled'],
    );
    assert.equal(cancelEvents.at(-1)?.errorCode, 'job_cancelled');
    assert.equal('input' in (cancelEvents.at(-1) ?? {}), false);
    assert.equal('output' in (cancelEvents.at(-1) ?? {}), false);
    assert.equal('error' in (cancelEvents.at(-1) ?? {}), false);
  } finally {
    unsubscribe();
    await service.dispose();
    await supervisor.shutdown();
  }
});

test('a non-cooperative queued listener cannot hold a short job deadline or shutdown', async () => {
  const supervisor = new WorkerSupervisor({ jobLifecycleListenerTimeoutMs: 250 });
  const never = new Promise<void>(() => {});
  const states: WorkerJobLifecycleSnapshot['state'][] = [];
  let markQueued!: () => void;
  const queued = new Promise<void>(resolve => {
    markQueued = resolve;
  });
  const job = request('hold', {}, { id: 'lifecycle-never-queued', deadline: Date.now() + 200 });
  const unsubscribe = supervisor.subscribeJobLifecycle(async event => {
    if (event.jobId !== job.id) return;
    states.push(event.state);
    if (event.state === 'queued') markQueued();
    await never;
  });
  try {
    const running = supervisor.run(job, workerEntry);
    await within(queued, 500, 'queued lifecycle callback');
    const outcome = await within(running, 1_000, 'one-shot job promise');
    await within(supervisor.shutdown(), 500, 'supervisor shutdown');
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.error.code, 'job_deadline_exceeded');
    assert.deepEqual(states, ['queued', 'failed']);
    assert.equal(supervisor.activeJobCount, 0);
  } finally {
    unsubscribe();
    await within(supervisor.shutdown(), 500, 'supervisor cleanup');
  }
});

test('a non-cooperative running listener cannot hold a real one-shot child result', { timeout: 10_000 }, async () => {
  const supervisor = new WorkerSupervisor({ jobLifecycleListenerTimeoutMs: 25 });
  const never = new Promise<void>(() => {});
  const job = request('echo', { privateText: 'omitted' }, { id: 'lifecycle-never-running' });
  let markRunning!: () => void;
  const runningState = new Promise<void>(resolve => {
    markRunning = resolve;
  });
  const unsubscribe = supervisor.subscribeJobLifecycle(async event => {
    if (event.jobId === job.id && event.state === 'running') {
      markRunning();
      await never;
    }
  });
  try {
    const running = supervisor.run<{ echo: { privateText: string } }>(job, workerEntry);
    // The job has its own deadline. The running callback remains unresolved
    // throughout, regardless of how quickly the OS starts the child.
    const [outcome] = await Promise.all([running, runningState]);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result.output.echo, { privateText: 'omitted' });
    assert.equal(supervisor.activeJobCount, 0);
  } finally {
    unsubscribe();
    await within(supervisor.shutdown(), 500, 'supervisor cleanup');
  }
});

test('a non-cooperative service listener cannot hold AbortSignal cancellation or service shutdown', async () => {
  const supervisor = new WorkerSupervisor({ jobLifecycleListenerTimeoutMs: 25, cancellationGraceMs: 50 });
  const never = new Promise<void>(() => {});
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  const controller = new AbortController();
  const job = request('hold', {}, { id: 'lifecycle-service-never-running', deadline: Date.now() + 5_000 });
  let markRunning!: () => void;
  const runningState = new Promise<void>(resolve => {
    markRunning = resolve;
  });
  const unsubscribe = supervisor.subscribeJobLifecycle(async event => {
    if (event.jobId === job.id && event.state === 'running') {
      markRunning();
      await never;
    }
  });
  try {
    const requestPromise = service.request(job, controller.signal);
    await within(runningState, 1_000, 'service running lifecycle callback');
    controller.abort();
    const outcome = await within(requestPromise, 500, 'persistent worker cancellation');
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.error.code, 'job_cancelled');
    assert.equal(supervisor.activeJobCount, 0);
    await within(supervisor.shutdown(), 1_000, 'service shutdown');
  } finally {
    unsubscribe();
    await within(supervisor.shutdown(), 1_000, 'supervisor cleanup');
  }
});

test('cancel and deadline terminate the actual child process', async () => {
  const supervisor = new WorkerSupervisor({ maxJobDurationMs: 5000, cancellationGraceMs: 50 });
  const cancellationRequest = request('hold', {}, { deadline: Date.now() + 4000 });
  const running = supervisor.run(cancellationRequest, workerEntry);
  const pid = await waitForPid(supervisor);
  assert.equal(await supervisor.cancel(cancellationRequest.id), true);
  const result = await running;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'job_cancelled');
  assertGone(pid);
  assert.equal(await supervisor.cancel('missing'), false);

  const deadlineRequest = request('hold', {}, { deadline: Date.now() + 300 });
  const deadlinePromise = supervisor.run(deadlineRequest, workerEntry);
  const deadlinePid = await waitForPid(supervisor);
  const deadline = await deadlinePromise;
  assert.equal(deadline.ok, false);
  if (!deadline.ok) assert.equal(deadline.error.code, 'job_deadline_exceeded');
  assertGone(deadlinePid);

  await supervisor.shutdown();
});

test('one-shot admission bounds child processes and queued requests, then drains on cancellation and disable', async () => {
  const supervisor = new WorkerSupervisor({ maxConcurrentJobs: 1, maxQueuedJobs: 1, cancellationGraceMs: 50 });
  const activeRequest = request('hold', {}, { deadline: Date.now() + 4000 });
  const active = supervisor.run(activeRequest, workerEntry);
  const pid = await waitForPid(supervisor);

  const queuedRequest = request('hold', {}, { deadline: Date.now() + 4000 });
  const queuedController = new AbortController();
  const queued = supervisor.run(queuedRequest, workerEntry, queuedController.signal);
  const overloaded = await supervisor.run(request(), workerEntry);
  assert.equal(overloaded.ok, false);
  if (!overloaded.ok) {
    assert.equal(overloaded.error.code, 'worker_overloaded');
    assert.equal(overloaded.error.retryable, true);
  }
  assert.equal(supervisor.activeWorkerPids.length, 1);
  queuedController.abort();
  const queuedResult = await queued;
  assert.equal(queuedResult.ok, false);
  if (!queuedResult.ok) assert.equal(queuedResult.error.code, 'job_cancelled');
  assert.equal(supervisor.activeWorkerPids.length, 1);

  await supervisor.cancelModule('story');
  const activeResult = await active;
  assert.equal(activeResult.ok, false);
  if (!activeResult.ok) assert.equal(activeResult.error.code, 'job_cancelled');
  assert.throws(
    () => process.kill(pid, 0),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
  );
  assert.equal(supervisor.activeJobCount, 0);
  await supervisor.shutdown();
});

test('persistent service and per-service job admission are bounded and require consumer cancellation', async () => {
  assert.throws(() => new WorkerSupervisor({ maxConcurrentJobs: Number.POSITIVE_INFINITY }), RangeError);
  const supervisor = new WorkerSupervisor({
    maxWorkerServices: 1,
    maxConcurrentServiceJobs: 1,
    maxQueuedServiceJobs: 1,
    cancellationGraceMs: 100,
  });
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  await assert.rejects(
    supervisor.createService('nlp', '0.1.0', workerServiceEntry),
    (error: unknown) => (error as { code?: string }).code === 'worker_overloaded',
  );
  // @ts-expect-error Missing cancellation is deliberately rejected at runtime.
  const noSignal = await service.request(request());
  assert.equal(noSignal.ok, false);
  if (!noSignal.ok) assert.equal(noSignal.error.code, 'job_cancellation_required');

  const activeRequest = request('hold', {}, { deadline: Date.now() + 4000 });
  const activeController = new AbortController();
  const running = service.request<{ pid: number }>(activeRequest, activeController.signal);
  const pid = await waitForPid(supervisor);
  await waitForJob(supervisor);

  const queuedRequest = request('hold', {}, { deadline: Date.now() + 4000 });
  const queuedController = new AbortController();
  const queued = service.request(queuedRequest, queuedController.signal);
  const overloaded = await service.request(request(), new AbortController().signal);
  assert.equal(overloaded.ok, false);
  if (!overloaded.ok) assert.equal(overloaded.error.code, 'worker_overloaded');
  assert.equal(supervisor.activeWorkerPids.length, 1);

  queuedController.abort();
  const queuedResult = await queued;
  assert.equal(queuedResult.ok, false);
  if (!queuedResult.ok) assert.equal(queuedResult.error.code, 'job_cancelled');
  activeController.abort();
  const outcome = await running;
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.error.code, 'job_cancelled');
  assert.doesNotThrow(() => process.kill(pid, 0));

  const disableActiveRequest = request('hold', {}, { deadline: Date.now() + 4000 });
  const disableActive = service.request(disableActiveRequest, new AbortController().signal);
  await waitForJob(supervisor);
  const disableQueuedRequest = request();
  const disableQueued = service.request(disableQueuedRequest, new AbortController().signal);
  await service.dispose();
  for (const result of await Promise.all([disableActive, disableQueued])) {
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'job_cancelled');
  }
  assert.throws(
    () => process.kill(pid, 0),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
  );
  await supervisor.shutdown();
});

test('spawn errors close one-shot and persistent worker records and release their admission slots', async () => {
  const supervisor = new WorkerSupervisor({
    workerExecPath: missingNodeExecutable,
    maxConcurrentJobs: 1,
    maxQueuedJobs: 0,
    maxWorkerServices: 1,
  });
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await supervisor.run(request(), workerEntry);
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.equal(outcome.error.code, 'worker_start_failed');
      assert.equal(supervisor.activeJobCount, 0);
      assert.deepEqual(supervisor.activeWorkerPids, []);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        supervisor.createService('nlp', '0.1.0', workerServiceEntry),
        (error: unknown) => (error as { code?: string }).code === 'worker_start_failed',
      );
      assert.deepEqual(supervisor.activeWorkerPids, []);
    }
  } finally {
    await supervisor.shutdown();
  }
});

test('a timed-out unready service keeps its process slot until its resistant child exits', async () => {
  const supervisor = new WorkerSupervisor({ maxWorkerServices: 1, maxJobDurationMs: 1000, cancellationGraceMs: 250 });
  let pid: number | undefined;
  let startupFailure: Promise<unknown> | undefined;
  try {
    const startedAt = Date.now();
    startupFailure = supervisor.createService('nlp', '0.1.0', unreadyWorkerServiceEntry).then(
      () => undefined,
      (error: unknown) => error,
    );
    pid = await waitForPid(supervisor);
    const markerPrefix = `codexia-unready-worker-${pid}-`;
    let initialized: string | undefined;
    const readinessDeadline = startedAt + 800;
    let ready = false;
    try {
      while (Date.now() < readinessDeadline) {
        const candidates = (await readdir(tmpdir())).filter(name => name.startsWith(markerPrefix));
        for (const candidate of candidates) {
          const candidatePath = join(tmpdir(), candidate);
          try {
            const marker = /^initialized:(\d+):(\d+)$/u.exec(await readFile(candidatePath, 'utf8'));
            if (Number(marker?.[1]) === pid && Number(marker?.[2]) >= startedAt) {
              initialized = candidatePath;
              ready = true;
              break;
            }
          } catch {
            /* The worker may not have installed its SIGTERM handler yet. */
          }
        }
        if (ready) break;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.ok(ready, 'the child must report that its SIGTERM handler is installed before the startup timeout');
    } finally {
      if (initialized) await rm(initialized, { force: true });
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(0, 1025 - (Date.now() - startedAt))));
    const unreadyPid = pid;
    assert.ok(unreadyPid);
    assert.doesNotThrow(() => process.kill(unreadyPid, 0), 'the startup timeout should still be draining the SIGTERM-resistant process');

    const replacement = await supervisor.createService('story', '0.1.0', workerServiceEntry).then(
      service => ({ service }),
      (error: unknown) => ({ error }),
    );
    if ('service' in replacement) await replacement.service.dispose();
    assert.ok('error' in replacement, 'a replacement service must be rejected while the old process remains alive');
    if ('error' in replacement) assert.equal((replacement.error as { code?: string }).code, 'worker_overloaded');

    const error = await startupFailure;
    assert.equal((error as { code?: string } | undefined)?.code, 'worker_service_start_timeout');
    assertGone(pid);
  } finally {
    if (startupFailure) await startupFailure;
    await supervisor.shutdown();
    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* The supervised child has already exited. */
      }
    }
  }
});

test('worker IPC enforces the shared UTF-8 input and output byte limits and identity', async () => {
  const supervisor = new WorkerSupervisor();
  const oversizedInput = request('echo', { text: 'x'.repeat(MAX_JOB_INPUT_BYTES) });
  const inputResult = await supervisor.run(oversizedInput, workerEntry);
  assert.equal(inputResult.ok, false);
  if (!inputResult.ok) assert.equal(inputResult.error.code, 'job_input_too_large');
  assert.equal(supervisor.activeJobCount, 0);

  const outputResult = await supervisor.run(request('large', { size: MAX_JOB_OUTPUT_BYTES }), workerEntry);
  assert.equal(outputResult.ok, false);
  if (!outputResult.ok) assert.equal(outputResult.error.code, 'job_output_too_large');

  const mismatch = await supervisor.run(request('echo', {}, { modelVersion: 'wrong' }), workerEntry);
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.error.code, 'worker_identity_mismatch');
  await supervisor.shutdown();
});

test('an unresponsive cancel replaces only the service generation: other consumers fail explicitly and later requests run on a new process', {
  timeout: 15_000,
}, async () => {
  const supervisor = new WorkerSupervisor({
    maxJobDurationMs: 5_000,
    cancellationGraceMs: 100,
    maxWorkerServices: 1,
    maxConcurrentServiceJobs: 2,
  });
  const events: WorkerJobLifecycleSnapshot[] = [];
  supervisor.subscribeJobLifecycle(event => {
    events.push(event);
  });
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  const cancelled = new AbortController();
  const bystander = new AbortController();
  const follower = new AbortController();
  try {
    const oldPid = await waitForPid(supervisor);
    const stubborn = service.request(request('stubborn', {}, { id: 'stubborn-job' }), cancelled.signal);
    const other = service.request(request('hold', {}, { id: 'bystander-job' }), bystander.signal);
    await waitForLifecycle(events, 'stubborn-job', 'running');
    await waitForLifecycle(events, 'bystander-job', 'running');
    cancelled.abort();
    const cancelOutcome = await within(stubborn, 2_000, 'stubborn cancellation');
    assert.equal(cancelOutcome.ok, false);
    if (!cancelOutcome.ok) assert.equal(cancelOutcome.error.code, 'job_cancelled');
    const otherOutcome = await within(other, 2_000, 'bystander failure');
    assert.equal(otherOutcome.ok, false);
    if (!otherOutcome.ok) assert.equal(otherOutcome.error.code, 'worker_cancel_unresponsive');
    // The follow-up request is accepted while the old process may still be draining and is served by a new, single process.
    const next = await within(
      service.request(request('echo', { value: 'after' }, { id: 'follower-job' }), follower.signal),
      3_000,
      'follow-up request',
    );
    assert.equal(next.ok, true);
    if (next.ok) assert.notEqual((next.result.output as { pid: number }).pid, oldPid);
    assertGone(oldPid);
    assert.equal(supervisor.activeWorkerPids.length, 1);
    assert.equal(supervisor.activeJobCount, 0);
    await service.dispose();
    assert.deepEqual(supervisor.activeWorkerPids, []);
    const afterDispose = await service.request(request('echo', {}, { id: 'after-dispose' }), new AbortController().signal);
    assert.equal(afterDispose.ok, false);
    if (!afterDispose.ok) assert.equal(afterDispose.error.code, 'worker_service_disposed');
    assert.deepEqual(supervisor.activeWorkerPids, []);
  } finally {
    await supervisor.shutdown();
  }
});

test('timers and exit of a replaced generation cannot act on the new generation, and concurrent follow-ups share one new process', {
  timeout: 15_000,
}, async () => {
  const grace = 100;
  const supervisor = new WorkerSupervisor({
    maxJobDurationMs: 5_000,
    cancellationGraceMs: grace,
    maxWorkerServices: 1,
    maxConcurrentServiceJobs: 4,
  });
  const events: WorkerJobLifecycleSnapshot[] = [];
  supervisor.subscribeJobLifecycle(event => {
    events.push(event);
  });
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  const stubbornAbort = new AbortController();
  const holdAbort = new AbortController();
  const echoAborts = [new AbortController(), new AbortController()];
  try {
    const oldPid = await waitForPid(supervisor);
    const stubborn = service.request(request('stubborn', {}, { id: 'old-stubborn' }), stubbornAbort.signal);
    await waitForLifecycle(events, 'old-stubborn', 'running');
    stubbornAbort.abort();
    assert.equal((await within(stubborn, 2_000, 'stubborn cancellation')).ok, false);
    // Two concurrent follow-ups arrive once the old generation is gone.
    const followers = await Promise.all(
      echoAborts.map((controller, index) =>
        within(service.request(request('echo', { index }, { id: `follow-${index}` }), controller.signal), 3_000, `follow-up ${index}`),
      ),
    );
    const pids = followers.map(outcome => (outcome.ok ? (outcome.result.output as { pid: number }).pid : undefined));
    assert.ok(pids[0] !== undefined && pids[0] === pids[1] && pids[0] !== oldPid, 'concurrent follow-ups must share one new process');
    assertGone(oldPid);

    // A long job on the new generation must outlive every timer the old generation armed (cancel grace and SIGKILL).
    const longJob = service.request(request('hold', {}, { id: 'new-hold' }), holdAbort.signal);
    await waitForLifecycle(events, 'new-hold', 'running');
    await new Promise(resolve => setTimeout(resolve, grace * 4));
    assert.deepEqual(supervisor.activeWorkerPids, [pids[0]]);
    assert.equal(supervisor.activeJobCount, 1);
    holdAbort.abort();
    const held = await within(longJob, 2_000, 'new generation cancellation');
    assert.equal(held.ok, false);
    if (!held.ok) assert.equal(held.error.code, 'job_cancelled');
  } finally {
    await supervisor.shutdown();
  }
});

test('late message, error and exit events replayed on a replaced generation child cannot settle, kill or fail the new generation', {
  timeout: 15_000,
}, async () => {
  const supervisor = new WorkerSupervisor({
    maxJobDurationMs: 5_000,
    cancellationGraceMs: 100,
    maxWorkerServices: 1,
    maxConcurrentServiceJobs: 4,
  });
  const events: WorkerJobLifecycleSnapshot[] = [];
  supervisor.subscribeJobLifecycle(event => {
    events.push(event);
  });
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  const stubbornAbort = new AbortController();
  const holdAbort = new AbortController();
  try {
    const oldPid = await waitForPid(supervisor);
    // The event emitter is only an injection point; outcomes are observed at the service boundary.
    const oldChild = (service as unknown as { generation?: { child?: EventEmitter } }).generation?.child;
    assert.ok(oldChild, 'the first generation child must exist');
    const stubborn = service.request(request('stubborn', {}, { id: 'old-stubborn' }), stubbornAbort.signal);
    await waitForLifecycle(events, 'old-stubborn', 'running');
    stubbornAbort.abort();
    assert.equal((await within(stubborn, 2_000, 'stubborn cancellation')).ok, false);
    assertGone(oldPid);

    const holdRequest = request('hold', {}, { id: 'new-hold' });
    const held = service.request(holdRequest, holdAbort.signal);
    await waitForLifecycle(events, 'new-hold', 'running');
    const newPid = supervisor.activeWorkerPids[0];
    assert.ok(newPid !== undefined && newPid !== oldPid);

    // (a) Responses from the old child for the live request ID, an unknown ID and a malformed envelope are discarded.
    const forged = {
      id: holdRequest.id,
      snapshot: holdRequest.snapshot,
      model: holdRequest.model,
      modelVersion: holdRequest.modelVersion,
      moduleVersion: holdRequest.moduleVersion,
      output: { forged: true },
    };
    oldChild.emit('message', { type: 'result', result: forged });
    oldChild.emit('message', {
      type: 'error',
      id: holdRequest.id,
      snapshot: holdRequest.snapshot,
      error: { code: 'forged', message: 'late', retryable: false },
    });
    oldChild.emit('message', { type: 'result', result: { ...forged, id: 'unknown-job' } });
    oldChild.emit('message', 'not-an-envelope');
    // (b) Late error and exit events of the old child do not kill the new child or prevent later requests.
    oldChild.emit('error', new Error('late spawn error'));
    oldChild.emit('exit', 1, null);
    oldChild.emit('close', 1, null);
    await new Promise(resolve => setTimeout(resolve, 300));

    assert.equal(supervisor.activeJobCount, 1, 'the new request must still be in flight');
    assert.deepEqual(supervisor.activeWorkerPids, [newPid]);
    assert.doesNotThrow(() => process.kill(newPid, 0));
    // (c) The old generation armed no timer that restarts or kills the new one: a fresh request still runs on the same process.
    const echoAbort = new AbortController();
    const echo = await within(
      service.request(request('echo', {}, { id: 'after-late-events' }), echoAbort.signal),
      2_000,
      'request after late events',
    );
    assert.equal(echo.ok, true);
    if (echo.ok) assert.equal((echo.result.output as { pid: number }).pid, newPid);

    holdAbort.abort();
    const outcome = await within(held, 2_000, 'new generation cancellation');
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.error.code, 'job_cancelled');
  } finally {
    await supervisor.shutdown();
  }
});

test('a result that arrives after the supervisor decided to terminate a generation never completes another consumer successfully', {
  timeout: 15_000,
}, async () => {
  const supervisor = new WorkerSupervisor({
    maxJobDurationMs: 5_000,
    cancellationGraceMs: 300,
    maxWorkerServices: 1,
    maxConcurrentServiceJobs: 4,
  });
  const events: WorkerJobLifecycleSnapshot[] = [];
  supervisor.subscribeJobLifecycle(event => {
    events.push(event);
  });
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  const stubbornAbort = new AbortController();
  const bystanderAbort = new AbortController();
  try {
    const oldPid = await waitForPid(supervisor);
    const stubborn = service.request(request('stubborn', {}, { id: 'kill-trigger' }), stubbornAbort.signal);
    const bystander = service.request(request('term-reply', {}, { id: 'bystander-term-reply' }), bystanderAbort.signal);
    await waitForLifecycle(events, 'kill-trigger', 'running');
    await waitForLifecycle(events, 'bystander-term-reply', 'running');
    stubbornAbort.abort();
    // After the grace period the supervisor sends SIGTERM; the child then answers the bystander before it exits.
    const outcome = await within(bystander, 3_000, 'bystander outcome');
    assert.equal(outcome.ok, false, 'a response racing a termination decision must not be accepted as success');
    if (!outcome.ok) assert.equal(outcome.error.code, 'worker_cancel_unresponsive');
    assert.equal((await within(stubborn, 3_000, 'stubborn outcome')).ok, false);
    const next = await within(
      service.request(request('echo', {}, { id: 'after-term-reply' }), new AbortController().signal),
      3_000,
      'follow-up',
    );
    assert.equal(next.ok, true);
    if (next.ok) assert.notEqual((next.result.output as { pid: number }).pid, oldPid);
    assertGone(oldPid);
  } finally {
    await supervisor.shutdown();
  }
});

test('a live generation whose IPC channel closed is terminated and replaced instead of failing every later request', {
  timeout: 15_000,
}, async () => {
  const supervisor = new WorkerSupervisor({ maxJobDurationMs: 5_000, cancellationGraceMs: 200, maxWorkerServices: 1 });
  const service = await supervisor.createService('story', '0.1.0', workerServiceEntry);
  const generationOf = () => (service as unknown as { generation?: { child?: { disconnect(): void; connected: boolean } } }).generation;
  try {
    const first = await within(
      service.request(request('linger', {}, { id: 'linger-1' }), new AbortController().signal),
      2_000,
      'linger request',
    );
    assert.equal(first.ok, true);
    const oldPid = first.ok ? (first.result.output as { pid: number }).pid : -1;
    generationOf()?.child?.disconnect();
    assert.doesNotThrow(() => process.kill(oldPid, 0), 'the lingering process outlives its IPC channel');
    const next = await within(
      service.request(request('echo', {}, { id: 'after-disconnect' }), new AbortController().signal),
      3_000,
      'request after IPC loss',
    );
    assert.equal(next.ok, true, 'the disconnected generation must be replaced');
    if (next.ok) assert.notEqual((next.result.output as { pid: number }).pid, oldPid);
    assertGone(oldPid);
    assert.equal(supervisor.activeWorkerPids.length, 1);
  } finally {
    await supervisor.shutdown();
  }
});

test('a failed regeneration start fails explicitly, holds no process or job slot, and the next request recovers', {
  timeout: 15_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codexia-regeneration-'));
  const entry = join(directory, 'worker-service.mjs');
  await copyFile(workerServiceEntry, entry);
  const supervisor = new WorkerSupervisor({ maxJobDurationMs: 5_000, cancellationGraceMs: 100, maxWorkerServices: 1 });
  const events: WorkerJobLifecycleSnapshot[] = [];
  supervisor.subscribeJobLifecycle(event => {
    events.push(event);
  });
  const service = await supervisor.createService('story', '0.1.0', entry);
  const stubbornAbort = new AbortController();
  try {
    const stubborn = service.request(request('stubborn', {}, { id: 'regen-trigger' }), stubbornAbort.signal);
    await waitForLifecycle(events, 'regen-trigger', 'running');
    stubbornAbort.abort();
    assert.equal((await within(stubborn, 3_000, 'generation termination')).ok, false);
    // The replacement generation cannot start: its entry point is gone.
    await rm(entry);
    const failed = await within(
      service.request(request('echo', {}, { id: 'regen-fail' }), new AbortController().signal),
      3_000,
      'failed regeneration',
    );
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.error.code, 'worker_entry_missing');
    assert.equal(supervisor.activeJobCount, 0);
    assert.deepEqual(supervisor.activeWorkerPids, []);
    // The lease is still valid: once the entry point exists again, the next request starts a healthy generation.
    await copyFile(workerServiceEntry, entry);
    const recovered = await within(
      service.request(request('echo', {}, { id: 'regen-recovered' }), new AbortController().signal),
      3_000,
      'recovery',
    );
    assert.equal(recovered.ok, true);
    assert.equal(supervisor.activeWorkerPids.length, 1);
    await service.dispose();
    assert.deepEqual(supervisor.activeWorkerPids, []);
    const afterDispose = await service.request(request('echo', {}, { id: 'regen-after-dispose' }), new AbortController().signal);
    assert.equal(afterDispose.ok, false);
  } finally {
    await supervisor.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
