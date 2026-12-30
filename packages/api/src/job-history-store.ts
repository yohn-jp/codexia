import { createHash } from 'node:crypto';
import type { ActionResult, ModuleId } from '@codexia/contracts';
import type { WorkerJobLifecycleSnapshot } from '@codexia/module-runtime';
import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool, PoolClient } from 'pg';

import { readQueryAsset } from './query-assets.js';

const SQL_RECORD_UPDATE_JOB = readQueryAsset('job-history-store/record-update-job');
const SQL_MARK_ALL_INBOX_READ_UPDATE_INBOX = readQueryAsset('job-history-store/mark-all-inbox-read-update-inbox');
const SQL_RECOVER_INTERRUPTED_UPDATE_JOB = readQueryAsset('job-history-store/recover-interrupted-update-job');
const SQL_ADMIT_JOB_INSERT_JOB = readQueryAsset('job-history-store/admit-job-insert-job');
const SQL_ADD_INBOX_ITEM_DELETE_INBOX = readQueryAsset('job-history-store/add-inbox-item-delete-inbox');
const SQL_ADD_INBOX_ITEM_INSERT_INBOX = readQueryAsset('job-history-store/add-inbox-item-insert-inbox');
const SQL_GET_JOB = readQueryAsset('job-history-store/get-job');
const SQL_GET_JOB_METADATA = readQueryAsset('job-history-store/get-job-metadata');
const SQL_LOCK_JOB_FOR_FINISH = readQueryAsset('job-history-store/lock-job-for-finish');
const SQL_LIST_JOBS = readQueryAsset('job-history-store/list-jobs');
const SQL_LIST_INBOX = readQueryAsset('job-history-store/list-inbox');
const SQL_LIST_UNREAD_INBOX = readQueryAsset('job-history-store/list-unread-inbox');
const SQL_MARK_INBOX_READ = readQueryAsset('job-history-store/mark-inbox-read');
const SQL_RECOVER_INTERRUPTED_JOBS = readQueryAsset('job-history-store/recover-interrupted-jobs');
const SQL_LOCK_JOB_HISTORY = readQueryAsset('job-history-store/lock-job-history');
const SQL_EVICT_JOBS = readQueryAsset('job-history-store/evict-jobs');
const SQL_EVICT_INBOX = readQueryAsset('job-history-store/evict-inbox');
const SQL_MARK_DOMAIN_JOB_RUNNING = readQueryAsset('job-history-store/mark-domain-job-running');
const SQL_REPORT_DOMAIN_JOB_PROGRESS = readQueryAsset('job-history-store/report-domain-job-progress');

const MAX_RETAINED_JOBS = 500;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const JOB_STATUSES = new Set(['queued', 'running', 'done', 'error']);
const MODULES = new Set(['story', 'diagnostics', 'nlp', 'semantic', 'speaker', 'assistant', 'publishing', 'mcp']);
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

const recordBytes = (entry: StoredJob): number => Buffer.byteLength(JSON.stringify(entry), 'utf8');

/** PostgreSQL handle shared with the API's persistence; the store never owns or closes it. */
export type JobHistoryDatabase = Pick<Pool, 'connect' | 'query'>;

/**
 * Logical size = the UTF-8 length of the compact JSON of the retained record, exactly as JSON.stringify writes it. It is computed
 * once, in JavaScript, from the normalized record that is persisted, and stored in the same row as `retained_bytes` by the
 * statement that finishes the job; admission only sums integers and never reads a result.
 *
 * Reservation counted for every unfinished domain job in place of its own record: it is the largest record the job can ever be,
 * so admission alone guarantees the bound. The table CHECK bounds the stored result's JSONB text, and so its compact
 * form, to 8 MiB; the remaining fields of the largest done record (maximum-length IDs, timestamps) add under 1 KiB, and the largest
 * error record (16384 control characters escaped to six bytes each) is under 100 KiB. Both are below 8 MiB + 4096 (tested).
 */
const DOMAIN_RESERVATION_BYTES = MAX_RESULT_BYTES + 4096;
/** Reservation held for every unfinished worker job: its terminal record carries no result and is under 1 KiB at maximum field lengths (tested). */
const WORKER_RESERVATION_BYTES = 4096;

/**
 * Evict the oldest finished jobs, by (finished_at, id), until the new record and every reservation fit in the count and
 * logical-size bounds; one statement over integers. An unfinished job is counted at its reservation alone (its terminal record is
 * the largest record it can ever be, so no later transition raises the total) and is never a candidate; a finished job is counted
 * at its stored `retained_bytes`. Each record adds one separator byte. $1 = the new record's counted bytes.
 */
/** Evict the oldest notifications, by (created_at, id), beyond the notification count and logical-size bounds. $1 = protected new ID. */

/** Durable owner-host history for real module-runtime jobs. Construction performs no I/O. */
export class JobHistoryStore {
  private serial = Promise.resolve();

  constructor(private readonly database: JobHistoryDatabase) {}

  async record(lifecycle: WorkerJobLifecycle): Promise<JobEvent> {
    return this.exclusive(async client => {
      const normalized = normalizeLifecycle(lifecycle);
      const ownerKey = hash('owner');
      const projectKey = projectKeyFor(normalized.projectId);
      const job = publicJob(normalized);
      const current = await findJob(client, job.id, SQL_GET_JOB);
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
        await client.query(SQL_RECORD_UPDATE_JOB, [
          job.id,
          job.status,
          job.progress,
          JSON.stringify(job.result),
          job.error,
          null,
          null,
          job.updatedAt,
          job.finishedAt,
          job.finishedAt === null ? null : recordBytes({ kind: 'worker', ownerKey, projectKey, job }),
        ]);
      } else {
        await admitJob(client, { kind: 'worker', ownerKey, projectKey, job });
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
      const existing = await findJob(client, id, SQL_GET_JOB_METADATA);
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
      await admitJob(client, { kind: 'domain', ownerKey, projectKey, job });
      return jobEvent(job);
    });
  }

  async markDomainJobRunning(id: string): Promise<JobEvent> {
    return this.write(async database => {
      const started = await database.query<JobRow>(SQL_MARK_DOMAIN_JOB_RUNNING, [id]);
      if (started.rows[0]) return jobEvent(decodeJobRow(started.rows[0]).job);
      const current = await findJob(database, id, SQL_GET_JOB_METADATA);
      if (current?.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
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
      const updated = await database.query<JobRow>(SQL_REPORT_DOMAIN_JOB_PROGRESS, [id, boundedProgress]);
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
      const current = await findJob(database, id, SQL_GET_JOB_METADATA);
      if (current?.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
      if (current.job.status !== 'running')
        throw new JobHistoryError('job_lifecycle_conflict', 'Only a running domain job can report progress');
      return null;
    });
  }

  /** Retain the exact final ActionResult data or machine error for an owner-visible domain job. */
  async finishDomainJob(id: string, result: ActionResult): Promise<JobEvent> {
    return this.exclusive(async client => {
      // FOR UPDATE: progress and running updates are lock-free single statements, so the finish holds the row from read to commit.
      const current = await findJob(client, id, SQL_LOCK_JOB_FOR_FINISH);
      if (current?.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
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
      await client.query(SQL_RECORD_UPDATE_JOB, [
        id,
        completed.status,
        completed.progress,
        JSON.stringify(completed.result),
        completed.error,
        completed.errorCode ?? null,
        completed.retryable ?? null,
        completed.updatedAt,
        completed.finishedAt,
        recordBytes({ kind: 'domain', ownerKey: current.ownerKey, projectKey: current.projectKey, job: completed }),
      ]);
      await addInboxItem(client, completed, current.ownerKey, current.projectKey);
      return jobEvent(completed);
    });
  }

  /** `projectIds` restricts every job and inbox read or update to those works; undefined is the owner's full view. */
  async listJobs(projectIds?: readonly string[]): Promise<PublicJob[]> {
    const keys = projectIds?.map(projectKeyFor) ?? null;
    return this.read(async database => {
      const rows = await database.query<JobRow>(SQL_LIST_JOBS, [keys]);
      return rows.rows.map(row => decodeJobRow(row).job);
    });
  }

  async getJob(id: string, projectIds?: readonly string[]): Promise<PublicJob | undefined> {
    return this.read(async database => {
      const found = await findJob(database, id, SQL_GET_JOB);
      return found && (!projectIds || projectIds.map(projectKeyFor).includes(found.projectKey)) ? found.job : undefined;
    });
  }

  async listInbox(
    options: { unreadOnly?: boolean; projectIds?: readonly string[] } = {},
  ): Promise<{ items: InboxItem[]; unreadCount: number }> {
    const keys = options.projectIds?.map(projectKeyFor) ?? null;
    return this.read(async database => {
      const rows = await database.query<InboxRow & { unread: number }>(options.unreadOnly ? SQL_LIST_UNREAD_INBOX : SQL_LIST_INBOX, [keys]);
      return { items: rows.rows.map(decodeInboxRow), unreadCount: rows.rows[0]?.unread ?? 0 };
    });
  }

  async markInboxRead(id: string, projectIds?: readonly string[]): Promise<InboxItem | undefined> {
    const keys = projectIds?.map(projectKeyFor) ?? null;
    return this.write(async database => {
      const row = await database.query<InboxRow>(SQL_MARK_INBOX_READ, [id, keys]);
      return row.rows[0] ? decodeInboxRow(row.rows[0]) : undefined;
    });
  }

  async markAllInboxRead(projectIds?: readonly string[]): Promise<number> {
    const keys = projectIds?.map(projectKeyFor) ?? null;
    return this.write(async database => (await database.query(SQL_MARK_ALL_INBOX_READ_UPDATE_INBOX, [keys])).rowCount ?? 0);
  }

  /** Wait for every operation the store has accepted, including a measurement or retry still running outside the serial queue. */
  async flush(): Promise<void> {
    await this.serial;
  }

  /** Startup only: a restart cannot resume live work, so unfinished jobs converge to the interrupted state. */
  async recoverInterrupted(): Promise<number> {
    return this.exclusive(async client => {
      // A read-only startup (preflight) must stay writable-free when nothing is unfinished, so probe before updating.
      const unfinished = await client.query<JobRow>(SQL_RECOVER_INTERRUPTED_JOBS);
      for (const row of unfinished.rows) {
        const current = decodeJobRow(row);
        const interrupted: PublicJob = {
          ...current.job,
          status: 'error',
          error: 'worker_interrupted',
          errorCode: 'worker_interrupted',
          retryable: true,
          updatedAt: nextTimestamp(current.job.updatedAt),
        };
        interrupted.finishedAt = interrupted.updatedAt;
        await client.query(SQL_RECOVER_INTERRUPTED_UPDATE_JOB, [
          current.job.id,
          interrupted.updatedAt,
          recordBytes({ ...current, job: interrupted }),
        ]);
      }
      return unfinished.rows.length;
    });
  }

  /** A mutation that changes retention, reservations or notifications: one transaction serialized in the database, committed before the caller publishes. */
  private async exclusive<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      let client: PoolClient;
      try {
        client = await this.database.connect();
      } catch {
        throw new JobHistoryError('job_history_unavailable', 'Host job history database is unavailable');
      }
      try {
        return await runClientTransaction(client, async () => {
          await client.query(SQL_LOCK_JOB_HISTORY);
          return work(client);
        });
      } catch (error) {
        if (error instanceof JobHistoryError) throw error;
        throw new JobHistoryError('job_history_unavailable', 'Host job history database write failed');
      }
    };
    const result = this.serial.then(run);
    this.serial = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Single-statement reads: one consistent snapshot, no transaction, no lock, and only the rows and columns the contract returns. */
  private async read<T>(work: (database: JobHistoryDatabase) => Promise<T>): Promise<T> {
    try {
      return await work(this.database);
    } catch (error) {
      if (error instanceof JobHistoryError) throw error;
      throw new JobHistoryError('job_history_unavailable', 'Host job history database is unavailable');
    }
  }

  /** Row-level updates that change neither retention nor reservations; each is one atomic statement. */
  private async write<T>(work: (database: JobHistoryDatabase) => Promise<T>): Promise<T> {
    return this.read(work);
  }
}

/** `lock` takes the row lock so a lock-free progress or running update cannot commit between this read and the caller's write. */
async function findJob(database: Pick<PoolClient, 'query'>, id: string, select: string): Promise<StoredJob | undefined> {
  const row = await database.query<JobRow>(select, [id]);
  return row.rows[0] ? decodeJobRow(row.rows[0]) : undefined;
}

/**
 * Insert a new job after making room: finished jobs are evicted oldest first until the record and every unfinished job's
 * reserved terminal record fit. Admission fails, leaving every row unchanged, only when unfinished work alone would not fit.
 */
async function admitJob(client: PoolClient, entry: StoredJob): Promise<void> {
  const reserve = entry.kind === 'domain' ? DOMAIN_RESERVATION_BYTES : WORKER_RESERVATION_BYTES;
  const retained = isFinalStatus(entry.job.status) ? recordBytes(entry) : null;
  const counted = (retained ?? reserve) + 1;
  const [left] = (
    await client.query<{ n: number; total: number }>(SQL_EVICT_JOBS, [
      counted,
      DOMAIN_RESERVATION_BYTES,
      WORKER_RESERVATION_BYTES,
      MAX_STATE_BYTES,
      MAX_RETAINED_JOBS,
    ])
  ).rows;
  if (!left) throw new Error('Job history eviction returned no totals');
  if (left.n > MAX_RETAINED_JOBS || left.total > MAX_STATE_BYTES) {
    throw new JobHistoryError('job_history_full', 'Host job history cannot retain another job beside unfinished work');
  }
  const { job } = entry;
  await client.query(SQL_ADMIT_JOB_INSERT_JOB, [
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
    retained,
  ]);
}

/** Replace the unread notification of the same task and project, add this one, then trim to the independent notification budget. */
async function addInboxItem(client: PoolClient, job: PublicJob, ownerKey: string, projectKey: string): Promise<void> {
  if (job.status !== 'done' && job.status !== 'error') return;
  await client.query(SQL_ADD_INBOX_ITEM_DELETE_INBOX, [job.type, projectKey]);
  const id = `job-${hash(`${ownerKey}\0${projectKey}\0${job.id}`).slice(0, 40)}`;
  const failure = job.status === 'error';
  await client.query(SQL_ADD_INBOX_ITEM_INSERT_INBOX, [
    id,
    job.id,
    job.type,
    `${job.type} ${failure ? 'failed' : 'completed'}`,
    failure ? `The job failed (${job.error ?? 'job_failed'}).` : 'The job completed.',
    job.status,
    projectKey,
    job.finishedAt ?? job.updatedAt,
  ]);
  await client.query(SQL_EVICT_INBOX, [id]);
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
