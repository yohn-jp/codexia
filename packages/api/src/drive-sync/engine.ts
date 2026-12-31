import type { DocumentId, Persistence, ProjectId, RevisionId } from '@codexia/persistence-contracts';
import {
  type DriveAuthorizationStart,
  type DriveClient,
  DriveError,
  type DriveFile,
  type DriveProvider,
  type DriveWriteAdmission,
  documentMimeType,
  isPublishableText,
  type SealedDriveCredential,
} from './drive-client.js';
import { type ConnectionRow, type DriveSyncStore, DriveSyncSupersededError, type FileRow, type WorkRow } from './store.js';

/**
 * Publication of manuscripts to Google Docs (#2521). PostgreSQL is the only source: each pass makes the work folder
 * hold one document per manuscript with exactly its text, creating what is missing and overwriting what differs.
 * Nothing is read back into Codexia.
 */

const folderMimeType = 'application/vnd.google-apps.folder';

/** How often an unchanged work is compared again, which undoes edits made on the Google side. */
const RECHECK_MS = 15 * 60_000;

export class DriveSyncError extends Error {
  constructor(
    readonly status: 404 | 409 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DriveSyncError';
  }
}

export interface DriveSyncEngineOptions {
  store: DriveSyncStore;
  persistence: Persistence;
  provider: DriveProvider;
  now?: () => number;
}

/** The ID suffix keeps documents with the same title apart in Drive and in NotebookLM. */
export const publicationName = (title: string, documentId: string): string => `${title} (${documentId.slice(0, 8)})`;

export const isPublished = (row: FileRow): boolean => row.revisionId === row.headRevisionId && row.publishedTitle === row.title;

const isConnectionError = (error: unknown): boolean =>
  error instanceof DriveError && ['unauthorized', 'rate_limited', 'unavailable'].includes(error.kind);

export function createDriveSyncEngine(options: DriveSyncEngineOptions) {
  const { store, persistence, provider } = options;
  const now = options.now ?? Date.now;
  /** The only authorization that may still grant access, and the connection it was started against. */
  let flow: { flowId: string; generation: string | undefined } | undefined;
  let flowEpoch = 0;

  const clientFor = (connection: ConnectionRow): DriveClient =>
    provider.client(connection.credential, async next => void (await store.saveCredential(connection.generation, next)));

  const usable = (connection: ConnectionRow | undefined): connection is ConnectionRow =>
    connection?.status === 'active' && (connection.retryAt?.getTime() ?? 0) <= now();

  /** The folder Codexia made for the work, so that a repeated or unanswered create leaves no second one. */
  async function folderFor(client: DriveClient, projectId: string, admitWrite: DriveWriteAdmission) {
    const found = (await client.findFiles({ codexiaProjectId: projectId })).find(file => file.mimeType === folderMimeType);
    if (found) return found;
    const project = await persistence.read(reader => reader.getProject(projectId as ProjectId));
    if (!project) throw new DriveSyncError(404, 'WORK_NOT_FOUND', 'Work was not found');
    return client.createFolder(`Codexia - ${project.title}`.slice(0, 100), { codexiaProjectId: projectId }, admitWrite);
  }

  async function publish(
    client: DriveClient,
    generation: string,
    work: WorkRow,
    row: FileRow,
    existing: DriveFile | undefined,
  ): Promise<boolean> {
    const name = publicationName(row.title, row.documentId);
    const save = (fileId: string | null, fileVersion: string | null, error: string | null) =>
      store.saveFile(generation, work, {
        documentId: row.documentId,
        fileId,
        revisionId: row.headRevisionId,
        title: row.title,
        fileVersion,
        error,
      });
    // Unchanged on both sides: nothing to read.
    if (existing?.id === row.fileId && !row.error && isPublished(row) && existing.name === name && existing.version === row.fileVersion)
      return true;
    const revision = await persistence.read(reader =>
      reader.getRevision(work.projectId as ProjectId, row.documentId as DocumentId, row.headRevisionId as RevisionId),
    );
    if (!revision) return true;
    if (!isPublishableText(revision.markdown)) {
      await save(existing?.id ?? null, null, '原稿にGoogleドキュメントへ公開できない文字があります');
      return false;
    }
    const admitWrite = store.publicationAdmission(generation, work);
    // Docs always ends a body with one paragraph break of its own.
    const expected = `${revision.markdown}\n`;
    let fileId = existing?.id ?? null;
    try {
      const file =
        existing ??
        (await client.createDocument(
          { name, parentId: work.folderId, appProperties: { codexiaProjectId: work.projectId, codexiaDocumentId: row.documentId } },
          admitWrite,
        ));
      fileId = file.id;
      if (file.name !== name) await client.renameFile(file.id, name, admitWrite);
      const document = await client.getDocument(file.id);
      const matches = document.text === expected;
      if (!matches) {
        const input = { text: revision.markdown, endIndex: document.endIndex, requiredRevisionId: document.revisionId };
        await client.replaceDocumentText(file.id, input, admitWrite);
        // Other tabs and the like survive a body replacement, so success is what the document then holds.
        if ((await client.getDocument(file.id)).text !== expected) {
          await save(file.id, null, 'Googleドキュメントに原稿以外の構造があるため、本文を一致させられません');
          return false;
        }
      }
      // A write moves the file version, so the next comparison confirms it.
      await save(file.id, matches && file === existing && file.name === name ? file.version : null, null);
      return true;
    } catch (error) {
      if (isConnectionError(error) || error instanceof DriveSyncSupersededError) throw error;
      console.error('Codexia Drive sync could not publish a document.', error instanceof Error ? error.name : 'unknown error');
      await save(fileId, null, error instanceof Error ? error.message : 'unknown error');
      return false;
    }
  }

  async function publishWork(client: DriveClient, generation: string, work: WorkRow, rows: readonly FileRow[]) {
    const folder = await client.getFile(work.folderId);
    let target = work;
    const managedFolder =
      folder && !folder.trashed && folder.mimeType === folderMimeType && folder.appProperties.codexiaProjectId === work.projectId;
    if (!managedFolder) {
      const found = await folderFor(client, work.projectId, store.publicationAdmission(generation, work));
      await store.saveFolder(generation, work, found.id, found.name);
      target = { ...work, folderId: found.id };
    }
    const files = await client.listFolder(target.folderId);
    let succeeded = true;
    for (const row of rows) {
      const managed = files.filter(
        file =>
          file.mimeType === documentMimeType &&
          file.appProperties.codexiaProjectId === work.projectId &&
          file.appProperties.codexiaDocumentId === row.documentId,
      );
      const existing = managed.find(file => file.id === row.fileId) ?? managed[0];
      if (!(await publish(client, generation, target, row, existing))) succeeded = false;
    }
    await store.markChecked(generation, work, succeeded);
  }

  async function connectionFailed(connection: ConnectionRow, error: unknown) {
    const kind = error instanceof DriveError ? error.kind : 'internal';
    const retryAfter = error instanceof DriveError ? (error.retryAfterSeconds ?? 60) : 60;
    if (kind === 'unauthorized') await store.markFailed(connection.generation, 'reauth_required', null, kind);
    else await store.markFailed(connection.generation, 'active', new Date(now() + retryAfter * 1000), kind);
  }

  return {
    /** One pass over the works that have something to publish or are due for comparison. */
    async run(): Promise<void> {
      await store.exclusively(async () => {
        const connection = await store.connection();
        if (!usable(connection)) return;
        const client = clientFor(connection);
        for (const work of await store.works()) {
          if (work.paused) continue;
          const rows = await store.files(work.projectId);
          const due = !work.checkedAt || now() - work.checkedAt.getTime() >= RECHECK_MS || rows.some(row => !isPublished(row));
          if (!due) continue;
          try {
            await publishWork(client, connection.generation, work, rows);
          } catch (error) {
            // Paused, unlinked, disconnected or reconnected meanwhile: the next pass starts from what is true then.
            if (error instanceof DriveSyncSupersededError) continue;
            console.error('Codexia Drive sync stopped this pass.', error instanceof Error ? error.name : 'unknown error');
            await connectionFailed(connection, error);
            return;
          }
        }
      });
    },

    async link(projectId: string): Promise<void> {
      // Serialized with the passes and other links, so that two requests cannot each make a folder.
      await store.afterPublishing(async () => {
        const connection = await store.connection();
        if (!usable(connection)) throw new DriveSyncError(409, 'DRIVE_SYNC_NOT_CONNECTED', 'Google Drive is not available');
        if (await store.work(projectId)) throw new DriveSyncError(409, 'DRIVE_SYNC_ALREADY_LINKED', 'The work is already linked');
        const admitWrite = store.connectionAdmission(connection.generation);
        const folder = await folderFor(clientFor(connection), projectId, admitWrite);
        await store.insertWork(connection.generation, projectId, folder.id, folder.name);
      });
    },

    async startAuthorization(start: () => Promise<DriveAuthorizationStart>): Promise<DriveAuthorizationStart> {
      const epoch = ++flowEpoch;
      flow = undefined;
      const generation = (await store.connection())?.generation;
      const started = await start();
      if (epoch === flowEpoch) flow = { flowId: started.flowId, generation };
      return started;
    },

    async completeAuthorization(flowId: string, credential: SealedDriveCredential): Promise<boolean> {
      return store.changingConnection(async () => {
        if (flow?.flowId !== flowId || (await store.connection())?.generation !== flow.generation) return false;
        flow = undefined;
        await store.putConnection(credential);
        return true;
      });
    },

    async cancelAuthorization(flowId: string, cancel: () => void): Promise<void> {
      await store.changingConnection(async () => {
        if (flow?.flowId === flowId) {
          flowEpoch += 1;
          flow = undefined;
        }
        cancel();
      });
    },

    async disconnect(): Promise<void> {
      flowEpoch += 1;
      flow = undefined;
      await store.changingConnection(async () => {
        await store.pauseAllWorks();
        await store.deleteConnection();
      });
    },
  };
}

export type DriveSyncEngine = ReturnType<typeof createDriveSyncEngine>;
