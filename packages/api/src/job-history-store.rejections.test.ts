import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { ActionResult } from '@codexia/contracts';
import { initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import { Pool } from 'pg';
import { JobHistoryError, JobHistoryStore } from './job-history-store.js';

const url = process.env.CODEXIA_TEST_DATABASE_URL;
if (!url) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL job history tests');

let pool: Pool;
before(async () => {
  await initializeFreshPostgresSchema(url);
  pool = new Pool({ connectionString: url });
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query('TRUNCATE codexia_job_history.job, codexia_job_history.inbox');
});

const lifecycle = (overrides: Record<string, unknown> = {}) => ({
  jobId: 'w1',
  module: 'story',
  task: 'analyze',
  snapshot: { projectId: 'project-1', projectVersion: 1 },
  state: 'queued',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:01.000Z',
  startedAt: null,
  finishedAt: null,
  ...overrides,
});
const finished = {
  state: 'succeeded',
  startedAt: '2026-01-01T00:00:02.000Z',
  finishedAt: '2026-01-01T00:00:03.000Z',
  updatedAt: '2026-01-01T00:00:03.000Z',
};

async function rejects(action: () => Promise<unknown>, code: string, message: string | RegExp): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof JobHistoryError, String(error));
    assert.equal(error.code, code);
    if (typeof message === 'string') assert.equal(error.message, message);
    else assert.match(error.message, message);
    return true;
  });
}
const done = (data: unknown = {}): ActionResult =>
  ({ ok: true, snapshot: { projectId: 'project-1', projectVersion: 1 }, data }) as unknown as ActionResult;

describe('job history rejections', () => {
  it('rejects a worker lifecycle that reuses a job identity for another record, owner, project or task', async () => {
    const store = new JobHistoryStore(pool);
    await store.beginDomainJob({ id: 'domain-1', type: 'speaker-eval', projectId: 'project-1' });
    await rejects(
      () => store.record(lifecycle({ jobId: 'domain-1' }) as never),
      'job_identity_conflict',
      'A worker lifecycle ID cannot replace a different host job record',
    );
    await store.record(lifecycle() as never);
    const reused = 'A worker job ID was reused for another owner, project, or task';
    await rejects(() => store.record(lifecycle({ module: 'nlp' }) as never), 'job_identity_conflict', reused);
    await rejects(() => store.record(lifecycle({ task: 'other' }) as never), 'job_identity_conflict', reused);
    await rejects(
      () => store.record(lifecycle({ snapshot: { projectId: 'project-2', projectVersion: 1 } }) as never),
      'job_identity_conflict',
      reused,
    );
  });

  it('keeps a terminal worker lifecycle immutable and refuses backwards transitions', async () => {
    const store = new JobHistoryStore(pool);
    await store.record(lifecycle({ jobId: 'term', ...finished }) as never);
    await store.record(lifecycle({ jobId: 'term', ...finished }) as never);
    await rejects(
      () => store.record(lifecycle({ jobId: 'term', ...finished, state: 'failed' }) as never),
      'job_lifecycle_conflict',
      'A terminal worker job lifecycle cannot be changed',
    );

    await store.record(
      lifecycle({ jobId: 'run', state: 'running', startedAt: '2026-01-01T00:00:02.000Z', updatedAt: '2026-01-01T00:00:05.000Z' }) as never,
    );
    await rejects(
      () => store.record(lifecycle({ jobId: 'run', state: 'queued' }) as never),
      'job_lifecycle_conflict',
      'Worker job lifecycle moved backwards',
    );
    await rejects(
      () =>
        store.record(
          lifecycle({
            jobId: 'run',
            state: 'running',
            startedAt: '2026-01-01T00:00:02.000Z',
            updatedAt: '2026-01-01T00:00:04.000Z',
          }) as never,
        ),
      'job_lifecycle_conflict',
      'Worker job lifecycle timestamp moved backwards',
    );
  });

  it('rejects malformed worker lifecycle metadata by field', async () => {
    const store = new JobHistoryStore(pool);
    const bad = (value: unknown, code: string, message: string | RegExp) => rejects(() => store.record(value as never), code, message);
    for (const value of [null, 'x', [], { ...lifecycle(), extra: 1 }])
      await bad(value, 'job_event_invalid', 'Worker lifecycle metadata is invalid');
    await bad(lifecycle({ jobId: 'bad id' }), 'job_event_invalid', 'Job job ID is invalid');
    await bad(lifecycle({ module: 'ghost' }), 'job_event_invalid', 'Worker module is invalid');
    await bad(lifecycle({ module: 'Bad Module' }), 'job_event_invalid', 'Job module is invalid');
    await bad(lifecycle({ task: '' }), 'job_event_invalid', 'Job task is invalid');
    for (const snapshot of [
      null,
      { projectId: '', projectVersion: 1 },
      { projectId: 'project-1', projectVersion: -1 },
      { projectId: 'project-1', projectVersion: 1.5 },
    ]) {
      await bad(lifecycle({ snapshot }), 'job_event_invalid', 'Worker snapshot identity is invalid');
    }
    await bad(lifecycle({ state: 'paused' }), 'job_event_invalid', 'Worker state is invalid');
    for (const field of ['createdAt', 'updatedAt'] as const) {
      await bad(lifecycle({ [field]: 'yesterday' }), 'job_event_invalid', `Job ${field} timestamp is invalid`);
      await bad(lifecycle({ [field]: 5 }), 'job_event_invalid', `Job ${field} timestamp is invalid`);
    }
    await bad(lifecycle({ startedAt: undefined }), 'job_event_invalid', 'Job startedAt timestamp is invalid');
    await bad(lifecycle({ finishedAt: '2026-13-45T00:00:00Z' }), 'job_event_invalid', 'Job finishedAt timestamp is invalid');
    await bad(lifecycle({ errorCode: 'bad code' }), 'job_event_invalid', 'Job error code is invalid');
    await store.record(lifecycle({ errorCode: 'job.failed-1' }) as never);
  });

  it('rejects invalid, repeated and out-of-order domain job operations', async () => {
    const store = new JobHistoryStore(pool);
    await rejects(
      () => store.beginDomainJob({ id: 'd', type: 'speaker-eval', projectId: '' }),
      'job_identity_invalid',
      'Domain job project identity is invalid',
    );
    await rejects(
      () => store.beginDomainJob({ id: 'bad id', type: 'speaker-eval', projectId: 'project-1' }),
      'job_event_invalid',
      'Job job ID is invalid',
    );
    await rejects(
      () => store.beginDomainJob({ id: 'd', type: 'Bad', projectId: 'project-1' }),
      'job_event_invalid',
      'Job domain job type is invalid',
    );
    await store.beginDomainJob({ id: 'd', type: 'speaker-eval', projectId: 'project-1' });
    await store.beginDomainJob({ id: 'd', type: 'speaker-eval', projectId: 'project-1' });
    await rejects(
      () => store.beginDomainJob({ id: 'd', type: 'other-type', projectId: 'project-1' }),
      'job_identity_conflict',
      'A domain job ID was reused for another owner, project, or task',
    );
    await rejects(
      () => store.beginDomainJob({ id: 'd', type: 'speaker-eval', projectId: 'project-2' }),
      'job_identity_conflict',
      'A domain job ID was reused for another owner, project, or task',
    );

    for (const call of [
      () => store.markDomainJobRunning('missing'),
      () => store.reportDomainJobProgress('missing', 0.5),
      () => store.finishDomainJob('missing', done()),
    ])
      await rejects(call, 'job_not_found', 'Domain job was not registered');
    await store.record(lifecycle({ jobId: 'worker-only' }) as never);
    await rejects(() => store.markDomainJobRunning('worker-only'), 'job_not_found', 'Domain job was not registered');
    await rejects(() => store.reportDomainJobProgress('worker-only', 0.5), 'job_not_found', 'Domain job was not registered');
    await rejects(() => store.finishDomainJob('worker-only', done()), 'job_not_found', 'Domain job was not registered');

    for (const progress of [Number.NaN, Number.POSITIVE_INFINITY])
      await rejects(() => store.reportDomainJobProgress('d', progress), 'job_progress_invalid', 'Job progress must be a finite number');
    await rejects(() => store.reportDomainJobProgress('d', 0.5), 'job_lifecycle_conflict', 'Only a running domain job can report progress');
    await store.markDomainJobRunning('d');
    await store.markDomainJobRunning('d');
    assert.equal((await store.reportDomainJobProgress('d', 2))?.progress, 1);
    assert.equal(await store.reportDomainJobProgress('d', 1), null);
    await store.finishDomainJob('d', done({ n: 1 }));
    await rejects(() => store.markDomainJobRunning('d'), 'job_lifecycle_conflict', 'A finished domain job cannot start again');
    await rejects(
      () => store.finishDomainJob('d', done({ n: 2 })),
      'job_lifecycle_conflict',
      'A terminal domain job result cannot be changed',
    );
    await store.finishDomainJob('d', done({ n: 1 }));
  });

  it('refuses another active job once the retained history is full', async () => {
    const store = new JobHistoryStore(pool);
    for (let index = 0; index < 500; index += 1) await store.record(lifecycle({ jobId: `fill-${index}` }) as never);
    await rejects(
      () => store.beginDomainJob({ id: 'overflow', type: 'speaker-eval', projectId: 'project-1' }),
      'job_history_full',
      'Host job history cannot retain another domain job',
    );
    await rejects(
      () => store.record(lifecycle({ jobId: 'overflow-worker' }) as never),
      'job_history_full',
      'Host job history cannot retain another active worker job',
    );
  });

  it('reserves result space for each unfinished domain job inside the state bound', async () => {
    const store = new JobHistoryStore(pool);
    for (let index = 0; index < 3; index += 1)
      await store.beginDomainJob({ id: `reserved-${index}`, type: 'speaker-eval', projectId: 'project-1' });
    await rejects(
      () => store.beginDomainJob({ id: 'reserved-3', type: 'speaker-eval', projectId: 'project-1' }),
      'job_history_full',
      'Host job history has no reserved space for this change',
    );
    await store.finishDomainJob('reserved-0', done());
    await store.beginDomainJob({ id: 'reserved-3', type: 'speaker-eval', projectId: 'project-1' });
  });
});
