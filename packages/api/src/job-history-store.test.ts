import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { ActionResult } from '@codexia/contracts';
import { migratePostgresDatabase } from '@codexia/persistence-postgres';
import { Pool } from 'pg';
import { JobHistoryError, JobHistoryStore } from './job-history-store.js';

const url = process.env.CODEXIA_TEST_DATABASE_URL;
if (!url) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL job history tests');

let pool: Pool;
const SNAPSHOT_PROJECT = 'project-1';

before(async () => {
  await migratePostgresDatabase(url);
  pool = new Pool({ connectionString: url });
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query('TRUNCATE codexia_job_history.job, codexia_job_history.inbox');
});

const success = (data: unknown): ActionResult =>
  ({ ok: true, snapshot: { projectId: SNAPSHOT_PROJECT, projectVersion: 1 }, data }) as unknown as ActionResult;

describe('PostgreSQL job history', () => {
  it('commits terminal result, notification and read state before returning, visible to a new store', async () => {
    const store = new JobHistoryStore(pool);
    await store.beginDomainJob({ id: 'job-a', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await store.markDomainJobRunning('job-a');
    await store.finishDomainJob('job-a', success({ n: 1 }));
    const other = new JobHistoryStore(pool);
    assert.deepEqual((await other.getJob('job-a'))?.result, { n: 1 });
    const inbox = await other.listInbox({ unreadOnly: true });
    assert.equal(inbox.unreadCount, 1);
    assert.equal(await other.markAllInboxRead(), 1);
    assert.equal((await store.listInbox({ unreadOnly: true })).unreadCount, 0);
  });

  it('persists a coalesced notification so another store and a restart read the same latest one', async () => {
    const store = new JobHistoryStore(pool);
    await store.beginDomainJob({ id: 'n-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await store.finishDomainJob('n-1', success({ n: 1 }));
    await store.beginDomainJob({ id: 'n-2', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await store.finishDomainJob('n-2', {
      ok: false,
      error: { code: 'boom', message: 'failed', retryable: false },
    } as unknown as ActionResult);
    const live = await store.listInbox();
    const other = await new JobHistoryStore(pool).listInbox();
    assert.deepEqual(other, live);
    assert.equal(other.items.length, 1, 'the unread n-1 notification was replaced');
    assert.equal(other.items[0]?.jobId, 'n-2');
    assert.equal(other.items[0]?.status, 'error');
    assert.equal(other.items[0]?.body, 'The job failed (failed).');
  });

  it('is idempotent for identical resends and rejects changed terminal results', async () => {
    const store = new JobHistoryStore(pool);
    await store.beginDomainJob({ id: 'job-b', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    const first = await store.finishDomainJob('job-b', success({ n: 1 }));
    assert.deepEqual(await store.finishDomainJob('job-b', success({ n: 1 })), first);
    await assert.rejects(
      store.finishDomainJob('job-b', success({ n: 2 })),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_lifecycle_conflict',
    );
    await assert.rejects(
      store.beginDomainJob({ id: 'job-b', type: 'other-type', projectId: SNAPSHOT_PROJECT }),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_identity_conflict',
    );
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_job_history.inbox')).rows[0].n, 1);
  });

  it('serializes concurrent writers across independent store instances without losing updates', async () => {
    // Three active domain jobs fit the existing 32 MiB result reservation (8 MiB each).
    const stores = Array.from({ length: 3 }, () => new JobHistoryStore(pool));
    await Promise.all(
      stores.map((store, index) => store.beginDomainJob({ id: `c-${index}`, type: 'speaker-eval', projectId: SNAPSHOT_PROJECT })),
    );
    assert.equal((await stores[0]!.listJobs()).length, 3);
    await Promise.all(stores.map((store, index) => store.markDomainJobRunning(`c-${index}`)));
    await Promise.all(stores.map((store, index) => store.finishDomainJob(`c-${index}`, success({ index }))));
    const jobs = await stores[0]!.listJobs();
    assert.deepEqual(
      jobs.map(job => job.status),
      ['done', 'done', 'done'],
    );
    assert.equal((await stores[0]!.listInbox()).items.length, 1, 'unread notifications of one type and project coalesce');
  });

  it('converges unfinished jobs to the interrupted state once after a restart', async () => {
    const before = new JobHistoryStore(pool);
    await before.beginDomainJob({ id: 'job-r', type: 'speaker-retrain', projectId: SNAPSHOT_PROJECT });
    await before.markDomainJobRunning('job-r');
    await before.reportDomainJobProgress('job-r', 0.4);
    const after = new JobHistoryStore(pool);
    assert.equal(await after.recoverInterrupted(), 1);
    assert.equal(await after.recoverInterrupted(), 0, 'recovery is idempotent');
    const job = await after.getJob('job-r');
    assert.equal(job?.status, 'error');
    assert.equal(job?.errorCode, 'worker_interrupted');
    assert.equal(job?.retryable, true);
    assert.equal(job?.progress, 0.4);
    assert.equal((await pool.query('SELECT finished_at IS NOT NULL AS done FROM codexia_job_history.job')).rows[0].done, true);
  });

  it('enforces the retained-job limit by pruning only finished jobs', async () => {
    const store = new JobHistoryStore(pool);
    for (let index = 0; index < 500; index += 1) {
      const id = `p-${String(index).padStart(3, '0')}`;
      await pool.query(
        `INSERT INTO codexia_job_history.job (id, kind, owner_key, project_key, type, status, progress, result, created_at, updated_at, finished_at)
         VALUES ($1,'domain',$2,$2,'speaker-eval','done',1,'null'::jsonb,now(),now(),now() + ($3 || ' seconds')::interval)`,
        [id, 'a'.repeat(64), String(index)],
      );
    }
    await store.beginDomainJob({ id: 'p-new', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    const jobs = await store.listJobs();
    assert.equal(jobs.length, 500);
    assert.ok(jobs.some(job => job.id === 'p-new'));
    assert.equal(
      jobs.some(job => job.id === 'p-000'),
      false,
      'the oldest finished job is evicted',
    );
  });

  it('rolls back a terminal result and its notification together when the database rejects the write', async () => {
    const reader = new JobHistoryStore(pool);
    await reader.listJobs();
    const broken = new Pool({ connectionString: url });
    const flaky = new JobHistoryStore({
      query: broken.query.bind(broken),
      connect: async () => {
        const client = await broken.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        (client as unknown as { query: unknown }).query = (...args: unknown[]) =>
          typeof args[0] === 'string' && args[0].startsWith('INSERT INTO codexia_job_history.inbox')
            ? Promise.reject(new Error('simulated storage failure'))
            : query(...args);
        return client;
      },
    } as never);
    await flaky.beginDomainJob({ id: 'job-f', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await flaky.markDomainJobRunning('job-f');
    await assert.rejects(
      flaky.finishDomainJob('job-f', success({ n: 1 })),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_history_unavailable',
    );
    await broken.end();
    const job = await reader.getJob('job-f');
    assert.equal(job?.status, 'running', 'no partial terminal state is visible');
    assert.equal(job?.result, null);
    assert.equal((await reader.listInbox()).items.length, 0);
  });

  it('reports an unavailable database as a storage error, never as success', async () => {
    const dead = new Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none', connectionTimeoutMillis: 500 });
    const store = new JobHistoryStore(dead);
    await assert.rejects(
      store.beginDomainJob({ id: 'job-d', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT }),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_history_unavailable',
    );
    await dead.end();
  });

  it('rejects database rows that violate the terminal-state constraint', async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO codexia_job_history.job (id, kind, owner_key, project_key, type, status, created_at, updated_at)
         VALUES ('bad','domain',$1,$1,'t','done',now(),now())`,
        ['a'.repeat(64)],
      ),
    );
  });
});
