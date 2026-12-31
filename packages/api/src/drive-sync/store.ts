import { AsyncLocalStorage } from 'node:async_hooks';
import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool, PoolClient } from 'pg';
import { readQueryAsset } from '../query-assets.js';
import type { ConditionalUpdateSupport, DriveChannel, SealedDriveCredential } from './drive-client.js';

/** PostgreSQL state of the Drive sync (#2508). Manuscript Revisions stay with Core persistence. */

export interface StoredChannel extends DriveChannel {
  tokenSha256: string;
}

export interface ConnectionRow {
  credential: SealedDriveCredential;
  status: 'active' | 'reauth_required';
  conditionalUpdate: 'unknown' | ConditionalUpdateSupport;
  changesCursor: string | null;
  channel: StoredChannel | null;
  requestedAt: Date | null;
  polledAt: Date | null;
  succeededAt: Date | null;
  retryAt: Date | null;
  lastError: string | null;
  /** Changes when the Owner replaces the credential; work started with an earlier one must not write. */
  generation: string;
}

export interface WorkRow {
  projectId: string;
  folderId: string;
  folderName: string;
  autoApply: boolean;
  paused: boolean;
  version: number;
  succeededAt: Date | null;
}

export type FileAttention =
  | 'remote_deleted'
  | 'remote_moved'
  | 'unsupported'
  | 'permission_lost'
  | 'failed'
  | 'send_unknown'
  | 'unexplained';

export interface PendingUpload {
  revisionId: string;
  sha256: string;
  startedAt: string;
  operationId?: string;
  expectedVersion?: string;
  /** The content revision the update expected to replace. */
  expectedHeadRevisionId?: string;
}

export interface FileRow {
  projectId: string;
  documentId: string;
  fileId: string;
  name: string;
  baseRevisionId: string | null;
  remoteVersion: string | null;
  remoteSha256: string | null;
  remoteValidator: string | null;
  upload: PendingUpload | null;
  heldRevisionId: string | null;
  detached: boolean;
  checkPending: boolean;
  remoteName: string | null;
  attention: FileAttention | null;
  attempts: number;
  retryAt: Date | null;
  lastError: string | null;
  syncedAt: Date | null;
  title: string;
  /** The title the current file name was last settled against. */
  syncedTitle: string;
  headRevisionId: string | null;
  headCreatedAt: Date | null;
  deleted: boolean;
  candidateId: string | null;
  candidateKind: 'change' | 'conflict' | null;
}

export interface CandidateRow {
  id: string;
  projectId: string;
  documentId: string;
  kind: 'change' | 'conflict';
  status: 'pending' | 'applied' | 'rejected' | 'superseded';
  baseRevisionId: string | null;
  localRevisionId: string;
  markdown: string;
  sha256: string;
  remoteVersion: string;
  changeSetId: string | null;
  /** True once the candidate has had to wait for the Owner; it is then never applied automatically. */
  approvalRequired: boolean;
  detectedAt: Date;
}

/** The connection a sync task started with was replaced or removed; nothing more is written for it. */
export class DriveSyncSupersededError extends Error {
  constructor() {
    super('The Google Drive connection changed');
    this.name = 'DriveSyncSupersededError';
  }
}

export interface EventRow {
  documentId: string | null;
  source: 'codexia' | 'drive';
  result: string;
  revisionId: string | null;
  actorId: string;
  occurredAt: Date;
}

export interface RemoteState {
  version: string;
  sha256: string;
  validator: string | undefined;
}

const sql = Object.fromEntries(
  (
    [
      'lock',
      'unlock',
      'connection-get',
      'connection-guard',
      'connection-lock',
      'work-guard',
      'connection-put',
      'connection-credential',
      'connection-capability',
      'connection-cursor',
      'connection-polled',
      'connection-failed',
      'connection-channel',
      'connection-request',
      'connection-delete',
      'work-list',
      'work-get',
      'work-insert',
      'work-settings',
      'work-succeeded',
      'work-delete',
      'work-pause-all',
      'file-list',
      'file-get',
      'file-by-remote',
      'file-insert',
      'file-missing',
      'file-synced',
      'file-observed',
      'file-upload',
      'file-renamed',
      'file-hold',
      'file-check-mark',
      'file-check-mark-all',
      'file-checked',
      'file-clear-stop',
      'file-remote-name',
      'file-accept-name',
      'file-detach',
      'file-recreate',
      'incoming-insert',
      'incoming-list',
      'incoming-ignore',
      'incoming-delete',
      'chapter-list',
      'file-attention',
      'file-retry',
      'candidate-get',
      'candidate-pending',
      'candidate-insert',
      'candidate-preserve',
      'candidate-supersede',
      'candidate-proposal',
      'candidate-resolve',
      'event-insert',
      'event-list',
    ] as const
  ).map(name => [name, readQueryAsset(`drive-sync/${name}`)]),
);

export function createDriveSyncStore(pool: Pool) {
  /** Generation of the connection the current sync task works for. */
  const bound = new AsyncLocalStorage<string>();

  /** Run `work` in a transaction while the connection of `generation` cannot be replaced. */
  async function whileGeneration<T>(generation: string, commit: boolean, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    return runClientTransaction(client, async () => {
      if (!(await client.query(sql['connection-guard'] as string, [generation, commit])).rowCount) throw new DriveSyncSupersededError();
      return work(client);
    });
  }

  const rows = async <T>(name: string, values: unknown[] = []): Promise<T[]> => (await pool.query(sql[name] as string, values)).rows as T[];
  const changed = async (name: string, values: unknown[] = []): Promise<boolean> => {
    const generation = bound.getStore();
    const result =
      generation === undefined
        ? await pool.query(sql[name] as string, values)
        : await whileGeneration(generation, false, client => client.query(sql[name] as string, values));
    return (result.rowCount ?? 0) > 0;
  };
  const one = async <T>(name: string, values: unknown[] = []): Promise<T | undefined> => (await rows<T>(name, values))[0];

  /** Move the change-feed cursor only together with what must still be done about the changes before it. */
  async function advance(cursor: string, apply: (query: (name: string, values?: unknown[]) => Promise<unknown>) => Promise<void>) {
    const generation = bound.getStore();
    if (generation === undefined) throw new DriveSyncSupersededError();
    await whileGeneration(generation, false, async client => {
      const query = (name: string, values: unknown[] = []) => client.query(sql[name] as string, values);
      await apply(query);
      await query('connection-cursor', [cursor]);
    });
  }

  return {
    /** Every write inside `task` applies only while the connection of `generation` is still the current one. */
    boundTo: <T>(generation: string, task: () => Promise<T>): Promise<T> => bound.run(generation, task),
    /**
     * Run a manuscript commit while the connection and the work settings it was decided under cannot change.
     * Returns undefined without running it when the work no longer allows it. `task` must not write this store.
     */
    async commit<T>(projectId: string, automatic: boolean, task: () => Promise<T>): Promise<T | undefined> {
      const generation = bound.getStore();
      if (generation === undefined) throw new DriveSyncSupersededError();
      return whileGeneration(generation, true, async client =>
        (await client.query(sql['work-guard'] as string, [projectId, automatic])).rowCount ? task() : undefined,
      );
    },
    /** Serialize authorization completion and disconnect, so that neither acts on a connection it did not see. */
    async changingConnection<T>(task: () => Promise<T>): Promise<T> {
      const client = await pool.connect();
      return runClientTransaction(client, async () => {
        await client.query(sql['connection-lock'] as string);
        return task();
      });
    },
    advanceFeed: (
      cursor: string,
      changes: {
        fileIds: readonly string[];
        incoming: readonly { projectId: string; fileId: string; name: string }[];
        gone: readonly string[];
      },
    ) =>
      advance(cursor, async query => {
        await query('file-check-mark', [changes.fileIds]);
        for (const file of changes.incoming) await query('incoming-insert', [file.projectId, file.fileId, file.name]);
        for (const fileId of changes.gone) await query('incoming-delete', [fileId]);
      }),
    /** The feed was lost: every shared file is compared again and the folders' unknown files are listed again. */
    restartFeed: (cursor: string, incoming: readonly { projectId: string; fileId: string; name: string }[]) =>
      advance(cursor, async query => {
        await query('file-check-mark-all');
        for (const file of incoming) await query('incoming-insert', [file.projectId, file.fileId, file.name]);
      }),
    markChecked: (file: Pick<FileRow, 'projectId' | 'documentId'>) => changed('file-checked', [file.projectId, file.documentId]),
    /** Run `task` only if no other process is syncing. The session lock is held on one dedicated client. */
    async exclusively<T>(task: () => Promise<T>): Promise<T | undefined> {
      const client = await pool.connect();
      let locked = false;
      try {
        locked = (await client.query(sql.lock as string)).rows[0]?.locked === true;
        return locked ? await task() : undefined;
      } finally {
        if (locked) await client.query(sql.unlock as string);
        client.release();
      }
    },
    connection: () => one<ConnectionRow>('connection-get'),
    putConnection: (credential: SealedDriveCredential) => changed('connection-put', [JSON.stringify(credential)]),
    saveCredential: (credential: SealedDriveCredential) => changed('connection-credential', [JSON.stringify(credential)]),
    saveCapability: (support: ConditionalUpdateSupport) => changed('connection-capability', [support]),
    saveCursor: (cursor: string) => changed('connection-cursor', [cursor]),
    markPolled: (at: Date) => changed('connection-polled', [at]),
    markFailed: (status: ConnectionRow['status'], retryAt: Date | null, error: string) =>
      changed('connection-failed', [status, retryAt, error]),
    saveChannel: (channel: StoredChannel | null) => changed('connection-channel', [channel && JSON.stringify(channel)]),
    requestRun: () => changed('connection-request'),
    recheck: (fileId: string) => changed('file-check-mark', [[fileId]]),
    deleteConnection: () => changed('connection-delete'),

    works: () => rows<WorkRow>('work-list'),
    work: (projectId: string) => one<WorkRow>('work-get', [projectId]),
    insertWork: (projectId: string, folderId: string, folderName: string, autoApply: boolean) =>
      changed('work-insert', [projectId, folderId, folderName, autoApply]),
    updateWork: (projectId: string, expectedVersion: number, autoApply: boolean | undefined, paused: boolean | undefined) =>
      changed('work-settings', [projectId, expectedVersion, autoApply ?? null, paused ?? null]),
    workSucceeded: (projectId: string) => changed('work-succeeded', [projectId]),
    deleteWork: (projectId: string) => changed('work-delete', [projectId]),
    pauseAllWorks: () => changed('work-pause-all'),

    files: (projectId: string) => rows<FileRow>('file-list', [projectId]),
    file: (projectId: string, documentId: string) => one<FileRow>('file-get', [projectId, documentId]),
    fileByRemoteId: (fileId: string) => one<FileRow>('file-by-remote', [fileId]),
    insertFile: (projectId: string, documentId: string, fileId: string, name: string) =>
      changed('file-insert', [projectId, documentId, fileId, name]),
    unlinkedDocuments: (projectId: string) => rows<{ documentId: string; title: string }>('file-missing', [projectId]),
    markSynced: (file: Pick<FileRow, 'projectId' | 'documentId'>, revisionId: string, remote: RemoteState) =>
      changed('file-synced', [file.projectId, file.documentId, revisionId, remote.version, remote.sha256, remote.validator ?? null]),
    markObserved: (file: Pick<FileRow, 'projectId' | 'documentId'>, remote: RemoteState) =>
      changed('file-observed', [file.projectId, file.documentId, remote.version, remote.sha256, remote.validator ?? null]),
    /** The file name now matches the current title. */
    saveName: (file: Pick<FileRow, 'projectId' | 'documentId'>, name: string) =>
      changed('file-renamed', [file.projectId, file.documentId, name]),
    saveUpload: (file: Pick<FileRow, 'projectId' | 'documentId'>, upload: PendingUpload | null) =>
      changed('file-upload', [file.projectId, file.documentId, upload && JSON.stringify(upload)]),
    holdUpload: (file: Pick<FileRow, 'projectId' | 'documentId'>, revisionId: string | null) =>
      changed('file-hold', [file.projectId, file.documentId, revisionId]),
    markAttention: (
      file: Pick<FileRow, 'projectId' | 'documentId'>,
      attention: FileAttention,
      error: string | null,
      retryAt: Date | null,
    ) => changed('file-attention', [file.projectId, file.documentId, attention, error, retryAt]),
    retryFile: (file: Pick<FileRow, 'projectId' | 'documentId'>) => changed('file-clear-stop', [file.projectId, file.documentId]),
    retryFiles: (projectId: string) => changed('file-retry', [projectId]),

    saveRemoteName: (file: Pick<FileRow, 'projectId' | 'documentId'>, name: string | null) =>
      changed('file-remote-name', [file.projectId, file.documentId, name]),
    acceptRemoteName: (file: Pick<FileRow, 'projectId' | 'documentId'>) => changed('file-accept-name', [file.projectId, file.documentId]),
    detachFile: (file: Pick<FileRow, 'projectId' | 'documentId'>) => changed('file-detach', [file.projectId, file.documentId]),
    recreateFile: (file: Pick<FileRow, 'projectId' | 'documentId'>, fileId: string, name: string) =>
      changed('file-recreate', [file.projectId, file.documentId, fileId, name]),
    saveIncoming: (projectId: string, fileId: string, name: string) => changed('incoming-insert', [projectId, fileId, name]),
    incoming: (projectId: string) => rows<{ fileId: string; name: string; detectedAt: Date }>('incoming-list', [projectId]),
    ignoreIncoming: (projectId: string, fileId: string) => changed('incoming-ignore', [projectId, fileId]),
    forgetIncoming: (fileId: string) => changed('incoming-delete', [fileId]),
    chapters: (projectId: string) => rows<{ documentId: string; title: string }>('chapter-list', [projectId]),

    candidate: (projectId: string, id: string) => one<CandidateRow>('candidate-get', [projectId, id]),
    pendingCandidates: (projectId: string) => rows<CandidateRow>('candidate-pending', [projectId]),
    insertCandidate: (candidate: Omit<CandidateRow, 'status' | 'changeSetId' | 'detectedAt'>) =>
      changed('candidate-insert', [
        candidate.id,
        candidate.projectId,
        candidate.documentId,
        candidate.kind,
        candidate.baseRevisionId,
        candidate.localRevisionId,
        candidate.markdown,
        candidate.sha256,
        candidate.remoteVersion,
        candidate.approvalRequired,
      ]),
    preserveContent: (
      file: Pick<FileRow, 'projectId' | 'documentId' | 'baseRevisionId'>,
      content: { id: string; revisionId: string; raw: string; sha256: string; version: string },
    ) =>
      changed('candidate-preserve', [
        content.id,
        file.projectId,
        file.documentId,
        file.baseRevisionId,
        content.revisionId,
        content.raw,
        content.sha256,
        content.version,
      ]),
    supersedeCandidate: (projectId: string, documentId: string) => changed('candidate-supersede', [projectId, documentId]),
    linkProposal: (candidateId: string, changeSetId: string) => changed('candidate-proposal', [candidateId, changeSetId]),
    resolveCandidate: (id: string, status: 'applied' | 'rejected', revisionId: string | null, actorId: string) =>
      changed('candidate-resolve', [id, status, revisionId, actorId]),

    record: (
      projectId: string,
      documentId: string | null,
      source: EventRow['source'],
      result: string,
      revisionId: string | null,
      actorId: string,
    ) => changed('event-insert', [projectId, documentId, source, result, revisionId, actorId]),
    events: (projectId: string) => rows<EventRow>('event-list', [projectId]),
  };
}

export type DriveSyncStore = ReturnType<typeof createDriveSyncStore>;
