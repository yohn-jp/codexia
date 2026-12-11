import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ActionResult, JobRequest } from '@codexia/contracts';
import { WorkerSupervisor } from '@codexia/module-runtime';
import { createRuntimePostgresPool, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import { Pool } from 'pg';
import { JobHistoryError, JobHistoryStore, jobBytesSql } from './job-history-store.js';

const url = process.env.CODEXIA_TEST_DATABASE_URL;
if (!url) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL job history tests');

let pool: Pool;
const SNAPSHOT_PROJECT = 'project-1';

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

  it('recovers on a read-only startup without writing when no job is unfinished', async () => {
    const readOnly = new Pool({ connectionString: url, options: '-c default_transaction_read_only=on' });
    try {
      await insertJob({ id: 'ro-done', finishedAt: new Date().toISOString() });
      assert.equal(await new JobHistoryStore(readOnly).recoverInterrupted(), 0);
    } finally {
      await readOnly.end();
    }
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

  it('accepts a resent terminal result whose object keys JSONB reordered, from another store, without a second notification', async () => {
    const store = new JobHistoryStore(pool);
    const result = { zz: 1, a: 2, nested: { yy: [{ k2: 1, k1: { z: true, bb: null } }], b: 'x' }, list: [3, { q: 1, p: 2 }] };
    await store.beginDomainJob({ id: 'k-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    const first = await store.finishDomainJob('k-1', success(result));
    const other = new JobHistoryStore(pool);
    assert.deepEqual(await other.finishDomainJob('k-1', success(result)), first, 'identical content in the original key order is a resend');
    await assert.rejects(
      other.finishDomainJob('k-1', success({ ...result, a: 3 })),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_lifecycle_conflict',
    );
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_job_history.inbox')).rows[0].n, 1);
  });

  it('measures the 8 MiB result bound in the stored JSONB text, rejecting before the database CHECK', async () => {
    const store = new JobHistoryStore(pool);
    await store.beginDomainJob({ id: 'r-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await store.markDomainJobRunning('r-1');
    // Compact JSON is about 2N bytes, the JSONB text about 3N: this passes the compact bound only.
    await assert.rejects(
      store.finishDomainJob('r-1', success(new Array(2_900_000).fill(1))),
      (error: unknown) => error instanceof JobHistoryError && error.code !== 'job_history_unavailable',
    );
    assert.equal((await store.getJob('r-1'))?.status, 'running', 'a rejected result leaves the job unfinished');
    assert.equal((await store.finishDomainJob('r-1', success(new Array(2_700_000).fill(1)))).type, 'job-status');
  });

  it('evicts the oldest finished results for capacity so completed output never blocks a new job, and protects unfinished work', async () => {
    const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    for (let index = 1; index <= 4; index += 1) {
      await insertJob({ id: `f-${index}`, finishedAt: at(index), result: { x: 'a'.repeat(7_000_000) } });
    }
    const store = new JobHistoryStore(pool);
    const ids = async () => (await pool.query('SELECT id FROM codexia_job_history.job ORDER BY id')).rows.map(row => row.id as string);
    await store.beginDomainJob({ id: 'a-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    assert.deepEqual(await ids(), ['a-1', 'f-2', 'f-3', 'f-4'], 'only the oldest finished result is evicted');
    await store.beginDomainJob({ id: 'b-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await store.beginDomainJob({ id: 'c-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    assert.deepEqual(await ids(), ['a-1', 'b-1', 'c-1', 'f-4']);
    // Three unfinished reservations plus a fourth cannot fit even with every finished job evicted: refused, nothing evicted.
    await assert.rejects(
      new JobHistoryStore(pool).beginDomainJob({ id: 'd-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT }),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_history_full',
    );
    assert.deepEqual(await ids(), ['a-1', 'b-1', 'c-1', 'f-4'], 'a refused admission rolls the eviction back');
    // A registered job always finishes, even at capacity, and its notification is committed with it.
    await store.finishDomainJob('a-1', success({ big: 'a'.repeat(7_500_000) }));
    assert.equal((await store.getJob('a-1'))?.status, 'done');
    assert.equal((await store.listInbox()).items.length, 1);
    assert.equal(
      (await store.finishDomainJob('b-1', { ok: false, error: { code: 'x', message: 'y', retryable: false } } as never)).type,
      'job-status',
    );
  });

  it('evicts finished jobs at the same time in ID order, and treats an evicted ID as not retained', async () => {
    const same = new Date(Date.UTC(2026, 0, 1)).toISOString();
    for (let index = 0; index < 500; index += 1) await insertJob({ id: `t-${String(index).padStart(3, '0')}`, finishedAt: same });
    const store = new JobHistoryStore(pool);
    await store.beginDomainJob({ id: 'new-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    const left = (await pool.query('SELECT id FROM codexia_job_history.job')).rows.map(row => row.id as string);
    assert.equal(left.length, 500);
    assert.equal(left.includes('t-000'), false);
    assert.equal(left.includes('t-001'), true);
    assert.equal((await store.beginDomainJob({ id: 't-000', type: 'other-task', projectId: SNAPSHOT_PROJECT })).type, 'job-status');
  });

  it('measures the 32 MiB logical size in SQL to the byte, equal to the compact JSON of each retained record', async () => {
    const limit = 32 * 1024 * 1024;
    const reservation = 8 * 1024 * 1024 + 4096;
    const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const tricky = {
      note: 'a: b, c',
      'k,e: y': [1, { x: 'q"uote\\ \n tab\t \u0001 é 日本語 😀' }, [], {}],
      n: null,
      t: true,
      f: 1.5,
    };
    const rows = [
      { id: 'q-tuner', finishedAt: at(1), result: { pad: '' } },
      { id: 'q-1', finishedAt: at(2), result: tricky },
      { id: 'q-num', finishedAt: at(6), result: null, rawResult: '[1e-7,1e21,1e300]' },
      { id: 'q-big1', finishedAt: at(4), result: { pad: 'a'.repeat(7_000_000) } },
      { id: 'q-big2', finishedAt: at(5), result: { pad: 'a'.repeat(7_000_000) } },
      {
        id: 'q-2',
        finishedAt: at(3),
        result: null,
        error: 'bad: "x", \u0001 é',
        errorCode: 'e.c',
        retryable: false,
        status: 'error',
        progress: 0.25,
      },
      { id: 'q-run', finishedAt: null, result: null, status: 'running', progress: 0.5 },
    ];
    // The measure is JavaScript's own: JSONB's canonical decimal text of these exponent-range numbers is not counted.
    const storedNumbers = JSON.stringify([1e-7, 1e21, 1e300]);
    const compact = (row: (typeof rows)[number], result: unknown) =>
      Buffer.byteLength(
        JSON.stringify({
          kind: 'domain',
          ownerKey: 'a'.repeat(64),
          projectKey: 'a'.repeat(64),
          job: {
            id: row.id,
            type: 'speaker-eval',
            status: row.status ?? 'done',
            progress: row.progress ?? 1,
            result: row.id === 'q-num' ? 0 : result,
            error: row.error ?? null,
            ...(row.errorCode ? { errorCode: row.errorCode } : {}),
            ...(row.retryable === undefined ? {} : { retryable: row.retryable }),
            createdAt: at(0),
            updatedAt: at(0),
            finishedAt: row.finishedAt,
          },
        }),
        'utf8',
      ) +
      1 +
      (row.id === 'q-num' ? storedNumbers.length - 1 : 0);
    // An unfinished job is counted at its reservation alone (plus one separator), whatever its current record is.
    const counted = (row: (typeof rows)[number]) => (row.finishedAt === null ? reservation + 1 : compact(row, row.result));
    const fixed = rows.slice(1).reduce((sum, row) => sum + counted(row), 0) + reservation + 1;
    const tunerBase = compact(rows[0]!, { pad: '' });
    for (const [overBy, tunerRetained] of [
      [0, true],
      [1, false],
    ] as const) {
      await pool.query('TRUNCATE codexia_job_history.job');
      for (const row of rows.slice(1)) await insertJob({ ...row, createdAt: at(0) });
      const pad = limit + overBy - fixed - tunerBase;
      await insertJob({ ...rows[0]!, createdAt: at(0), result: { pad: 'a'.repeat(pad) } });
      const store = new JobHistoryStore(pool);
      await store.beginDomainJob({ id: 'n-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
      const left = (await pool.query('SELECT id FROM codexia_job_history.job')).rows.map(row => row.id as string);
      assert.equal(left.includes('q-tuner'), tunerRetained, `over by ${overBy} byte(s)`);
      assert.equal(left.length, tunerRetained ? 8 : 7);
      if (tunerRetained) {
        // The state fills the limit exactly. Running and progress updates of the admitted jobs cannot raise the counted size.
        const counted = async () =>
          Number(
            (
              await pool.query(
                `SELECT sum(CASE WHEN j.finished_at IS NULL THEN ${reservation} ELSE ${jobBytesSql('j', true)} END + 1)::bigint AS n
                 FROM codexia_job_history.job j`,
              )
            ).rows[0].n,
          );
        assert.equal(await counted(), limit);
        await store.markDomainJobRunning('n-1');
        await store.reportDomainJobProgress('n-1', 0.30000000000000004);
        await store.reportDomainJobProgress('q-run', 0.30000000000000004);
        assert.equal(await counted(), limit, 'transitions of admitted jobs never raise the counted size');
      }
    }
  });

  it('measures every retained record exactly as JSON.stringify does, including exponent-range numbers and progress values', async () => {
    const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
    const randomNumber = (): number => {
      const sign = Math.random() < 0.3 ? -1 : 1;
      return sign * (1 + Math.random() * 9) * 10 ** Math.floor(-323 + Math.random() * 631);
    };
    const edge = [
      1e-7,
      1e-6,
      9.99e-7,
      1.5e-7,
      5e-324,
      1e-300,
      -1e-7,
      0.000001,
      0.00000123,
      1e15,
      1e20,
      999999999999999900000,
      1e21,
      1.5e21,
      -1e21,
      1e22,
      1.2345678901234568e25,
      1e300,
      Number.MAX_VALUE,
      Number.MIN_VALUE,
      123456789012345680000,
      2 ** 53,
      0.1 + 0.2,
      0,
      -0,
      1,
      1 / 3,
    ];
    const values: unknown[] = [
      1e21,
      -1e-7,
      edge,
      { n: edge, s: '1e-7: [1e21] {"k": 0.00000001}', 'k1e-9': [[], {}, null, true], nest: { a: [{ b: [1e-8, 'x"y\\z', '日本語😀'] }] } },
      Array.from({ length: 300 }, randomNumber),
      Array.from({ length: 300 }, randomNumber),
      Array.from({ length: 300 }, () => Math.random()),
    ];
    const progress = [0, 1, 0.5, 1e-7, 5e-5, 1e-6, 9.99e-7, 0.30000000000000004, 5e-324, 1 / 3, 1e-300, 0.0001, 0.00012345];
    const oracle = (id: string, result: unknown, progressValue: number) =>
      Buffer.byteLength(
        JSON.stringify({
          kind: 'domain',
          ownerKey: 'a'.repeat(64),
          projectKey: 'a'.repeat(64),
          job: {
            id,
            type: 'speaker-eval',
            status: 'done',
            progress: progressValue,
            result,
            error: null,
            createdAt: at,
            updatedAt: at,
            finishedAt: at,
          },
        }),
        'utf8',
      );
    const expected = new Map<string, number>();
    for (const [index, value] of values.entries()) {
      const id = `v-${index}`;
      await insertJob({ id, finishedAt: at, createdAt: at, rawResult: JSON.stringify(value), progress: 1 });
      expected.set(id, oracle(id, JSON.parse(JSON.stringify(value)), 1));
    }
    for (const [index, value] of progress.entries()) {
      const id = `g-${index}`;
      await insertJob({ id, finishedAt: at, createdAt: at, result: null, progress: value });
      expected.set(id, oracle(id, null, value));
    }
    const exact = await pool.query(`SELECT j.id, ${jobBytesSql('j', true)}::float8 AS bytes FROM codexia_job_history.job j`);
    const bound = await pool.query(`SELECT j.id, ${jobBytesSql('j', false)}::float8 AS bytes FROM codexia_job_history.job j`);
    assert.equal(exact.rows.length, expected.size);
    for (const row of exact.rows) assert.equal(row.bytes, expected.get(row.id), `exact measure of ${row.id}`);
    for (const row of bound.rows)
      assert.ok(row.bytes >= expected.get(row.id)!, `the admission probe of ${row.id} must never be below the exact measure`);
  });

  it('admits a job and finishes a racing one within the production wait budget when retained results are dense exponent-range numbers', async () => {
    // Four results at the 8 MiB JSONB-text bound whose numbers all need exponent notation in JavaScript: the logical size is far
    // smaller, so the JSONB-text upper bound asks for eviction while every record fits. A regular-expression measure of each
    // row costs seconds, so measuring all rows in the admission statement exceeds the 8 s statement budget.
    await insertDenseRows(4);
    const production = createRuntimePostgresPool(url);
    try {
      const store = new JobHistoryStore(production);
      await store.beginDomainJob({ id: 'racer', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
      const [admitted, finished] = await Promise.all([
        store.beginDomainJob({ id: 'admitted-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT }),
        store.finishDomainJob('racer', success({ ok: true })),
      ]);
      assert.equal(admitted.type, 'job-status');
      assert.equal(finished.type, 'job-status');
      assert.equal((await store.getJob('racer'))?.status, 'done');
      const ids = (await pool.query('SELECT id FROM codexia_job_history.job ORDER BY id')).rows.map(row => row.id as string);
      assert.deepEqual(
        ids,
        ['admitted-1', 'dense-1', 'dense-2', 'dense-3', 'dense-4', 'racer'],
        'every record fits, so nothing is evicted',
      );
      // Sizes of finished rows are retained once measured, so the next admission at the same pressure is a cheap statement.
      const warm = Date.now();
      await store.beginDomainJob({ id: 'admitted-2', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
      assert.ok(Date.now() - warm < 3_000, `warm admission took ${Date.now() - warm} ms`);
    } finally {
      await production.end();
    }
  });

  it('shares one measurement among concurrent cold admissions, commits a result meanwhile, and flush waits for all of them', async () => {
    await insertDenseRows(3);
    await insertJob({ id: 'racer', finishedAt: null, result: null });
    const production = createRuntimePostgresPool(url);
    const seen = { measurements: 0, connections: 0 };
    const database = {
      connect: async () => {
        seen.connections += 1;
        return production.connect();
      },
      query: (...args: unknown[]) => {
        if (typeof args[0] === 'string' && args[0].includes('AS bytes')) seen.measurements += 1;
        return (production.query as (...rest: unknown[]) => Promise<unknown>).apply(production, args);
      },
    } as unknown as ConstructorParameters<typeof JobHistoryStore>[0];
    try {
      // One store, as the server shares one: no size is known yet, so each admission needs the three dense rows measured (seconds).
      const store = new JobHistoryStore(database);
      let admitted = 0;
      const admissions = ['admitted-1', 'admitted-2'].map(id =>
        store.beginDomainJob({ id, type: 'speaker-eval', projectId: SNAPSHOT_PROJECT }).then(event => {
          admitted += 1;
          return event;
        }),
      );
      for (const admission of admissions) admission.catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      assert.equal(admitted, 0, 'the admissions are still measuring');
      const started = Date.now();
      assert.equal((await store.finishDomainJob('racer', success({ ok: true }))).type, 'job-status');
      assert.ok(Date.now() - started < 2_000, `finish waited ${Date.now() - started} ms`);
      assert.equal(admitted, 0, 'the result committed while the admissions were still measuring');
      // flush resolves only once every accepted operation, including the retries outside the serial queue, has finished.
      await store.flush();
      assert.equal(admitted, 2);
      assert.deepEqual(
        (await Promise.all(admissions)).map(event => event.type),
        ['job-status', 'job-status'],
      );
      assert.equal(seen.measurements, 3, 'each retained row is measured once however many admissions wait for it');
      assert.equal((await store.getJob('racer'))?.status, 'done');
      assert.equal((await store.getJob('admitted-2'))?.status, 'queued');
    } finally {
      await production.end();
    }
  });

  it('keeps a worker history subscription and later jobs through a restart onto dense retained results', async () => {
    // Five dense results: the cheap upper bound asks for eviction at every admission although all records fit.
    await insertDenseRows(5);
    const production = createRuntimePostgresPool(url);
    const supervisor = new WorkerSupervisor();
    try {
      // The server's order: a startup recovery measures the retained records, then the lifecycle listener records worker jobs.
      const store = new JobHistoryStore(production);
      await store.recoverInterrupted();
      const waits: number[] = [];
      const unsubscribe = supervisor.subscribeJobLifecycle(async event => {
        const began = Date.now();
        try {
          await store.record(event);
        } finally {
          waits.push(Date.now() - began);
        }
      });
      const workerEntry = fileURLToPath(new URL('../../module-runtime/src/fixtures/worker.mjs', import.meta.url));
      // Another project keeps the second job's unread notification from replacing the first one's.
      const job = (id: string): JobRequest => ({
        id,
        module: 'story',
        task: 'echo',
        snapshot: { projectId: id === 'worker-1' ? SNAPSHOT_PROJECT : 'project-2', projectVersion: 1 },
        model: 'test-model',
        modelVersion: '1.0.0',
        moduleVersion: '0.1.0',
        deadline: Date.now() + 10_000,
        input: { value: 'hello' },
      });
      for (const id of ['worker-1', 'worker-2']) assert.equal((await supervisor.run(job(id), workerEntry)).ok, true);
      await store.flush();
      for (const id of ['worker-1', 'worker-2']) assert.equal((await store.getJob(id))?.status, 'done', `${id} is retained and finished`);
      assert.equal((await store.listInbox()).items.length, 2);
      assert.equal(waits.length, 6, 'every lifecycle event of both jobs reached the store');
      assert.ok(Math.max(...waits) < 1_500, `the slowest listener call took ${Math.max(...waits)} ms of the 2 s deadline`);
      unsubscribe();
    } finally {
      await supervisor.shutdown();
      await production.end();
    }
  });

  it('keeps notifications under an independent 200 item and 4 MiB budget, evicting the oldest first', async () => {
    const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const item = (index: number, body: string) =>
      pool.query(
        `INSERT INTO codexia_job_history.inbox (id, position, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at)
         VALUES ($1,0,'job-complete',$2,'old-task','t',$3,'done',true,'owner',$4,$5)`,
        [`i-${String(index).padStart(3, '0')}`, `gone-${index}`, body, 'b'.repeat(64), at(index)],
      );
    const finishOne = async (id: string) => {
      const store = new JobHistoryStore(pool);
      await store.beginDomainJob({ id, type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
      await store.finishDomainJob(id, success({ n: 1 }));
      return store;
    };
    for (let index = 0; index < 200; index += 1) await item(index, 'small');
    const store = await finishOne('j-count');
    let inbox = (await store.listInbox()).items;
    assert.equal(inbox.length, 200);
    assert.equal(
      inbox.some(entry => entry.id === 'i-000'),
      false,
      'the oldest notification is evicted by count',
    );
    assert.equal(inbox[0]?.jobId, 'j-count');
    assert.equal((await store.getJob('j-count'))?.status, 'done', 'notification pressure never blocks the job record');

    await pool.query('TRUNCATE codexia_job_history.inbox');
    for (let index = 0; index < 100; index += 1) await item(index, '日'.repeat(16_384));
    await finishOne('j-bytes');
    inbox = (await store.listInbox()).items;
    const bytes = inbox.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1, 0);
    assert.ok(bytes <= 4 * 1024 * 1024 && inbox.length < 100 && inbox.length > 70, `retained ${inbox.length} items, ${bytes} bytes`);
    assert.equal(inbox[0]?.jobId, 'j-bytes');
    assert.equal(
      inbox.some(entry => entry.id === 'i-000'),
      false,
    );
    assert.equal(
      inbox.some(entry => entry.id === 'i-099'),
      true,
    );
  });

  it('bounds a registered job’s largest terminal record by its reservation', () => {
    const reservation = 8 * 1024 * 1024 + 4096;
    // Largest done record: every identifier at its maximum length and a result at the 8 MiB JSONB-text ceiling.
    const done = JSON.stringify({
      kind: 'domain',
      ownerKey: 'a'.repeat(64),
      projectKey: 'a'.repeat(64),
      job: {
        id: 'a'.repeat(128),
        type: 'a'.repeat(160),
        status: 'done',
        progress: 0.30000000000000004,
        result: { x: 'a'.repeat(8 * 1024 * 1024 - 9) },
        error: null,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        finishedAt: new Date(0).toISOString(),
      },
    });
    // Largest error record: a 16384-character message of control characters (six bytes each once escaped) and every optional field.
    const failed = JSON.stringify({
      kind: 'domain',
      ownerKey: 'a'.repeat(64),
      projectKey: 'a'.repeat(64),
      job: {
        id: 'a'.repeat(128),
        type: 'a'.repeat(160),
        status: 'error',
        progress: 0.30000000000000004,
        result: null,
        error: '\u0001'.repeat(16_384),
        errorCode: 'a'.repeat(128),
        retryable: false,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        finishedAt: new Date(0).toISOString(),
      },
    });
    assert.ok(Buffer.byteLength(done, 'utf8') <= reservation, `done ${Buffer.byteLength(done, 'utf8')} > ${reservation}`);
    assert.ok(Buffer.byteLength(failed, 'utf8') <= reservation, `error ${Buffer.byteLength(failed, 'utf8')} > ${reservation}`);
    // A worker record has no result; its largest form is far below the 4096-byte worker reservation.
    const worker = JSON.stringify({
      kind: 'worker',
      ownerKey: 'a'.repeat(64),
      projectKey: 'a'.repeat(64),
      job: {
        id: 'a'.repeat(128),
        type: 'a'.repeat(160),
        status: 'error',
        progress: null,
        result: null,
        error: 'a'.repeat(128),
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        finishedAt: new Date(0).toISOString(),
      },
    });
    assert.ok(Buffer.byteLength(worker, 'utf8') <= 4096);
    // An unfinished job is counted at its reservation alone, so its running record with the longest progress must stay below it too.
    const running = (kind: 'domain' | 'worker', type: number) =>
      Buffer.byteLength(
        JSON.stringify({
          kind,
          ownerKey: 'a'.repeat(64),
          projectKey: 'a'.repeat(64),
          job: {
            id: 'a'.repeat(128),
            type: 'a'.repeat(type),
            status: 'running',
            progress: 0.30000000000000004,
            result: null,
            error: null,
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            finishedAt: null,
          },
        }),
        'utf8',
      );
    assert.ok(running('domain', 160) <= reservation);
    assert.ok(running('worker', 160) <= 4096, `worker running ${running('worker', 160)}`);
  });

  it('admits exactly the jobs that fit when stores register concurrently, never exceeding capacity or reservations', async () => {
    const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    for (let index = 1; index <= 3; index += 1)
      await insertJob({ id: `f-${index}`, finishedAt: at(index), result: { x: 'a'.repeat(7_000_000) } });
    const stores = Array.from({ length: 6 }, () => new JobHistoryStore(pool));
    const outcomes = await Promise.allSettled(
      stores.map((store, index) => store.beginDomainJob({ id: `r-${index}`, type: 'speaker-eval', projectId: SNAPSHOT_PROJECT })),
    );
    const accepted = outcomes.filter(outcome => outcome.status === 'fulfilled').length;
    assert.equal(accepted, 3, 'three 8 MiB reservations fit; the other three are refused');
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        assert.ok(outcome.reason instanceof JobHistoryError && outcome.reason.code === 'job_history_full');
      }
    }
    const rows = (await pool.query('SELECT id, finished_at IS NULL AS open FROM codexia_job_history.job')).rows;
    assert.equal(rows.filter(row => row.open).length, 3);
    assert.deepEqual(
      rows.filter(row => !row.open).map(row => row.id),
      ['f-3'],
      'the two oldest finished results were evicted exactly once; refused registrations restored the rest',
    );
    // Every accepted job can still finish, concurrently, with the largest allowed result.
    const open = rows.filter(row => row.open).map(row => row.id as string);
    await Promise.all(open.map((id, index) => stores[index]!.finishDomainJob(id, success({ big: 'a'.repeat(7_900_000) }))));
    assert.equal(
      (await stores[0]!.listJobs()).filter(job => job.status === 'done').length,
      4,
      'three finished jobs plus the retained older result',
    );
  });

  it('keeps exactly 500 jobs and evicts each oldest finished job once under concurrent registrations', async () => {
    const same = new Date(Date.UTC(2026, 0, 1)).toISOString();
    for (let index = 0; index < 500; index += 1) await insertJob({ id: `t-${String(index).padStart(3, '0')}`, finishedAt: same });
    const worker = (index: number) => ({
      jobId: `w-${String(index).padStart(2, '0')}`,
      module: 'nlp',
      task: 'analyze',
      snapshot: { projectId: SNAPSHOT_PROJECT, projectVersion: 1 },
      state: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: null,
    });
    await Promise.all(Array.from({ length: 20 }, (_, index) => new JobHistoryStore(pool).record(worker(index) as never)));
    const ids = (await pool.query('SELECT id FROM codexia_job_history.job ORDER BY id')).rows.map(row => row.id as string);
    assert.equal(ids.length, 500);
    assert.deepEqual(
      ids.filter(id => id.startsWith('t-')),
      Array.from({ length: 480 }, (_, index) => `t-${String(index + 20).padStart(3, '0')}`),
      'exactly the 20 oldest ids were evicted',
    );
  });

  it('never loses a finish or lets late progress overwrite it when progress, running and finish race', async () => {
    const stores = Array.from({ length: 4 }, () => new JobHistoryStore(pool));
    const ids = Array.from({ length: 3 }, (_, index) => `x-${index}`);
    await Promise.all(ids.map((id, index) => stores[index % 4]!.beginDomainJob({ id, type: 'speaker-eval', projectId: SNAPSHOT_PROJECT })));
    const tolerated = (error: unknown) => error instanceof JobHistoryError && error.code === 'job_lifecycle_conflict';
    await Promise.all(
      ids.flatMap((id, index) => {
        const store = stores[(index + 1) % 4]!;
        const racing = Array.from({ length: 20 }, (_, step) =>
          store.reportDomainJobProgress(id, (step + 1) / 25).catch(error => {
            if (!tolerated(error)) throw error;
          }),
        );
        return [
          store.markDomainJobRunning(id).catch(error => {
            if (!tolerated(error)) throw error;
          }),
          ...racing,
          stores[index % 4]!.finishDomainJob(id, success({ id })),
        ];
      }),
    );
    const rows = (
      await pool.query(`SELECT id, status, progress, result, updated_at = finished_at AS settled FROM codexia_job_history.job ORDER BY id`)
    ).rows;
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.equal(row.status, 'done');
      assert.equal(row.progress, 1, 'a late progress report never replaces the final progress');
      assert.deepEqual(row.result, { id: row.id });
      assert.equal(row.settled, true, 'nothing modified the job after it finished');
    }
  });

  it('serializes a failing finish with a concurrent progress report: no acknowledged progress is rolled back and time never moves backwards', async () => {
    const reader = new JobHistoryStore(pool);
    await reader.beginDomainJob({ id: 'fp-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await reader.markDomainJobRunning('fp-1');
    await reader.reportDomainJobProgress('fp-1', 0.4);
    // Hold the finishing transaction right after it has read the job, then let a progress report race it.
    let release!: () => void;
    let readDone!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const read = new Promise<void>(resolve => {
      readDone = resolve;
    });
    const gated = new Pool({ connectionString: url });
    const finishing = new JobHistoryStore({
      query: gated.query.bind(gated),
      connect: async () => {
        const client = await gated.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
          const result = await query(...args);
          if (typeof args[0] === 'string' && args[0].startsWith('SELECT id, kind, owner_key') && args[0].includes('WHERE id=$1')) {
            readDone();
            await gate;
          }
          return result;
        };
        return client;
      },
    } as never);
    const failure = { ok: false, error: { code: 'boom', message: 'failed', retryable: false } } as unknown as ActionResult;
    const finish = finishing.finishDomainJob('fp-1', failure);
    await read;
    const progress = reader.reportDomainJobProgress('fp-1', 0.7).then(
      event => ({ event }),
      (error: unknown) => ({ error }),
    );
    await new Promise(resolve => setTimeout(resolve, 300));
    release();
    const finished = await finish;
    const reported = await progress;
    await gated.end();
    const job = await reader.getJob('fp-1');
    assert.equal(job?.status, 'error');
    assert.equal(job?.errorCode, 'boom');
    assert.equal(finished.at, job?.finishedAt, 'the returned event describes exactly the committed record');
    if ('event' in reported && reported.event) {
      assert.equal(job?.progress, 0.7, 'an acknowledged progress report was rolled back by the finish');
      assert.ok(Date.parse(job!.updatedAt) >= Date.parse(reported.event.at), 'updated_at moved backwards');
    } else {
      assert.ok(
        'error' in reported && reported.error instanceof JobHistoryError && reported.error.code === 'job_lifecycle_conflict',
        'a report that lost the race is rejected as a lifecycle conflict',
      );
      assert.equal(job?.progress, 0.4, 'the failure keeps the latest committed progress');
    }
  });

  it('leaves no partial state or held lock when the connection dies inside a terminal transaction, and recovery converges it', async () => {
    const reader = new JobHistoryStore(pool);
    await reader.beginDomainJob({ id: 'die-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT });
    await reader.markDomainJobRunning('die-1');
    const doomed = new Pool({ connectionString: url });
    const dying = new JobHistoryStore({
      query: doomed.query.bind(doomed),
      connect: async () => {
        const client = await doomed.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
          const result = await query(...args);
          if (typeof args[0] === 'string' && args[0].startsWith('UPDATE codexia_job_history.job SET status=$2')) {
            await pool.query('SELECT pg_terminate_backend($1)', [(client as unknown as { processID: number }).processID]);
            throw new Error('connection lost after the terminal update');
          }
          return result;
        };
        return client;
      },
    } as never);
    await assert.rejects(
      dying.finishDomainJob('die-1', success({ n: 1 })),
      (error: unknown) => error instanceof JobHistoryError && error.code === 'job_history_unavailable',
    );
    await doomed.end().catch(() => undefined);
    assert.equal((await reader.getJob('die-1'))?.status, 'running', 'the uncommitted terminal update is not visible');
    assert.equal((await reader.listInbox()).items.length, 0);
    // The transaction-scoped advisory lock died with the connection: another writer proceeds immediately.
    await Promise.race([
      new JobHistoryStore(pool).beginDomainJob({ id: 'after-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('writer blocked by a dead transaction')), 5000)),
    ]);
    assert.equal(await new JobHistoryStore(pool).recoverInterrupted(), 2);
    const job = await reader.getJob('die-1');
    assert.equal(job?.status, 'error');
    assert.equal(job?.errorCode, 'worker_interrupted');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM codexia_job_history.job WHERE updated_at <> finished_at')).rows[0].n, 0);
  });

  it('touches only the rows and columns each operation needs, never transferring retained result bodies', async () => {
    for (let index = 1; index <= 3; index += 1)
      await insertJob({
        id: `big-${index}`,
        finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        result: { x: 'a'.repeat(5_000_000) },
      });
    const seen = { statements: 0, bytes: 0 };
    const wrap =
      (query: (...args: never[]) => Promise<unknown>) =>
      async (...args: never[]) => {
        const result = (await query(...args)) as { rows?: unknown[] } | undefined;
        if (!result) return result;
        seen.statements += 1;
        seen.bytes += Buffer.byteLength(JSON.stringify(result.rows ?? []), 'utf8');
        return result;
      };
    const metered = new JobHistoryStore({
      query: wrap(pool.query.bind(pool) as never),
      connect: async () => {
        const client = await pool.connect();
        (client as unknown as { query: unknown }).query = wrap(client.query.bind(client) as never);
        return client;
      },
    } as never);
    const measure = async (limits: { statements: number }, work: () => Promise<unknown>) => {
      seen.statements = 0;
      seen.bytes = 0;
      await work();
      assert.ok(seen.bytes < 64 * 1024, `transferred ${seen.bytes} bytes`);
      assert.ok(seen.statements <= limits.statements, `ran ${seen.statements} statements`);
    };
    await measure({ statements: 7 }, () => metered.beginDomainJob({ id: 'm-1', type: 'speaker-eval', projectId: SNAPSHOT_PROJECT }));
    await measure({ statements: 1 }, () => metered.markDomainJobRunning('m-1'));
    await measure({ statements: 1 }, () => metered.reportDomainJobProgress('m-1', 0.3));
    await measure({ statements: 1 }, () => metered.listInbox());
    await measure({ statements: 1 }, () => metered.markAllInboxRead());
    await measure({ statements: 1 }, () => metered.getJob('m-1'));
    assert.equal(
      (await metered.listJobs()).filter(job => job.result !== null).length,
      3,
      'the public list still returns every retained result',
    );
  });
});

/** `count` finished results at the 8 MiB JSONB-text bound whose numbers all need exponent notation in JavaScript. */
async function insertDenseRows(count: number): Promise<void> {
  for (let index = 1; index <= count; index += 1) {
    await insertJob({
      id: `dense-${index}`,
      finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      rawResult: `[${Array.from({ length: 750_000 }, (_, n) => `${1 + ((n + index) % 9)}e-7`).join(',')}]`,
    });
  }
}

async function insertJob(input: {
  id: string;
  finishedAt: string | null;
  result?: unknown;
  rawResult?: string;
  status?: string;
  progress?: number;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  createdAt?: string;
}): Promise<void> {
  const status = input.status ?? (input.finishedAt === null ? 'running' : 'done');
  await pool.query(
    `INSERT INTO codexia_job_history.job (id, kind, owner_key, project_key, type, status, progress, result, error, error_code, retryable, created_at, updated_at, finished_at)
     VALUES ($1,'domain',$2,$2,'speaker-eval',$3,$4,$5::jsonb,$6,$7,$8,$9,$9,$10)`,
    [
      input.id,
      'a'.repeat(64),
      status,
      input.progress ?? 1,
      input.rawResult ?? JSON.stringify(input.result ?? null),
      input.error ?? null,
      input.errorCode ?? null,
      input.retryable ?? null,
      input.createdAt ?? input.finishedAt ?? new Date().toISOString(),
      input.finishedAt,
    ],
  );
}
