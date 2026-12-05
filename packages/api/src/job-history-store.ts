import { createHash } from 'node:crypto';
import type { ActionResult, ModuleId } from '@codexia/contracts';
import type { WorkerJobLifecycleSnapshot } from '@codexia/module-runtime';
import type { Pool, PoolClient } from 'pg';

const MAX_RETAINED_JOBS = 500;
const MAX_RETAINED_INBOX = 200;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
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

interface PersistedState {
  version: 3;
  jobs: StoredJob[];
  inbox: InboxItem[];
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

/** PostgreSQL handle shared with the API's persistence; the store never owns or closes it. */
export type JobHistoryDatabase = Pick<Pool, 'connect' | 'query'>;

const JOB_HISTORY_LOCK = "hashtext('codexia.job_history')";

/** Durable owner-host history for real module-runtime jobs. Construction performs no I/O. */
export class JobHistoryStore {
  private client: PoolClient | undefined;
  private state: PersistedState = { version: 3, jobs: [], inbox: [] };
  private serial = Promise.resolve();

  constructor(private readonly database: JobHistoryDatabase) {}

  async record(lifecycle: WorkerJobLifecycle): Promise<JobEvent> {
    return this.exclusive(async () => {
      await this.load();
      const normalized = normalizeLifecycle(lifecycle);
      const ownerKey = hash('owner');
      const projectKey = projectKeyFor(normalized.projectId);
      const job = publicJob(normalized);
      const index = this.state.jobs.findIndex(entry => entry.job.id === job.id);
      const current = index < 0 ? undefined : this.state.jobs[index];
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
      const next = cloneState(this.state);
      const nextIndex = next.jobs.findIndex(entry => entry.job.id === job.id);
      if (nextIndex >= 0 && nextIndex < next.jobs.length)
        next.jobs[nextIndex] = { kind: current?.kind ?? 'worker', ownerKey, projectKey, job };
      else next.jobs.push({ kind: 'worker', ownerKey, projectKey, job });
      pruneJobs(next.jobs);
      if (next.jobs.length > MAX_RETAINED_JOBS)
        throw new JobHistoryError('job_history_full', 'Host job history cannot retain another active worker job');
      if (isTerminal(normalized.state) && current?.job.finishedAt == null) addInboxItem(next, job, ownerKey, projectKey);
      await this.persist(next);
      this.state = next;
      return jobEvent(job);
    });
  }

  /** Register a source domain task before invoking its action. No action input is retained. */
  async beginDomainJob(input: { id: string; type: string; projectId: string }): Promise<JobEvent> {
    return this.exclusive(async () => {
      await this.load();
      const id = boundedText(input.id, 1, 128, /^[A-Za-z0-9_-]+$/u, 'job ID');
      const type = boundedText(input.type, 1, 64, /^[a-z][a-z0-9-]*$/u, 'domain job type');
      if (!isProjectId(input.projectId)) throw new JobHistoryError('job_identity_invalid', 'Domain job project identity is invalid');
      const ownerKey = hash('owner');
      const projectKey = projectKeyFor(input.projectId);
      const existing = this.state.jobs.find(entry => entry.job.id === id);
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
      const next = cloneState(this.state);
      next.jobs.push({ kind: 'domain', ownerKey, projectKey, job });
      pruneJobs(next.jobs);
      if (next.jobs.length > MAX_RETAINED_JOBS)
        throw new JobHistoryError('job_history_full', 'Host job history cannot retain another domain job');
      await this.persist(next);
      this.state = next;
      return jobEvent(job);
    });
  }

  async markDomainJobRunning(id: string): Promise<JobEvent> {
    return this.exclusive(async () => {
      await this.load();
      const current = this.state.jobs.find(entry => entry.job.id === id);
      if (!current || current.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
      if (current.job.status === 'running') return jobEvent(current.job);
      if (current.job.status !== 'queued') throw new JobHistoryError('job_lifecycle_conflict', 'A finished domain job cannot start again');
      const next = cloneState(this.state);
      const record = next.jobs.find(entry => entry.job.id === id)!;
      const now = nextTimestamp(record.job.updatedAt);
      record.job.status = 'running';
      record.job.updatedAt = now;
      const event = jobEvent(record.job);
      await this.persist(next);
      this.state = next;
      return event;
    });
  }

  /** Store the source-compatible 0..1 progress hint and return its SSE event. */
  async reportDomainJobProgress(id: string, progress: number): Promise<JobProgressEvent | null> {
    return this.exclusive(async () => {
      await this.load();
      if (!Number.isFinite(progress)) throw new JobHistoryError('job_progress_invalid', 'Job progress must be a finite number');
      const current = this.state.jobs.find(entry => entry.job.id === id);
      if (!current || current.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
      if (current.job.status !== 'running')
        throw new JobHistoryError('job_lifecycle_conflict', 'Only a running domain job can report progress');

      const boundedProgress = Math.max(0, Math.min(1, progress));
      if (current.job.progress === boundedProgress) return null;
      const next = cloneState(this.state);
      const record = next.jobs.find(entry => entry.job.id === id)!;
      record.job.progress = boundedProgress;
      record.job.updatedAt = nextTimestamp(record.job.updatedAt);
      const event: JobProgressEvent = {
        type: 'job-progress',
        jobId: record.job.id,
        jobType: record.job.type,
        status: record.job.status,
        progress: boundedProgress,
        at: record.job.updatedAt,
      };
      await this.persist(next);
      this.state = next;
      return event;
    });
  }

  /** Retain the exact final ActionResult data or machine error for an owner-visible domain job. */
  async finishDomainJob(id: string, result: ActionResult): Promise<JobEvent> {
    return this.exclusive(async () => {
      await this.load();
      const current = this.state.jobs.find(entry => entry.job.id === id);
      if (!current || current.kind !== 'domain') throw new JobHistoryError('job_not_found', 'Domain job was not registered');
      if (isFinalStatus(current.job.status)) {
        const expected = domainResultJob(current.job, result);
        if (!sameJson(expected, current.job))
          throw new JobHistoryError('job_lifecycle_conflict', 'A terminal domain job result cannot be changed');
        return jobEvent(current.job);
      }
      if (current.job.status !== 'queued' && current.job.status !== 'running')
        throw new JobHistoryError('job_lifecycle_conflict', 'Domain job state cannot finish');
      const next = cloneState(this.state);
      const record = next.jobs.find(entry => entry.job.id === id)!;
      const completed = domainResultJob(record.job, result);
      completed.updatedAt = nextTimestamp(record.job.updatedAt);
      completed.finishedAt = completed.updatedAt;
      record.job = completed;
      if (record.job.status === 'done' || record.job.status === 'error') addInboxItem(next, record.job, record.ownerKey, record.projectKey);
      const event = jobEvent(record.job);
      await this.persist(next);
      this.state = next;
      return event;
    });
  }

  async listJobs(): Promise<PublicJob[]> {
    return this.exclusive(async () => {
      await this.load();
      return this.state.jobs.map(({ job }) => clonePublicJob(job)).sort(newestFirst);
    });
  }

  async getJob(id: string): Promise<PublicJob | undefined> {
    return this.exclusive(async () => {
      await this.load();
      const record = this.state.jobs.find(entry => entry.job.id === id);
      return record ? clonePublicJob(record.job) : undefined;
    });
  }

  async listInbox(options: { unreadOnly?: boolean } = {}): Promise<{ items: InboxItem[]; unreadCount: number }> {
    return this.exclusive(async () => {
      await this.load();
      const items = this.state.inbox
        .filter(item => !options.unreadOnly || !item.read)
        .map(item => ({ ...item }))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      const unreadCount = this.state.inbox.reduce((count, item) => count + Number(!item.read), 0);
      return { items, unreadCount };
    });
  }

  async markInboxRead(id: string): Promise<InboxItem | undefined> {
    return this.exclusive(async () => {
      await this.load();
      const index = this.state.inbox.findIndex(item => item.id === id);
      if (index < 0) return undefined;
      const next = cloneState(this.state);
      const item = next.inbox[index]!;
      item.read = true;
      await this.persist(next);
      this.state = next;
      return { ...item };
    });
  }

  async markAllInboxRead(): Promise<number> {
    return this.exclusive(async () => {
      await this.load();
      const next = cloneState(this.state);
      let marked = 0;
      for (const item of next.inbox) {
        if (!item.read) {
          item.read = true;
          marked += 1;
        }
      }
      if (marked > 0) {
        await this.persist(next);
        this.state = next;
      }
      return marked;
    });
  }

  /** Wait for callbacks already accepted by the store. */
  async flush(): Promise<void> {
    await this.serial;
  }

  /** Every operation runs in one transaction serialized in the database; it commits before the caller publishes. */
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      let client: PoolClient;
      try {
        client = await this.database.connect();
      } catch {
        throw new JobHistoryError('job_history_unavailable', 'Host job history database is unavailable');
      }
      try {
        await client.query('BEGIN');
        this.client = client;
        await client.query(`SELECT pg_advisory_xact_lock(${JOB_HISTORY_LOCK})`);
        const result = await work();
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        this.state = { version: 3, jobs: [], inbox: [] };
        if (error instanceof JobHistoryError) throw error;
        throw new JobHistoryError('job_history_unavailable', 'Host job history database write failed');
      } finally {
        this.client = undefined;
        client.release();
      }
    };
    const result = this.serial.then(run);
    this.serial = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async load(): Promise<void> {
    const client = this.requireClient();
    const jobs = await client.query<JobRow>(`SELECT * FROM codexia_job_history.job`);
    const inbox = await client.query<InboxRow>(`SELECT * FROM codexia_job_history.inbox ORDER BY position`);
    const state: PersistedState = { version: 3, jobs: jobs.rows.map(decodeJobRow), inbox: inbox.rows.map(decodeInboxRow) };
    this.state = state;
  }

  /** Startup only: a restart cannot resume live work, so unfinished jobs converge to the interrupted state. */
  async recoverInterrupted(): Promise<number> {
    return this.exclusive(async () => {
      await this.load();
      const next = cloneState(this.state);
      const unfinished = next.jobs.filter(({ job }) => !isFinalStatus(job.status)).length;
      if (!orphanRunningJobs(next)) return 0;
      await this.persist(next);
      return unfinished;
    });
  }

  private requireClient(): PoolClient {
    if (!this.client) throw new JobHistoryError('job_history_unavailable', 'Host job history has no open transaction');
    return this.client;
  }

  private async persist(next: PersistedState): Promise<void> {
    // Every write path (worker records, domain begin/progress/finish, notifications, recovery) keeps the whole
    // state plus the reserved result space of each unfinished domain job inside the 32 MiB bound. The check runs
    // in the same serialized transaction as the write, so a rejection leaves every row unchanged.
    const reservations = next.jobs.filter(entry => entry.kind === 'domain' && !isFinalStatus(entry.job.status)).length;
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') + reservations * (MAX_RESULT_BYTES + 4096) > MAX_STATE_BYTES) {
      throw new JobHistoryError('job_history_full', 'Host job history has no reserved space for this change');
    }
    const client = this.requireClient();
    const before = new Map(this.state.jobs.map(entry => [entry.job.id, JSON.stringify(entry)]));
    const keep = next.jobs.map(entry => entry.job.id);
    await client.query(`DELETE FROM codexia_job_history.job WHERE id <> ALL($1::text[])`, [keep]);
    for (const entry of next.jobs) {
      if (before.get(entry.job.id) === JSON.stringify(entry)) continue;
      const { job } = entry;
      await client.query(
        `INSERT INTO codexia_job_history.job
           (id, kind, owner_key, project_key, type, status, progress, result, error, error_code, retryable, created_at, updated_at, finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, progress=EXCLUDED.progress, result=EXCLUDED.result, error=EXCLUDED.error,
           error_code=EXCLUDED.error_code, retryable=EXCLUDED.retryable, updated_at=EXCLUDED.updated_at, finished_at=EXCLUDED.finished_at`,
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
    await client.query(`DELETE FROM codexia_job_history.inbox WHERE id <> ALL($1::text[])`, [next.inbox.map(item => item.id)]);
    for (const [position, item] of next.inbox.entries()) {
      await client.query(
        `INSERT INTO codexia_job_history.inbox
           (id, position, kind, job_id, job_type, title, body, status, read, user_id, project_key, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (id) DO UPDATE SET position=EXCLUDED.position, job_id=EXCLUDED.job_id, job_type=EXCLUDED.job_type,
           title=EXCLUDED.title, body=EXCLUDED.body, status=EXCLUDED.status, read=EXCLUDED.read, user_id=EXCLUDED.user_id,
           project_key=EXCLUDED.project_key, created_at=EXCLUDED.created_at`,
        [
          item.id,
          position,
          item.kind,
          item.jobId,
          item.jobType,
          item.title,
          item.body,
          item.status,
          item.read,
          item.userId,
          item.projectKey,
          item.createdAt,
        ],
      );
    }
  }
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

function addInboxItem(state: PersistedState, job: PublicJob, ownerKey: string, projectKey: string): void {
  if (job.status !== 'done' && job.status !== 'error') return;
  state.inbox = state.inbox.filter(item => item.read || item.jobType !== job.type || item.projectKey !== projectKey);
  const createdAt = job.finishedAt ?? job.updatedAt;
  const id = `job-${hash(`${ownerKey}\0${projectKey}\0${job.id}`).slice(0, 40)}`;
  const failure = job.status === 'error';
  state.inbox.unshift({
    id,
    kind: 'job-complete',
    jobId: job.id,
    jobType: job.type,
    title: `${job.type} ${failure ? 'failed' : 'completed'}`,
    body: failure ? `The job failed (${job.error ?? 'job_failed'}).` : 'The job completed.',
    status: job.status,
    read: false,
    userId: 'owner',
    projectKey,
    createdAt,
  });
  if (state.inbox.length > MAX_RETAINED_INBOX) state.inbox.length = MAX_RETAINED_INBOX;
}

function pruneJobs(jobs: StoredJob[]): void {
  const overflow = jobs.length - MAX_RETAINED_JOBS;
  if (overflow <= 0) return;
  const finished = jobs
    .filter(({ job }) => job.status === 'done' || job.status === 'error')
    .sort((left, right) => (left.job.finishedAt ?? '').localeCompare(right.job.finishedAt ?? ''));
  const remove = new Set(finished.slice(0, overflow).map(({ job }) => job.id));
  for (let index = jobs.length - 1; index >= 0; index--) if (remove.has(jobs[index]!.job.id)) jobs.splice(index, 1);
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

function cloneState(state: PersistedState): PersistedState {
  return {
    version: 3,
    jobs: state.jobs.map(entry => ({ ...entry, job: { ...entry.job } })),
    inbox: state.inbox.map(item => ({ ...item })),
  };
}

function clonePublicJob(job: PublicJob): PublicJob {
  return normalizePublicJob(job as unknown as Record<string, unknown>);
}

function newestFirst(left: PublicJob, right: PublicJob): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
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

function orphanRunningJobs(state: PersistedState): boolean {
  let changed = false;
  for (const record of state.jobs) {
    if (record.job.status !== 'queued' && record.job.status !== 'running') continue;
    const now = nextTimestamp(record.job.updatedAt);
    record.job.status = 'error';
    record.job.error = 'worker_interrupted';
    record.job.errorCode = 'worker_interrupted';
    record.job.retryable = true;
    record.job.updatedAt = now;
    record.job.finishedAt = now;
    changed = true;
  }
  return changed;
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
