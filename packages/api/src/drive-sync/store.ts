import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool } from 'pg';
import { readQueryAsset } from '../query-assets.js';
import type { SealedDriveCredential } from './drive-client.js';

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

export function createDriveSyncStore(pool: Pool) {
  const rows = async <T>(name: string, values: unknown[] = []): Promise<T[]> => (await pool.query(sql[name] as string, values)).rows as T[];
  const one = async <T>(name: string, values: unknown[] = []): Promise<T | undefined> => (await rows<T>(name, values))[0];
  const changed = async (name: string, values: unknown[] = []): Promise<boolean> =>
    ((await pool.query(sql[name] as string, values)).rowCount ?? 0) > 0;

  return {
    /** Run `task` only if no other process is publishing. The session lock is held on one dedicated client. */
    async exclusively(task: () => Promise<void>): Promise<void> {
      const client = await pool.connect();
      let locked = false;
      try {
        locked = (await client.query(sql.lock as string)).rows[0]?.locked === true;
        if (locked) await task();
      } finally {
        if (locked) await client.query(sql.unlock as string);
        client.release();
      }
    },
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
    insertWork: (projectId: string, folderId: string, folderName: string) => changed('work-insert', [projectId, folderId, folderName]),
    saveFolder: (projectId: string, folderId: string, folderName: string) => changed('work-folder', [projectId, folderId, folderName]),
    updateWork: (projectId: string, expectedVersion: number, paused: boolean | undefined) =>
      changed('work-settings', [projectId, expectedVersion, paused ?? null]),
    pauseAllWorks: () => changed('work-pause-all'),
    requestCheck: (projectId: string) => changed('work-request', [projectId]),
    markChecked: (projectId: string, succeeded: boolean) => changed('work-checked', [projectId, succeeded]),
    deleteWork: (projectId: string) => changed('work-delete', [projectId]),

    files: (projectId: string) => rows<FileRow>('file-list', [projectId]),
    saveFile: (projectId: string, file: PublishedFile) =>
      changed('file-save', [projectId, file.documentId, file.fileId, file.revisionId, file.title, file.fileVersion, file.error]),
  };
}

export type DriveSyncStore = ReturnType<typeof createDriveSyncStore>;
