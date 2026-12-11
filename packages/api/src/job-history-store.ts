import { createHash } from 'node:crypto';
import type { ActionResult, ModuleId } from '@codexia/contracts';
import type { WorkerJobLifecycleSnapshot } from '@codexia/module-runtime';
import type { Pool, PoolClient } from 'pg';

const MAX_RETAINED_JOBS = 500;
const MAX_RETAINED_INBOX = 200;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_INBOX_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const JOB_STATUSES = new Set(['queued', 'running', 'done', 'error']);
const MODULES = new Set(['story', 'diagnostics', 'nlp', 'semantic', 'speaker', 'assistant', 'publishing', 'mcp']);
const PUBLIC_JOB_FIELDS = new Set([
  'id',
  'type',
  'status',
  'progress',
  'result',
  'error',
  'errorCode',
  'retryable',
  'createdAt',
  'updatedAt',
  'finishedAt',
]);
const INBOX_FIELDS = new Set(['id', 'kind', 'jobId', 'jobType', 'title', 'body', 'status', 'read', 'userId', 'projectKey', 'createdAt']);

/** Minimal internal metadata emitted by the runtime; request and result data never enter host history. */
export type WorkerJobLifecycle = WorkerJobLifecycleSnapshot;

export type PublicJobStatus = 'queued' | 'running' | 'done' | 'error';

export interface PublicJob {
  id: string;
  type: string;
  status: PublicJobStatus;
  progress: number | null;
  result: unknown | null;
  error: string | null;
  errorCode?: string;
  retryable?: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export type JobEvent = JobStatusEvent | JobProgressEvent;

export interface JobStatusEvent {
  type: 'job-status';
  jobId: string;
  jobType: string;
  status: PublicJobStatus;
  progress: number | null;
  error?: string;
  at: string;
}

export interface JobProgressEvent {
  type: 'job-progress';
  jobId: string;
  jobType: string;
  status: PublicJobStatus;
  progress: number;
  at: string;
}

export interface InboxItem {
  id: string;
  kind: 'job-complete';
  jobId: string;
  jobType: string;
  title: string;
  body: string;
  status: 'done' | 'error';
  read: boolean;
  userId: string | null;
  projectKey: string;
  createdAt: string;
}

interface StoredJob {
  kind: 'worker' | 'domain';
  ownerKey: string;
  projectKey: string;
  job: PublicJob;
}

export class JobHistoryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'JobHistoryError';
  }
}

/** Internal signal: finished rows whose exact size is not known yet, to be measured outside the history lock before admission retries. */
class UnmeasuredRows extends Error {
  constructor(readonly rows: readonly { id: string; finishedAt: string }[]) {
    super('Finished job sizes are not measured yet');
  }
}

const MAX_MEASURE_ROUNDS = 4;

const recordBytes = (entry: StoredJob): number => Buffer.byteLength(JSON.stringify(entry), 'utf8');

/**
 * Exact logical record sizes of finished rows. A finished row never changes, so its size, measured once or known when this
 * process wrote it, stays exact; the SQL measure remains the authority for any row not listed here. Measuring a result of dense
 * exponent-range numbers in SQL takes seconds, so admission must not repeat it for every retained row under the history lock.
 */
class FinishedSizes {
  private static readonly LIMIT = 2048;
  private readonly bytes = new Map<string, number>();
  private staged: [string, number][] = [];

  private static key(id: string, finishedAt: string): string {
    return `${new Date(finishedAt).toISOString()}\n${id}`;
  }

  has(id: string, finishedAt: string): boolean {
    return this.bytes.has(FinishedSizes.key(id, finishedAt));
  }

  remember(id: string, finishedAt: string, bytes: number): void {
    this.set(FinishedSizes.key(id, finishedAt), bytes);
  }

  /** Remember a finished record written in the open transaction once it commits. */
  stage(entry: StoredJob): void {
    if (entry.job.finishedAt !== null) this.staged.push([FinishedSizes.key(entry.job.id, entry.job.finishedAt), recordBytes(entry)]);
  }

  commit(): void {
    for (const [key, bytes] of this.staged) this.set(key, bytes);
    this.staged = [];
  }

  discard(): void {
    this.staged = [];
  }

  /** Forget sizes of rows that are no longer retained. */
  retain(rows: readonly { id: string; finishedAt: string }[]): void {
    const live = new Set(rows.map(row => FinishedSizes.key(row.id, row.finishedAt)));
    for (const key of this.bytes.keys()) if (!live.has(key)) this.bytes.delete(key);
  }

  /** Parallel arrays for the eviction statement: id, finished_at, bytes. */
  arrays(): [string[], string[], number[]] {
    const ids: string[] = [];
    const stamps: string[] = [];
    const sizes: number[] = [];
    for (const [key, bytes] of this.bytes) {
      const split = key.indexOf('\n');
      stamps.push(key.slice(0, split));
      ids.push(key.slice(split + 1));
      sizes.push(bytes);
    }
    return [ids, stamps, sizes];
  }

  private set(key: string, bytes: number): void {
    this.bytes.delete(key);
    this.bytes.set(key, bytes);
    if (this.bytes.size > FinishedSizes.LIMIT) this.bytes.delete(this.bytes.keys().next().value!);
  }
}

/** PostgreSQL handle shared with the API's persistence; the store never owns or closes it. */
export type JobHistoryDatabase = Pick<Pool, 'connect' | 'query'>;

const JOB_HISTORY_LOCK = "hashtext('codexia.job_history')";

/**
 * Logical size = the UTF-8 length of the compact JSON of the retained record, exactly as JSON.stringify writes it (the measure the
 * contract has always used). SQL derives it without transferring the result; the one place PostgreSQL's JSONB text differs from
 * JavaScript, numbers needing exponent notation, is re-measured in compactJsonbBytes and proven equal in the tests.
 *
 * Reservation counted for every unfinished domain job in place of its own record: it is the largest record the job can ever be,
 * so admission alone guarantees the bound. The table CHECK bounds the stored result's JSONB text, and so its compact
 * form, to 8 MiB; the remaining fields of the largest done record (maximum-length IDs, timestamps) add under 1 KiB, and the largest
 * error record (16384 control characters escaped to six bytes each) is under 100 KiB. Both are below 8 MiB + 4096 (tested).
 */
const DOMAIN_RESERVATION_BYTES = MAX_RESULT_BYTES + 4096;
/** Reservation held for every unfinished worker job: its terminal record carries no result and is under 1 KiB at maximum field lengths (tested). */
const WORKER_RESERVATION_BYTES = 4096;

const JOB_COLUMNS = `id, kind, owner_key, project_key, type, status, progress, error, error_code, retryable, created_at, updated_at, finished_at`;
/** A single job is read with its result only once it is final; nothing else ever needs an unfinished job's result. */
const JOB_ROW_SQL = `SELECT ${JOB_COLUMNS}, CASE WHEN finished_at IS NOT NULL THEN result END AS result FROM codexia_job_history.job`;
const JOB_META_SQL = `SELECT ${JOB_COLUMNS}, NULL::jsonb AS result FROM codexia_job_history.job`;
const JOB_LIST_SQL = `SELECT ${JOB_COLUMNS}, result FROM codexia_job_history.job`;
const INBOX_COLUMNS = `id, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at`;

/** Fixed JSON structure of one retained record (keys, braces, commas), measured once with one-byte placeholder values. */
function jsonOverhead(shape: Record<string, unknown>, values: number): number {
  return Buffer.byteLength(JSON.stringify(shape), 'utf8') - values;
}
const JOB_BASE_BYTES = jsonOverhead(
  {
    kind: 0,
    ownerKey: 0,
    projectKey: 0,
    job: { id: 0, type: 0, status: 0, progress: 0, result: 0, error: 0, createdAt: 0, updatedAt: 0, finishedAt: 0 },
  },
  12,
);
const JOB_ERROR_CODE_KEY_BYTES = jsonOverhead({ a: 0, errorCode: 0 }, 2) - jsonOverhead({ a: 0 }, 1);
const JOB_RETRYABLE_KEY_BYTES = jsonOverhead({ a: 0, retryable: 0 }, 2) - jsonOverhead({ a: 0 }, 1);
const INBOX_BASE_BYTES = jsonOverhead(
  { id: 0, kind: 0, jobId: 0, jobType: 0, title: 0, body: 0, status: 0, read: 0, userId: 0, projectKey: 0, createdAt: 0 },
  11,
);
const ISO_TIMESTAMP_BYTES = 26;

const jsonText = (column: string): string => `octet_length(to_jsonb(${column}::text)::text)`;
/**
 * Length of JavaScript's JSON.stringify of a finite double, from PostgreSQL's shortest round-trip text of it (`floatText` is SQL).
 * It re-derives ECMAScript Number::toString from the significant digits (k of them) and the decimal point position n:
 * plain digits for k <= n <= 21, a point for 0 < n <= 21, a leading "0." for -6 < n <= 0, else exponent notation with a sign.
 */
const jsNumberLengthSql = (floatText: string): string => `(SELECT CASE WHEN k = 0 THEN 1 ELSE neg + CASE
      WHEN k <= n AND n <= 21 THEN n
      WHEN 0 < n AND n <= 21 THEN k + 1
      WHEN -6 < n AND n <= 0 THEN 2 - n + k
      ELSE (CASE WHEN k = 1 THEN 1 ELSE k + 1 END) + 2 + length(abs(n - 1)::text) END END
    FROM (SELECT neg, length(d) AS k, ex + length(ip) - lead AS n FROM (
      SELECT neg, ip, ex, rtrim(ltrim(alld, '0'), '0') AS d, length(alld) - length(ltrim(alld, '0')) AS lead FROM (
        SELECT neg, ip, ex, ip || fp AS alld FROM (
          SELECT neg, split_part(split_part(u, 'e', 1), '.', 1) AS ip, split_part(split_part(u, 'e', 1), '.', 2) AS fp,
            coalesce(nullif(split_part(u, 'e', 2), '')::int, 0) AS ex
          FROM (SELECT (left(t, 1) = '-')::int AS neg, ltrim(t, '-') AS u FROM (SELECT lower(${floatText}) AS t) s0) s1
        ) s2
      ) s3
    ) s4) s5)`;

/**
 * Numbers whose JavaScript text differs from JSONB's canonical decimal text: at least 1e21 (22 or more integer digits) and below
 * 1e-6 (six or more zeros after the point). Everything else prints identically. Every value is written by this store from
 * JSON.stringify output, so a stored number's digits are already the shortest round-trip digits and only its layout changes:
 * the JavaScript length follows from the digit count k and the zero count alone, with no float conversion. Tokens are anchored by
 * the separator before them (lookarounds make the regular expression several times slower). Counted repetitions of 100+ make PostgreSQL's regular expression engine ten times slower, so the zero run is open-ended.
 */
const TINY_NUMBER_PATTERN = `'[ [](-?)0\\.(0{6}0*)([1-9][0-9]*)'`;
const HUGE_NUMBER_PATTERN = `'[ [](-?)([1-9][0-9]{21,})(?:[],} ]|$)'`;

/**
 * Compact JSON bytes of a JSONB value as JavaScript's JSON.stringify writes it: the spaced text form minus the space after every
 * structural ':' and ',', with each exponent-range number re-measured in its JavaScript form (mantissa digits, sign, exponent).
 */
const compactJsonbBytes = (column: string): string => `(SELECT octet_length(${column}::text) - regexp_count(v.s, '[:,] ')
    - coalesce((SELECT sum(length(m.g[2]) - (CASE WHEN length(m.g[3]) = 1 THEN 0 ELSE 1 END) - length((length(m.g[2]) + 1)::text))
        FROM regexp_matches(v.s, ${TINY_NUMBER_PATTERN}, 'g') AS m(g)), 0)
    - coalesce((SELECT sum(length(m.g[2]) - (CASE WHEN length(rtrim(m.g[2], '0')) = 1 THEN 1 ELSE length(rtrim(m.g[2], '0')) + 1 END) - 2 - length((length(m.g[2]) - 1)::text))
        FROM regexp_matches(v.s, ${HUGE_NUMBER_PATTERN}, 'g') AS m(g)), 0)
    FROM (SELECT ' ' || regexp_replace(${column}::text, '"(?:[^"\\\\]|\\\\.)*"', '""', 'g') AS s) v)`;

/**
 * Logical size of one retained job: the UTF-8 length of its compact JSON record, derived in SQL without transferring
 * the result. With `exact` false the result is measured by its (never smaller) JSONB text, a cheap upper bound.
 */
export function jobBytesSql(row: string, exact: boolean): string {
  const result = exact ? compactJsonbBytes(`${row}.result`) : `octet_length(${row}.result::text)`;
  return `(${JOB_BASE_BYTES}
    + ${jsonText(`${row}.kind`)} + ${jsonText(`${row}.owner_key`)} + ${jsonText(`${row}.project_key`)}
    + ${jsonText(`${row}.id`)} + ${jsonText(`${row}.type`)} + ${jsonText(`${row}.status`)}
    + CASE WHEN ${row}.progress IS NULL THEN 4 ELSE ${jsNumberLengthSql(`${row}.progress::text`)} END
    + CASE WHEN ${row}.result IS NULL THEN 4 ELSE ${result} END
    + CASE WHEN ${row}.error IS NULL THEN 4 ELSE ${jsonText(`${row}.error`)} END
    + CASE WHEN ${row}.error_code IS NULL THEN 0 ELSE ${JOB_ERROR_CODE_KEY_BYTES} + ${jsonText(`${row}.error_code`)} END
    + CASE WHEN ${row}.retryable IS NULL THEN 0 ELSE ${JOB_RETRYABLE_KEY_BYTES} + CASE WHEN ${row}.retryable THEN 4 ELSE 5 END END
    + ${2 * ISO_TIMESTAMP_BYTES} + CASE WHEN ${row}.finished_at IS NULL THEN 4 ELSE ${ISO_TIMESTAMP_BYTES} END)::bigint`;
}

function inboxBytesSql(row: string): string {
  return `(${INBOX_BASE_BYTES}
    + ${jsonText(`${row}.id`)} + ${jsonText(`${row}.kind`)} + ${jsonText(`${row}.job_id`)} + ${jsonText(`${row}.job_type`)}
    + ${jsonText(`${row}.title`)} + ${jsonText(`${row}.body`)} + ${jsonText(`${row}.status`)}
    + CASE WHEN ${row}.read THEN 4 ELSE 5 END
    + CASE WHEN ${row}.user_id IS NULL THEN 4 ELSE ${jsonText(`${row}.user_id`)} END
    + ${jsonText(`${row}.project_key`)} + ${ISO_TIMESTAMP_BYTES})::bigint`;
}

const jobReservationSql = (row: string): string =>
  `CASE WHEN ${row}.finished_at IS NULL THEN (CASE WHEN ${row}.kind = 'domain' THEN ${DOMAIN_RESERVATION_BYTES} ELSE ${WORKER_RESERVATION_BYTES} END) ELSE 0 END`;

/**
 * An unfinished job is counted at its reservation alone: its terminal record is the largest record it can ever be (the running and
 * progress records are far smaller, tested), so no later transition can raise the counted total, and a record fits for good once
 * admitted. A finished job is counted at its record size. Each record adds one separator byte.
 */
const countedBytesSql = (row: string, finishedBytes: string): string =>
  `(CASE WHEN ${row}.finished_at IS NULL THEN ${jobReservationSql(row)} ELSE ${finishedBytes} END + 1)`;

/** Cheap admission probe: row count and an upper bound of the counted logical size. */
const JOB_ADMISSION_PROBE_SQL = `
  SELECT count(*)::int AS n, coalesce(sum(${countedBytesSql('j', jobBytesSql('j', false))}), 0)::float8 AS total
  FROM codexia_job_history.job j`;

/**
 * Evict the oldest finished jobs, by (finished_at, id), until the new record and every reservation fit in the count and
 * logical-size bounds. Unfinished jobs are never candidates. $1 = the new record's counted bytes; $2..$4 = the exact record
 * sizes already known for finished rows (id, finished_at, bytes), used instead of measuring those rows again.
 */
const JOB_EVICT_SQL = `
  WITH sized AS (
    SELECT j.id, j.finished_at, ${countedBytesSql('j', `coalesce(k.bytes, ${jobBytesSql('j', true)})`)} AS cost
    FROM codexia_job_history.job j
    LEFT JOIN unnest($2::text[], $3::timestamptz[], $4::bigint[]) AS k(id, finished_at, bytes)
      ON k.id = j.id AND k.finished_at = date_trunc('milliseconds', j.finished_at)
  ), totals AS (
    SELECT count(*) + 1 AS n, coalesce(sum(cost), 0) + $1::bigint AS total FROM sized
  ), ranked AS (
    SELECT id, cost,
      coalesce(sum(cost) OVER w, 0) AS before_cost,
      row_number() OVER (ORDER BY finished_at, id COLLATE "C") - 1 AS before_n
    FROM sized WHERE finished_at IS NOT NULL
    WINDOW w AS (ORDER BY finished_at, id COLLATE "C" ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
  ), doomed AS (
    SELECT r.id, r.cost FROM ranked r, totals t WHERE t.total - r.before_cost > ${MAX_STATE_BYTES} OR t.n - r.before_n > ${MAX_RETAINED_JOBS}
  ), gone AS (
    DELETE FROM codexia_job_history.job USING doomed WHERE job.id = doomed.id RETURNING job.id
  )
  SELECT ((SELECT total FROM totals) - coalesce((SELECT sum(cost) FROM doomed), 0))::float8 AS total,
         ((SELECT n FROM totals) - (SELECT count(*) FROM doomed))::int AS n`;

/** Evict the oldest notifications, by (created_at, id), beyond the notification count and logical-size bounds. $1 = protected new ID. */
const INBOX_EVICT_SQL = `
  WITH sized AS (
    SELECT i.id, i.created_at, ${inboxBytesSql('i')} + 1 AS cost FROM codexia_job_history.inbox i
  ), totals AS (
    SELECT count(*) AS n, coalesce(sum(cost), 0) AS total FROM sized
  ), ranked AS (
    SELECT id, coalesce(sum(cost) OVER w, 0) AS before_cost, row_number() OVER (ORDER BY created_at, id COLLATE "C") - 1 AS before_n
    FROM sized WHERE id <> $1
    WINDOW w AS (ORDER BY created_at, id COLLATE "C" ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
  )
  DELETE FROM codexia_job_history.inbox USING ranked, totals
  WHERE inbox.id = ranked.id AND (totals.total - ranked.before_cost > ${MAX_INBOX_BYTES} OR totals.n - ranked.before_n > ${MAX_RETAINED_INBOX})`;

const NEXT_UPDATED_AT_SQL = `GREATEST(date_trunc('milliseconds', statement_timestamp()), updated_at + interval '1 millisecond')`;

/** Durable owner-host history for real module-runtime jobs. Construction performs no I/O. */
export class JobHistoryStore {
  private serial = Promise.resolve();
  private measuring = Promise.resolve();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly sizes = new FinishedSizes();

  constructor(private readonly database: JobHistoryDatabase) {}

  async record(lifecycle: WorkerJobLifecycle): Promise<JobEvent> {
    return this.exclusive(async client => {
      const normalized = normalizeLifecycle(lifecycle);
      const ownerKey = hash('owner');
      const projectKey = projectKeyFor(normalized.projectId);
      const job = publicJob(normalized);
      const current = await findJob(client, job.id, JOB_ROW_SQL);
      if (current && current.kind !== 'worker') {
        throw new JobHistoryError('job_identity_conflict', 'A worker lifecycle ID cannot replace a different host job record');
      }
      if (current && (current.ownerKey !== ownerKey || current.projectKey !== projectKey || current.job.type !== job.type)) {
        throw new JobHistoryError('job_identity_conflict', 'A worker job ID was reused for another owner, project, or task');
      }
      if (current && isFinalStatus(current.job.status)) {
        if (!sameJson(current.job, job)) {
          throw new JobHistoryError('job_lifecycle_conflict', 'A terminal worker job lifecycle cannot be changed');
        }
        return jobEvent(current.job);
      }
      if (current && !canAdvance(current.job.status, job.status)) {
        throw new JobHistoryError('job_lifecycle_conflict', 'Worker job lifecycle moved backwards');
      }
      if (current && Date.parse(job.updatedAt) < Date.parse(current.job.updatedAt)) {
        throw new JobHistoryError('job_lifecycle_conflict', 'Worker job lifecycle timestamp moved backwards');
      }
      if (current) {
        // The unfinished job's reservation already covers this terminal record, so an accepted job never needs capacity.
        await client.query(
          `UPDATE codexia_job_history.job SET status=$2, progress=$3, result=$4::jsonb, error=$5, error_code=$6, retryable=$7,
             updated_at=$8, finished_at=$9 WHERE id=$1`,
          [job.id, job.status, job.progress, JSON.stringify(job.result), job.error, null, null, job.updatedAt, job.finishedAt],
        );
        this.sizes.stage({ kind: 'worker', ownerKey, projectKey, job });
      } else {
        await admitJob(client, { kind: 'worker', ownerKey, projectKey, job }, this.sizes);
      }
      if (isTerminal(normalized.state) && current?.job.finishedAt == null) await addInboxItem(client, job, ownerKey, projectKey);
      return jobEvent(job);
    });
  }

  /** Register a source domain task before invoking its action. No action input is retained. */
  async beginDomainJob(input: { id: string; type: string; projectId: string }): Promise<JobEvent> {
    return this.exclusive(async client => {
      const id = boundedText(input.id, 1, 128, /^[A-Za-z0-9_-]+$/u, 'job ID');
      const type = boundedText(input.type, 1, 64, /^[a-z][a-z0-9-]*$/u, 'domain job type');
      if (!isProjectId(input.projectId)) throw new JobHistoryError('job_identity_invalid', 'Domain job project identity is invalid');
      const ownerKey = hash('owner');
      const projectKey = projectKeyFor(input.projectId);
      const existing = await findJob(client, id, JOB_META_SQL);
      if (existing) {
        if (
          existing.kind !== 'domain' ||
          existing.ownerKey !== ownerKey ||
          existing.projectKey !== projectKey ||
          existing.job.type !== type
        ) {
          throw new JobHistoryError('job_identity_conflict', 'A domain job ID was reused for another owner, project, or task');
        }
        return jobEvent(existing.job);
      }
      const now = new Date().toISOString();
      const job: PublicJob = {
        id,
        type,
        status: 'queued',
        progress: 0,
        result: null,
        error: null,
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
      };
      await admitJob(client, { kind: 'domain', ownerKey, projectKey, job }, this.sizes);
      return jobEvent(job);
    });
  }

  async markDomainJobRunning(id: string): Promise<JobEvent> {
    return this.write(async database => {
      const started = await database.query<JobRow>(
        `UPDATE codexia_job_history.job SET status='running', updated_at=${NEXT_UPDATED_AT_SQL}
         WHERE id=$1 AND kind='domain' AND status='queued' RETURNING ${JOB_COLUMNS}, NULL::jsonb AS result`,
        [id],
      );
      if (started.rows[0]) return jobEvent(decodeJobRow(started.rows[0]).job);
      const current = await findJob(database, id, JOB_META_SQL);
      if (!current || current.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
      if (current.job.status === 'running') return jobEvent(current.job);
      throw new JobHistoryError('job_lifecycle_conflict', 'A finished domain job cannot start again');
    });
  }

  /** Store the source-compatible 0..1 progress hint and return its SSE event. */
  async reportDomainJobProgress(id: string, progress: number): Promise<JobProgressEvent | null> {
    if (!Number.isFinite(progress)) throw new JobHistoryError('job_progress_invalid', 'Job progress must be a finite number');
    const boundedProgress = Math.max(0, Math.min(1, progress));
    return this.write(async database => {
      // One row-level statement: the unfinished job's reservation already covers the longer progress text.
      const updated = await database.query<JobRow>(
        `UPDATE codexia_job_history.job SET progress=$2, updated_at=${NEXT_UPDATED_AT_SQL}
         WHERE id=$1 AND kind='domain' AND status='running' AND progress IS DISTINCT FROM $2
         RETURNING ${JOB_COLUMNS}, NULL::jsonb AS result`,
        [id, boundedProgress],
      );
      if (updated.rows[0]) {
        const job = decodeJobRow(updated.rows[0]).job;
        return {
          type: 'job-progress' as const,
          jobId: job.id,
          jobType: job.type,
          status: job.status,
          progress: boundedProgress,
          at: job.updatedAt,
        };
      }
      const current = await findJob(database, id, JOB_META_SQL);
      if (!current || current.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
      if (current.job.status !== 'running')
        throw new JobHistoryError('job_lifecycle_conflict', 'Only a running domain job can report progress');
      return null;
    });
  }

  /** Retain the exact final ActionResult data or machine error for an owner-visible domain job. */
  async finishDomainJob(id: string, result: ActionResult): Promise<JobEvent> {
    return this.exclusive(async client => {
      // FOR UPDATE: progress and running updates are lock-free single statements, so the finish holds the row from read to commit.
      const current = await findJob(client, id, JOB_ROW_SQL, true);
      if (!current || current.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
      if (isFinalStatus(current.job.status)) {
        const expected = domainResultJob(current.job, result);
        if (!sameJson(expected, current.job))
          throw new JobHistoryError('job_lifecycle_conflict', 'A terminal domain job result cannot be changed');
        return jobEvent(current.job);
      }
      if (current.job.status !== 'queued' && current.job.status !== 'running')
        throw new JobHistoryError('job_lifecycle_conflict', 'Domain job state cannot finish');
      const completed = domainResultJob(current.job, result);
      completed.updatedAt = nextTimestamp(current.job.updatedAt);
      completed.finishedAt = completed.updatedAt;
      // The reservation made at registration covers this record, so a registered job's end is never refused for capacity.
      await client.query(
        `UPDATE codexia_job_history.job SET status=$2, progress=$3, result=$4::jsonb, error=$5, error_code=$6, retryable=$7,
           updated_at=$8, finished_at=$9 WHERE id=$1`,
        [
          id,
          completed.status,
          completed.progress,
          JSON.stringify(completed.result),
          completed.error,
          completed.errorCode ?? null,
          completed.retryable ?? null,
          completed.updatedAt,
          completed.finishedAt,
        ],
      );
      this.sizes.stage({ kind: 'domain', ownerKey: current.ownerKey, projectKey: current.projectKey, job: completed });
      await addInboxItem(client, completed, current.ownerKey, current.projectKey);
      return jobEvent(completed);
    });
  }

  async listJobs(): Promise<PublicJob[]> {
    return this.read(async database => {
      const rows = await database.query<JobRow>(`${JOB_LIST_SQL} ORDER BY created_at DESC, id COLLATE "C" DESC`);
      return rows.rows.map(row => decodeJobRow(row).job);
    });
  }

  async getJob(id: string): Promise<PublicJob | undefined> {
    return this.read(async database => (await findJob(database, id, JOB_ROW_SQL))?.job);
  }

  async listInbox(options: { unreadOnly?: boolean } = {}): Promise<{ items: InboxItem[]; unreadCount: number }> {
    return this.read(async database => {
      const rows = await database.query<InboxRow & { unread: number }>(
        `SELECT ${INBOX_COLUMNS}, (count(*) FILTER (WHERE NOT read) OVER ())::int AS unread
         FROM codexia_job_history.inbox ${options.unreadOnly ? 'WHERE NOT read' : ''} ORDER BY created_at DESC, id COLLATE "C" DESC`,
      );
      return { items: rows.rows.map(decodeInboxRow), unreadCount: rows.rows[0]?.unread ?? 0 };
    });
  }

  async markInboxRead(id: string): Promise<InboxItem | undefined> {
    return this.write(async database => {
      const row = await database.query<InboxRow>(`UPDATE codexia_job_history.inbox SET read=true WHERE id=$1 RETURNING ${INBOX_COLUMNS}`, [
        id,
      ]);
      return row.rows[0] ? decodeInboxRow(row.rows[0]) : undefined;
    });
  }

  async markAllInboxRead(): Promise<number> {
    return this.write(
      async database => (await database.query(`UPDATE codexia_job_history.inbox SET read=true WHERE NOT read`)).rowCount ?? 0,
    );
  }

  /** Wait for every operation the store has accepted, including a measurement or retry still running outside the serial queue. */
  async flush(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /**
   * Startup only: a restart cannot resume live work, so unfinished jobs converge to the interrupted state. The exact size of every
   * retained finished record is then measured once, so no later admission, whose caller may be a worker lifecycle listener with a
   * short deadline, has to measure a retained row.
   */
  async recoverInterrupted(): Promise<number> {
    const recovered = await this.recover();
    const finished = await this.read(database =>
      database.query<{ id: string; finished_at: Date }>(
        'SELECT id, finished_at FROM codexia_job_history.job WHERE finished_at IS NOT NULL',
      ),
    );
    await this.measure(finished.rows.map(row => ({ id: row.id, finishedAt: row.finished_at.toISOString() })));
    return recovered;
  }

  private async recover(): Promise<number> {
    return this.exclusive(async client => {
      // A read-only startup (preflight) must stay writable-free when nothing is unfinished, so probe before updating.
      const unfinished = await client.query(`SELECT 1 FROM codexia_job_history.job WHERE finished_at IS NULL LIMIT 1`);
      if (unfinished.rows.length === 0) return 0;
      const orphaned = await client.query(
        `UPDATE codexia_job_history.job SET status='error', error='worker_interrupted', error_code='worker_interrupted', retryable=true,
           updated_at=${NEXT_UPDATED_AT_SQL}, finished_at=${NEXT_UPDATED_AT_SQL}
         WHERE finished_at IS NULL`,
      );
      return orphaned.rowCount ?? 0;
    });
  }

  /**
   * A mutation that changes retention, reservations or notifications: one transaction serialized in the database, committed before
   * the caller publishes. An admission that must evict first needs the exact size of every finished row. Rows of unknown size are
   * measured one statement each, outside both the history lock and this store's serial queue, so neither one slow measurement nor
   * their sum can exceed the statement budget or hold up a competing result commit; the transaction then runs again from known
   * sizes. A row that finishes elsewhere meanwhile is measured the same way, never inside the lock; after a few rounds the
   * admission is refused as unavailable rather than measuring under the lock.
   */
  private exclusive<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.track(this.exclusiveAttempts(work));
  }

  private async exclusiveAttempts<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      let client: PoolClient;
      try {
        client = await this.database.connect();
      } catch {
        throw new JobHistoryError('job_history_unavailable', 'Host job history database is unavailable');
      }
      try {
        await client.query(`BEGIN; SELECT pg_advisory_xact_lock(${JOB_HISTORY_LOCK})`);
        const result = await work(client);
        await client.query('COMMIT');
        this.sizes.commit();
        return result;
      } catch (error) {
        this.sizes.discard();
        await client.query('ROLLBACK').catch(() => undefined);
        if (error instanceof JobHistoryError || error instanceof UnmeasuredRows) throw error;
        throw new JobHistoryError('job_history_unavailable', 'Host job history database write failed');
      } finally {
        client.release();
      }
    };
    for (let round = 0; ; round += 1) {
      const result = this.serial.then(run);
      this.serial = result.then(
        () => undefined,
        () => undefined,
      );
      try {
        return await result;
      } catch (error) {
        if (!(error instanceof UnmeasuredRows)) throw error;
        if (round >= MAX_MEASURE_ROUNDS) {
          throw new JobHistoryError('job_history_unavailable', 'Host job history sizes could not be measured');
        }
        await this.measure(error.rows);
      }
    }
  }

  /**
   * Measure rows one statement at a time, one measurement at a time per store: concurrent admissions that need the same rows share
   * the work (a row measured while waiting is skipped) and never hold more than one pool connection for it.
   */
  private measure(rows: readonly { id: string; finishedAt: string }[]): Promise<void> {
    const done = this.measuring.then(() =>
      this.read(async database => {
        for (const row of rows) {
          if (this.sizes.has(row.id, row.finishedAt)) continue;
          const measured = await database.query<{ bytes: string }>(
            `SELECT ${jobBytesSql('j', true)} AS bytes FROM codexia_job_history.job j
             WHERE j.id=$1 AND date_trunc('milliseconds', j.finished_at)=$2`,
            [row.id, row.finishedAt],
          );
          if (measured.rows[0]) this.sizes.remember(row.id, row.finishedAt, Number(measured.rows[0].bytes));
        }
      }),
    );
    this.measuring = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.inflight.add(operation);
    const settled = () => this.inflight.delete(operation);
    operation.then(settled, settled);
    return operation;
  }

  /** Single-statement reads: one consistent snapshot, no transaction, no lock, and only the rows and columns the contract returns. */
  private read<T>(work: (database: JobHistoryDatabase) => Promise<T>): Promise<T> {
    return this.track(
      (async () => {
        try {
          return await work(this.database);
        } catch (error) {
          if (error instanceof JobHistoryError) throw error;
          throw new JobHistoryError('job_history_unavailable', 'Host job history database is unavailable');
        }
      })(),
    );
  }

  /** Row-level updates that change neither retention nor reservations; each is one atomic statement. */
  private async write<T>(work: (database: JobHistoryDatabase) => Promise<T>): Promise<T> {
    return this.read(work);
  }
}

/** `lock` takes the row lock so a lock-free progress or running update cannot commit between this read and the caller's write. */
async function findJob(database: Pick<PoolClient, 'query'>, id: string, select: string, lock = false): Promise<StoredJob | undefined> {
  const row = await database.query<JobRow>(`${select} WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return row.rows[0] ? decodeJobRow(row.rows[0]) : undefined;
}

/**
 * Insert a new job after making room: finished jobs are evicted oldest first until the record and every unfinished job's
 * reserved terminal record fit. Admission fails, leaving every row unchanged, only when unfinished work alone would not fit.
 */
async function admitJob(client: PoolClient, entry: StoredJob, sizes: FinishedSizes): Promise<void> {
  const reserve = entry.kind === 'domain' ? DOMAIN_RESERVATION_BYTES : WORKER_RESERVATION_BYTES;
  const counted = (isFinalStatus(entry.job.status) ? recordBytes(entry) : reserve) + 1;
  const probe = (await client.query<{ n: number; total: number }>(JOB_ADMISSION_PROBE_SQL)).rows[0]!;
  if (probe.n + 1 > MAX_RETAINED_JOBS || probe.total + counted > MAX_STATE_BYTES) {
    const finished = await client.query<{ id: string; finished_at: Date }>(
      'SELECT id, finished_at FROM codexia_job_history.job WHERE finished_at IS NOT NULL',
    );
    const retained = finished.rows.map(row => ({ id: row.id, finishedAt: row.finished_at.toISOString() }));
    sizes.retain(retained);
    const unknown = retained.filter(row => !sizes.has(row.id, row.finishedAt));
    if (unknown.length > 0) throw new UnmeasuredRows(unknown);
    const left = (await client.query<{ n: number; total: number }>(JOB_EVICT_SQL, [counted, ...sizes.arrays()])).rows[0]!;
    if (left.n > MAX_RETAINED_JOBS || left.total > MAX_STATE_BYTES) {
      throw new JobHistoryError('job_history_full', 'Host job history cannot retain another job beside unfinished work');
    }
  }
  const { job } = entry;
  sizes.stage(entry);
  await client.query(
    `INSERT INTO codexia_job_history.job
       (id, kind, owner_key, project_key, type, status, progress, result, error, error_code, retryable, created_at, updated_at, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14)`,
    [
      job.id,
      entry.kind,
      entry.ownerKey,
      entry.projectKey,
      job.type,
      job.status,
      job.progress,
      JSON.stringify(job.result),
      job.error,
      job.errorCode ?? null,
      job.retryable ?? null,
      job.createdAt,
      job.updatedAt,
      job.finishedAt,
    ],
  );
}

/** Replace the unread notification of the same task and project, add this one, then trim to the independent notification budget. */
async function addInboxItem(client: PoolClient, job: PublicJob, ownerKey: string, projectKey: string): Promise<void> {
  if (job.status !== 'done' && job.status !== 'error') return;
  await client.query(`DELETE FROM codexia_job_history.inbox WHERE NOT read AND job_type=$1 AND project_key=$2`, [job.type, projectKey]);
  const id = `job-${hash(`${ownerKey}\0${projectKey}\0${job.id}`).slice(0, 40)}`;
  const failure = job.status === 'error';
  await client.query(
    `INSERT INTO codexia_job_history.inbox
       (id, position, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at)
     VALUES ($1,0,'job-complete',$2,$3,$4,$5,$6,false,'owner',$7,$8)
     ON CONFLICT (id) DO UPDATE SET job_id=EXCLUDED.job_id, job_type=EXCLUDED.job_type, title=EXCLUDED.title, body=EXCLUDED.body,
       status=EXCLUDED.status, read=EXCLUDED.read, user_id=EXCLUDED.user_id, project_key=EXCLUDED.project_key, created_at=EXCLUDED.created_at`,
    [
      id,
      job.id,
      job.type,
      `${job.type} ${failure ? 'failed' : 'completed'}`,
      failure ? `The job failed (${job.error ?? 'job_failed'}).` : 'The job completed.',
      job.status,
      projectKey,
      job.finishedAt ?? job.updatedAt,
    ],
  );
  await client.query(INBOX_EVICT_SQL, [id]);
}

interface JobRow {
  id: string;
  kind: string;
  owner_key: string;
  project_key: string;
  type: string;
  status: string;
  progress: number | null;
  result: unknown;
  error: string | null;
  error_code: string | null;
  retryable: boolean | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

interface InboxRow {
  id: string;
  kind: string;
  job_id: string;
  job_type: string;
  title: string;
  body: string;
  status: string;
  read: boolean;
  user_id: string | null;
  project_key: string;
  created_at: Date;
}

function decodeJobRow(row: JobRow): StoredJob {
  if (row.kind !== 'worker' && row.kind !== 'domain') historyCorrupt();
  const job = normalizePublicJob({
    id: row.id,
    type: row.type,
    status: row.status,
    progress: row.progress,
    result: row.result,
    error: row.error,
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    ...(row.retryable === null ? {} : { retryable: row.retryable }),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  });
  return { kind: row.kind, ownerKey: row.owner_key, projectKey: row.project_key, job };
}

function decodeInboxRow(row: InboxRow): InboxItem {
  return normalizeInboxItem({
    id: row.id,
    kind: row.kind,
    jobId: row.job_id,
    jobType: row.job_type,
    title: row.title,
    body: row.body,
    status: row.status,
    read: row.read,
    userId: row.user_id,
    projectKey: row.project_key,
    createdAt: row.created_at.toISOString(),
  });
}

function normalizeLifecycle(value: unknown): WorkerJobLifecycle & { projectId: string } {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      new Set(['jobId', 'module', 'task', 'snapshot', 'state', 'createdAt', 'updatedAt', 'startedAt', 'finishedAt', 'errorCode']),
    )
  ) {
    throw new JobHistoryError('job_event_invalid', 'Worker lifecycle metadata is invalid');
  }
  const jobId = boundedText(value.jobId, 1, 128, /^[A-Za-z0-9_-]+$/u, 'job ID');
  const module = boundedText(value.module, 1, 32, /^[a-z][a-z0-9-]*$/u, 'module') as ModuleId;
  if (!MODULES.has(module)) throw new JobHistoryError('job_event_invalid', 'Worker module is invalid');
  const task = boundedText(value.task, 1, 128, /^[A-Za-z0-9._:-]+$/u, 'task');
  const snapshot = value.snapshot;
  if (
    !isRecord(snapshot) ||
    !isProjectId(snapshot.projectId) ||
    !Number.isSafeInteger(snapshot.projectVersion) ||
    (snapshot.projectVersion as number) < 0
  )
    throw new JobHistoryError('job_event_invalid', 'Worker snapshot identity is invalid');
  const projectId = snapshot.projectId;
  if (
    value.state !== 'queued' &&
    value.state !== 'running' &&
    value.state !== 'succeeded' &&
    value.state !== 'failed' &&
    value.state !== 'cancelled'
  ) {
    throw new JobHistoryError('job_event_invalid', 'Worker state is invalid');
  }
  const createdAt = timestamp(value.createdAt, 'createdAt');
  const updatedAt = timestamp(value.updatedAt, 'updatedAt');
  const startedAt = value.startedAt === null ? null : timestamp(value.startedAt, 'startedAt');
  const finishedAt = value.finishedAt === null ? null : timestamp(value.finishedAt, 'finishedAt');
  const errorCode = value.errorCode === undefined ? undefined : boundedText(value.errorCode, 1, 128, /^[A-Za-z0-9_.-]+$/u, 'error code');
  const normalizedSnapshot = snapshot as unknown as WorkerJobLifecycle['snapshot'];
  return {
    jobId,
    module,
    task,
    snapshot: normalizedSnapshot,
    state: value.state,
    createdAt,
    updatedAt,
    startedAt,
    finishedAt,
    ...(errorCode ? { errorCode } : {}),
    projectId,
  };
}

function publicJob(event: ReturnType<typeof normalizeLifecycle>): PublicJob {
  const status: PublicJobStatus =
    event.state === 'succeeded' ? 'done' : event.state === 'failed' || event.state === 'cancelled' ? 'error' : event.state;
  const terminal = isTerminal(event.state);
  return {
    id: event.jobId,
    type: `${event.module}.${event.task}`,
    status,
    progress: null,
    result: null,
    error: status === 'error' ? (event.errorCode ?? (event.state === 'cancelled' ? 'job_cancelled' : 'job_failed')) : null,
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
    finishedAt: terminal ? (event.finishedAt ?? event.updatedAt) : null,
  };
}

function domainResultJob(current: PublicJob, result: ActionResult): PublicJob {
  const next: PublicJob = { ...current };
  delete next.errorCode;
  delete next.retryable;
  if (result.ok) {
    next.status = 'done';
    next.progress = 1;
    next.result = boundedJson(result.data);
    next.error = null;
    return next;
  }
  next.status = 'error';
  next.result = null;
  next.error = boundedString(result.error.message, 0, 16_384, 'domain job error');
  next.errorCode = boundedText(result.error.code, 1, 128, /^[A-Za-z0-9_.-]+$/u, 'domain job error code');
  next.retryable = result.error.retryable;
  return next;
}

function jobEvent(job: PublicJob): JobStatusEvent {
  return {
    type: 'job-status',
    jobId: job.id,
    jobType: job.type,
    status: job.status,
    progress: job.progress,
    ...(job.error ? { error: job.error } : {}),
    at: job.updatedAt,
  };
}

function normalizePublicJob(value: Record<string, unknown>): PublicJob {
  if (
    typeof value.status !== 'string' ||
    !JOB_STATUSES.has(value.status) ||
    (value.progress !== null &&
      (typeof value.progress !== 'number' || !Number.isFinite(value.progress) || value.progress < 0 || value.progress > 1)) ||
    (value.error !== null && (typeof value.error !== 'string' || value.error.length > 16_384)) ||
    (value.errorCode !== undefined && (typeof value.errorCode !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/u.test(value.errorCode))) ||
    (value.retryable !== undefined && typeof value.retryable !== 'boolean')
  )
    historyCorrupt();
  const status = value.status as PublicJobStatus;
  if ((status === 'done' || status === 'error') !== (value.finishedAt !== null)) historyCorrupt();
  return {
    id: boundedText(value.id, 1, 128, /^[A-Za-z0-9_-]+$/u, 'job ID'),
    type: boundedText(value.type, 1, 160, /^[A-Za-z0-9._:-]+$/u, 'job type'),
    status,
    progress: value.progress as number | null,
    result: boundedJson(value.result),
    error: value.error as string | null,
    ...(typeof value.errorCode === 'string' ? { errorCode: value.errorCode } : {}),
    ...(typeof value.retryable === 'boolean' ? { retryable: value.retryable } : {}),
    createdAt: timestamp(value.createdAt, 'createdAt'),
    updatedAt: timestamp(value.updatedAt, 'updatedAt'),
    finishedAt: value.finishedAt === null ? null : timestamp(value.finishedAt, 'finishedAt'),
  };
}

function normalizeInboxItem(value: unknown): InboxItem {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, INBOX_FIELDS) ||
    value.kind !== 'job-complete' ||
    (value.status !== 'done' && value.status !== 'error') ||
    typeof value.read !== 'boolean' ||
    (value.userId !== null && value.userId !== 'owner') ||
    typeof value.projectKey !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.projectKey)
  )
    historyCorrupt();
  const status = value.status;
  const jobType = boundedText(value.jobType, 1, 160, /^[A-Za-z0-9._:-]+$/u, 'job type');
  return {
    id: boundedText(value.id, 1, 64, /^[A-Za-z0-9_-]+$/u, 'inbox ID'),
    kind: 'job-complete',
    jobId: boundedText(value.jobId, 1, 128, /^[A-Za-z0-9_-]+$/u, 'job ID'),
    jobType,
    title: boundedText(value.title, 1, 4_096, isValidInboxText, 'inbox title'),
    body: boundedText(value.body, 0, 16_384, isValidInboxText, 'inbox body'),
    status,
    read: value.read,
    userId: value.userId as string | null,
    projectKey: value.projectKey,
    createdAt: timestamp(value.createdAt, 'inbox createdAt'),
  };
}

function isFinalStatus(status: PublicJobStatus): boolean {
  return status === 'done' || status === 'error';
}

function canAdvance(current: PublicJobStatus, next: PublicJobStatus): boolean {
  if (current === next) return true;
  if (current === 'queued') return next === 'running' || next === 'done' || next === 'error';
  if (current === 'running') return next === 'done' || next === 'error';
  return false;
}

function isTerminal(state: WorkerJobLifecycle['state']): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

function timestamp(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length > 40 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  ) {
    throw new JobHistoryError('job_event_invalid', `Job ${field} timestamp is invalid`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new JobHistoryError('job_event_invalid', `Job ${field} timestamp is invalid`);
  return parsed.toISOString();
}

function nextTimestamp(previous: string): string {
  const now = Date.now();
  const prior = Date.parse(previous);
  return new Date(Math.max(now, Number.isFinite(prior) ? prior + 1 : now)).toISOString();
}

function boundedText(value: unknown, min: number, max: number, pattern: RegExp | ((value: string) => boolean), field: string): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new JobHistoryError('job_event_invalid', `Job ${field} is invalid`);
  }
  const valid = pattern instanceof RegExp ? pattern.test(value) : pattern(value);
  if (!valid) throw new JobHistoryError('job_event_invalid', `Job ${field} is invalid`);
  return value;
}

function isValidInboxText(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) return false;
  }
  return true;
}

function boundedString(value: unknown, min: number, max: number, field: string): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new JobHistoryError('legacy_job_invalid', `Legacy ${field} is invalid`);
  }
  return value;
}

function boundedJson(value: unknown): unknown {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    historyCorrupt();
  }
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > MAX_RESULT_BYTES) historyCorrupt();
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded) as unknown;
  } catch {
    historyCorrupt();
  }
  // The table CHECK measures octet_length(result::text), which is the spaced JSONB text form.
  if (jsonbTextBytes(parsed) > MAX_RESULT_BYTES) historyCorrupt();
  return parsed;
}

/** Byte length of the value in PostgreSQL's JSONB text form (a space follows every structural ':' and ','). */
function jsonbTextBytes(value: unknown): number {
  const compact = Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8');
  const separators = (node: unknown): number => {
    if (Array.isArray(node)) return Math.max(0, node.length - 1) + node.reduce<number>((sum, item) => sum + separators(item), 0);
    if (isRecord(node)) {
      const values = Object.values(node);
      return values.length * 2 - (values.length > 0 ? 1 : 0) + values.reduce<number>((sum, item) => sum + separators(item), 0);
    }
    return 0;
  };
  return compact + separators(value);
}

/** Key-order independent structural equality: JSONB does not preserve object key order. */
function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function isProjectId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/u.test(value);
}

function projectKeyFor(projectId: string): string {
  return hash(`postgres-project\0${projectId}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && fields.has(key));
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function historyCorrupt(): never {
  throw new JobHistoryError('job_history_corrupt', 'Host job history contains invalid metadata');
}
