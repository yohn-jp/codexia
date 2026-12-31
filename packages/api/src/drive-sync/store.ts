import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool } from 'pg';
import { readQueryAsset } from '../query-assets.js';
import type { DriveWriteAdmission, SealedDriveCredential } from './drive-client.js';

/** PostgreSQL state of the Google Docs publication (#2521). Manuscript Revisions stay with Core persistence. */

export interface ConnectionRow {
  credential: SealedDriveCredential;
  status: 'active' | 'reauth_required';
  retryAt: Date | null;
  lastError: string | null;
  /** Changes when the Owner replaces the credential; work started with an earlier one records nothing. */
  generation: string;
}

export interface WorkRow {
  projectId: string;
  folderId: string;
  folderName: string;
  paused: boolean;
  version: number;
  /** NULL when a comparison of every document was asked for. */
  checkedAt: Date | null;
  succeededAt: Date | null;
}

export interface FileRow {
  documentId: string;
  title: string;
  headRevisionId: string;
  fileId: string | null;
  revisionId: string | null;
  publishedTitle: string | null;
  fileVersion: string | null;
  error: string | null;
  syncedAt: Date | null;
}

export interface PublishedFile {
  documentId: string;
  fileId: string | null;
  revisionId: string;
  title: string;
  fileVersion: string | null;
  error: string | null;
}

const sql = Object.fromEntries(
  (
    [
      'lock',
      'lock-wait',
      'connection-guard',
      'publication-guard',
      'unlock',
      'connection-lock',
      'connection-get',
      'connection-put',
      'connection-credential',
      'connection-failed',
      'connection-delete',
      'work-list',
      'work-get',
      'work-insert',
      'work-folder',
      'work-settings',
      'work-pause-all',
      'work-request',
      'work-checked',
      'work-delete',
      'file-list',
      'file-save',
    ] as const
  ).map(name => [name, readQueryAsset(`drive-sync/${name}`)]),
);

/** The connection or publication a write belongs to is no longer in effect. */
export class DriveSyncSupersededError extends Error {
  constructor() {
    super('The Google Drive publication changed');
    this.name = 'DriveSyncSupersededError';
  }
}

export function createDriveSyncStore(pool: Pool) {
  const rows = async <T>(name: string, values: unknown[] = []): Promise<T[]> => (await pool.query(sql[name] as string, values)).rows as T[];
  const one = async <T>(name: string, values: unknown[] = []): Promise<T | undefined> => (await rows<T>(name, values))[0];
  const changed = async (name: string, values: unknown[] = []): Promise<boolean> =>
    ((await pool.query(sql[name] as string, values)).rowCount ?? 0) > 0;

  /** Admit a send while the guarded rows are locked; release before waiting for Google, so nothing is held meanwhile. */
  const admission =
    (guard: string, values: unknown[]): DriveWriteAdmission =>
    async send => {
      const client = await pool.connect();
      const admitted = await runClientTransaction(client, async () => {
        if (!(await client.query(sql[guard] as string, values)).rowCount) return undefined;
        const response = send();
        void response.catch(() => undefined);
        // Wrapped so that the transaction does not wait for the response.
        return { response };
      });
      if (!admitted) throw new DriveSyncSupersededError();
      return admitted.response;
    };

  async function locked(lock: 'lock' | 'lock-wait', task: () => Promise<void>): Promise<void> {
    const client = await pool.connect();
    let held = false;
    try {
      const result = await client.query(sql[lock] as string);
      held = lock === 'lock-wait' || result.rows[0]?.locked === true;
      if (held) await task();
    } finally {
      if (held) await client.query(sql.unlock as string);
      client.release();
    }
  }

  return {
    /** Run `task` only if no other process is publishing. The session lock is held on one dedicated client. */
    exclusively: (task: () => Promise<void>) => locked('lock', task),
    /** As `exclusively`, after whatever is publishing has finished. */
    afterPublishing: (task: () => Promise<void>) => locked('lock-wait', task),
    connectionAdmission: (generation: string) => admission('connection-guard', [generation]),
    publicationAdmission: (generation: string, work: WorkRow) =>
      admission('publication-guard', [generation, work.projectId, work.version, work.folderId]),
    /** Serialize authorization completion and disconnect, so that neither acts on a connection it did not see. */
    async changingConnection<T>(task: () => Promise<T>): Promise<T> {
      const client = await pool.connect();
      return runClientTransaction(client, async () => {
        await client.query(sql['connection-lock'] as string);
        return task();
      });
    },
    connection: () => one<ConnectionRow>('connection-get'),
    putConnection: (credential: SealedDriveCredential) => changed('connection-put', [JSON.stringify(credential)]),
    saveCredential: (generation: string, credential: SealedDriveCredential) =>
      changed('connection-credential', [JSON.stringify(credential), generation]),
    markFailed: (generation: string, status: ConnectionRow['status'], retryAt: Date | null, error: string) =>
      changed('connection-failed', [status, retryAt, error, generation]),
    deleteConnection: () => changed('connection-delete'),

    works: () => rows<WorkRow>('work-list'),
    work: (projectId: string) => one<WorkRow>('work-get', [projectId]),
    insertWork: (generation: string, projectId: string, folderId: string, folderName: string) =>
      changed('work-insert', [projectId, folderId, folderName, generation]),
    saveFolder: (generation: string, work: WorkRow, folderId: string, folderName: string) =>
      changed('work-folder', [work.projectId, generation, work.version, folderId, folderName]),
    updateWork: (projectId: string, expectedVersion: number, paused: boolean | undefined) =>
      changed('work-settings', [projectId, expectedVersion, paused ?? null]),
    pauseAllWorks: () => changed('work-pause-all'),
    requestCheck: (projectId: string) => changed('work-request', [projectId]),
    markChecked: (generation: string, work: WorkRow, succeeded: boolean) =>
      changed('work-checked', [work.projectId, generation, work.version, succeeded]),
    deleteWork: (projectId: string) => changed('work-delete', [projectId]),

    files: (projectId: string) => rows<FileRow>('file-list', [projectId]),
    saveFile: (generation: string, work: WorkRow, file: PublishedFile) =>
      changed('file-save', [
        generation,
        work.projectId,
        work.version,
        file.documentId,
        file.fileId,
        file.revisionId,
        file.title,
        file.fileVersion,
        file.error,
      ]),
  };
}

export type DriveSyncStore = ReturnType<typeof createDriveSyncStore>;
