import type { DocumentId, Persistence, ProjectId, RevisionId } from '@codexia/persistence-contracts';
import type { createBetterAuthRuntime } from '../better-auth.js';
import type { Handler } from '../server/handler-context.js';
import { DriveError, type DriveProvider } from './drive-client.js';
import { type DriveSyncEngine, DriveSyncError } from './engine.js';
import { type DriveSyncStore, DriveSyncSupersededError, type FileRow } from './store.js';
import { mergeMarkdown } from './text.js';

/** HTTP operations of the Drive sync. Admission (Owner only, except the notification receiver) already ran. */

export interface DriveSyncService {
  store: DriveSyncStore;
  engine: DriveSyncEngine;
  provider: DriveProvider;
  /** Whether this deployment may replace existing Drive files. */
  overwriteEnabled: boolean;
}

export interface DriveSyncHandlerDependencies {
  service: DriveSyncService | undefined;
  persistence: Persistence;
  betterAuth: ReturnType<typeof createBetterAuthRuntime>;
}

type Context = Parameters<Handler>[0];

const OPEN_REFRESH_MS = 15_000;

export type DriveSyncFileState =
  | 'synced'
  | 'pending_upload'
  | 'awaiting_approval'
  | 'conflict'
  | 'upload_blocked'
  | 'remote_renamed'
  | 'check_pending'
  | 'detached'
  | NonNullable<FileRow['attention']>;

export function fileState(row: FileRow, overwriteEnabled: boolean): DriveSyncFileState {
  if (row.detached) return 'detached';
  if (row.attention && row.attention !== 'failed') return row.attention;
  if (row.candidateKind) return row.candidateKind === 'conflict' ? 'conflict' : 'awaiting_approval';
  // An update whose end is not confirmed is neither synced nor merely waiting to be sent.
  if (row.upload) return 'send_unknown';
  if (row.attention) return row.attention;
  if (row.remoteName) return 'remote_renamed';
  if (row.deleted) return 'synced';
  // Drive reported a change that has not been compared yet.
  if (row.checkPending) return 'check_pending';
  // Rejected external content stays in Drive, whether or not the manuscript has moved since.
  if (row.heldRevisionId) return 'upload_blocked';
  if (row.headRevisionId === row.baseRevisionId) return 'synced';
  return row.baseRevisionId && !overwriteEnabled ? 'upload_blocked' : 'pending_upload';
}

export function fileCounts(all: readonly DriveSyncFileState[]) {
  const states = all.filter(state => state !== 'detached');
  const count = (state: DriveSyncFileState) => states.filter(value => value === state).length;
  const synced = count('synced');
  const pendingUpload = count('pending_upload');
  const awaitingApproval = count('awaiting_approval');
  const conflict = count('conflict');
  return {
    total: states.length,
    synced,
    pendingUpload,
    awaitingApproval,
    conflict,
    attention: states.length - synced - pendingUpload - awaitingApproval - conflict,
  };
}

const iso = (value: Date | null | undefined) => value?.toISOString();
const optional = <K extends string, V>(key: K, value: V | null | undefined) =>
  (value === null || value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

async function connectionView({ store, provider, overwriteEnabled }: DriveSyncService) {
  const connection = await store.connection();
  if (!connection)
    return { state: 'disconnected' as const, clientConfigured: provider.clientConfigured, notifications: false, overwriteEnabled };
  return {
    state: connection.status,
    clientConfigured: provider.clientConfigured,
    conditionalUpdate: connection.conditionalUpdate,
    overwriteEnabled,
    notifications:
      connection.status === 'active' &&
      Boolean(connection.channel?.resourceId) &&
      Date.parse(connection.channel?.expiresAt ?? '') > Date.now(),
    ...optional('retryAt', (connection.retryAt?.getTime() ?? 0) > Date.now() ? iso(connection.retryAt) : undefined),
    ...optional('lastSuccessAt', iso(connection.succeededAt)),
    ...optional('lastError', connection.lastError),
  };
}

async function workView(service: DriveSyncService, projectId: string) {
  const { store } = service;
  const connection = await connectionView(service);
  const work = await store.work(projectId);
  if (!work) return { projectId, connection };
  const files = (await store.files(projectId)).filter(row => !row.deleted);
  const views = files.map(row => ({
    documentId: row.documentId,
    title: row.title,
    name: row.name,
    fileUrl: `https://drive.google.com/file/d/${encodeURIComponent(row.fileId)}/view`,
    state: fileState(row, service.overwriteEnabled),
    ...optional('revisionId', row.headRevisionId),
    ...optional('remoteName', row.remoteName),
    ...(row.heldRevisionId ? { externalRejected: true } : {}),
    ...optional('candidateId', row.candidateId),
    ...optional('candidateKind', row.candidateKind),
    ...optional('error', row.lastError),
    ...optional('syncedAt', iso(row.syncedAt)),
  }));
  const events = (await store.events(projectId)).map(event => ({
    source: event.source,
    result: event.result,
    actorId: event.actorId,
    occurredAt: event.occurredAt.toISOString(),
    ...optional('documentId', event.documentId),
    ...optional('revisionId', event.revisionId),
  }));
  return {
    projectId,
    connection,
    link: {
      folderName: work.folderName,
      folderUrl: `https://drive.google.com/drive/folders/${encodeURIComponent(work.folderId)}`,
      autoApply: work.autoApply,
      paused: work.paused,
      version: work.version,
      ...optional('lastSuccessAt', iso(work.succeededAt)),
      counts: fileCounts(views.map(view => view.state)),
      files: views,
      incoming: (await store.incoming(projectId)).map(file => ({
        fileId: file.fileId,
        name: file.name,
        fileUrl: `https://drive.google.com/file/d/${encodeURIComponent(file.fileId)}/view`,
        detectedAt: file.detectedAt.toISOString(),
      })),
      chapters: await store.chapters(projectId),
      events,
    },
  };
}

export function createDriveSyncHandlers(deps: DriveSyncHandlerDependencies): Record<string, Handler> {
  const { persistence, betterAuth } = deps;

  const handle =
    (operation: (service: DriveSyncService, context: Context) => Promise<void>): Handler =>
    async context => {
      const { service } = deps;
      if (!service) return context.reject(503, 'DRIVE_SYNC_UNAVAILABLE', 'Google Drive sync is not available on this deployment');
      try {
        await operation(service, context);
      } catch (error) {
        if (error instanceof DriveSyncError) return context.reject(error.status, error.code, error.message);
        if (error instanceof DriveSyncSupersededError) return context.reject(409, 'DRIVE_SYNC_STALE', error.message);
        if (error instanceof DriveError) return context.reject(503, 'DRIVE_UNAVAILABLE', 'Google Drive could not complete the request');
        throw error;
      }
    };

  /** Granting or revoking access to the Google account needs a fresh Passkey session. */
  const requireFreshOwner = async (context: Context): Promise<boolean> => {
    const session = await betterAuth.checkOwnerSession(betterAuth.toHeaders(context.request.headers), { write: true, fresh: 'passkey' });
    if (session.status === 200) return true;
    context.reject(session.status, 'DRIVE_SYNC_REAUTHENTICATION_REQUIRED', 'Sign in again with a Passkey to change the connection');
    return false;
  };

  /** Start work that must not delay the response; the periodic worker repeats whatever fails here. */
  const background = (task: Promise<unknown>) =>
    void task.catch(error => console.error('Codexia Drive sync pass failed.', error instanceof Error ? error.name : 'unknown error'));

  const project = (context: Context) => context.params.projectId as string;
  const respond = async (service: DriveSyncService, context: Context, status = 200) =>
    context.json(status, await workView(service, project(context)));

  return {
    drive_sync_connection_get: handle(async (service, context) => context.json(200, await connectionView(service))),
    drive_sync_device_post: handle(async (service, context) => {
      const actorId = await context.requireAuthorSession();
      if (!(await requireFreshOwner(context))) return;
      const { clientId, clientSecret } = (context.parsedBody ?? {}) as { clientId?: string; clientSecret?: string };
      const client = clientId && clientSecret ? { clientId, clientSecret } : undefined;
      if (!client && !service.provider.clientConfigured)
        return context.reject(409, 'DRIVE_SYNC_CLIENT_REQUIRED', 'Enter the Google OAuth client ID and secret');
      context.json(200, await service.engine.startAuthorization(() => service.provider.startAuthorization(actorId, client)));
    }),
    drive_sync_device_poll_post: handle(async (service, context) => {
      const actorId = await context.requireAuthorSession();
      // This call stores the credential, so it needs the same fresh Passkey session as starting the flow.
      if (!(await requireFreshOwner(context))) return;
      const result = await service.provider.pollAuthorization(actorId, context.params.flowId as string);
      if (result.state === 'authorized') {
        const stored = await service.engine.completeAuthorization(context.params.flowId as string, result.credential);
        return context.json(200, { state: stored ? result.state : 'expired' });
      }
      context.json(200, result);
    }),
    drive_sync_device_delete: handle(async (service, context) => {
      const actorId = await context.requireAuthorSession();
      const flowId = context.params.flowId as string;
      await service.engine.cancelAuthorization(flowId, () => service.provider.cancelAuthorization(actorId, flowId));
      context.json(204, undefined);
    }),
    drive_sync_connection_delete: handle(async (service, context) => {
      if (!(await requireFreshOwner(context))) return;
      await service.engine.disconnect();
      context.json(204, undefined);
    }),
    drive_sync_works_get: handle(async (service, context) => {
      const works = await Promise.all(
        (await service.store.works()).map(async work => {
          const found = await persistence.read(reader => reader.getProject(work.projectId as ProjectId));
          const files = (await service.store.files(work.projectId)).filter(row => !row.deleted);
          return {
            projectId: work.projectId,
            title: found?.title ?? '',
            paused: work.paused,
            counts: fileCounts(files.map(row => fileState(row, service.overwriteEnabled))),
            ...optional('lastSuccessAt', iso(work.succeededAt)),
          };
        }),
      );
      context.json(200, { works });
    }),
    drive_sync_work_get: handle(async (service, context) => {
      // Opening a work asks for a prompt read of the change feed, at most once per interval however often it reloads.
      const connection = await service.store.connection();
      if (connection && Date.now() - (connection.polledAt?.getTime() ?? 0) > OPEN_REFRESH_MS) {
        await service.store.requestRun();
        background(service.engine.run());
      }
      await respond(service, context);
    }),
    drive_sync_work_post: handle(async (service, context) => {
      await service.engine.link(project(context), (context.parsedBody as { autoApply: boolean }).autoApply);
      background(service.engine.run());
      await respond(service, context);
    }),
    drive_sync_work_patch: handle(async (service, context) => {
      const body = context.parsedBody as { expectedVersion: number; autoApply?: boolean; paused?: boolean };
      if (!(await service.store.updateWork(project(context), body.expectedVersion, body.autoApply, body.paused)))
        return context.reject(409, 'DRIVE_SYNC_STALE', 'The settings changed; reload them');
      if (body.paused === false) background(service.engine.rescan(project(context)).then(() => service.engine.run()));
      await respond(service, context);
    }),
    drive_sync_work_delete: handle(async (service, context) => {
      await service.engine.unlink(project(context));
      context.json(204, undefined);
    }),
    drive_sync_run_post: handle(async (service, context) => {
      if (!(await service.store.work(project(context)))) return context.reject(404, 'DRIVE_SYNC_NOT_LINKED', 'The work is not linked');
      await service.store.retryFiles(project(context));
      await service.store.requestRun();
      background(service.engine.rescan(project(context)).then(() => service.engine.run()));
      await respond(service, context, 202);
    }),
    drive_sync_file_resolve_post: handle(async (service, context) => {
      const body = context.parsedBody as {
        action: Parameters<DriveSyncEngine['resolveFile']>[2];
        expectedRevisionId: string;
      };
      await service.engine.resolveFile(
        project(context),
        context.params.documentId as string,
        body.action,
        body.expectedRevisionId,
        await context.requireAuthorSession(),
      );
      background(service.engine.run());
      await respond(service, context);
    }),
    drive_sync_incoming_resolve_post: handle(async (service, context) => {
      const fileId = context.params.fileId as string;
      const body = context.parsedBody as { action: 'import' | 'ignore'; parentDocumentId?: string };
      const actorId = await context.requireAuthorSession();
      if (body.action === 'ignore') await service.store.ignoreIncoming(project(context), fileId);
      else if (!body.parentDocumentId) return context.reject(400, 'DRIVE_SYNC_CHAPTER_REQUIRED', 'Choose the chapter');
      else await service.engine.importFile(project(context), fileId, body.parentDocumentId, actorId);
      background(service.engine.run());
      await respond(service, context);
    }),
    drive_sync_candidate_get: handle(async (service, context) => {
      const projectId = project(context);
      const candidate = await service.store.candidate(projectId, context.params.candidateId as string);
      if (!candidate) return context.reject(404, 'DRIVE_SYNC_CANDIDATE_NOT_FOUND', 'External change was not found');
      const texts = await persistence.read(async reader => {
        const id = candidate.documentId as DocumentId;
        const document = await reader.getDocument(projectId as ProjectId, id);
        const read = (revisionId: string) => reader.getRevision(projectId as ProjectId, id, revisionId as RevisionId);
        return {
          document,
          current: document?.headRevisionId ? await read(document.headRevisionId) : undefined,
          base: candidate.baseRevisionId ? await read(candidate.baseRevisionId) : undefined,
        };
      });
      const { document, current, base } = texts;
      if (!document || !current) return context.reject(404, 'DRIVE_SYNC_DOCUMENT_NOT_FOUND', 'Document was not found');
      const merged = base
        ? mergeMarkdown(base.markdown.replace(/\r\n/gu, '\n'), current.markdown.replace(/\r\n/gu, '\n'), candidate.markdown)
        : undefined;
      // The editors that resolve conflicts produce LF line breaks, so every side is compared with the same ones.
      const lf = (text: string) => text.replace(/\r\n/gu, '\n');
      context.json(200, {
        candidateId: candidate.id,
        documentId: candidate.documentId,
        title: document.title,
        kind: candidate.kind,
        status: candidate.status,
        ...optional('base', base && { revisionId: base.id, markdown: lf(base.markdown) }),
        current: { revisionId: current.id, markdown: lf(current.markdown) },
        external: candidate.markdown,
        ...optional('merged', merged),
        detectedAt: candidate.detectedAt.toISOString(),
      });
    }),
    drive_sync_candidate_apply_post: handle(async (service, context) => {
      const body = context.parsedBody as { expectedRevisionId: string; markdown: string };
      await service.engine.applyCandidate(
        project(context),
        context.params.candidateId as string,
        body.expectedRevisionId,
        body.markdown,
        await context.requireAuthorSession(),
      );
      background(service.engine.run());
      await respond(service, context);
    }),
    drive_sync_candidate_reject_post: handle(async (service, context) => {
      await service.engine.rejectCandidate(project(context), context.params.candidateId as string, await context.requireAuthorSession());
      await respond(service, context);
    }),
    drive_sync_notification_post: handle(async (service, context) => {
      const header = (name: string) => {
        const value = context.request.headers[name];
        return typeof value === 'string' ? value : '';
      };
      const accepted = await service.engine.notified(
        header('x-goog-channel-id'),
        header('x-goog-channel-token'),
        header('x-goog-resource-id'),
      );
      if (!accepted) return context.reject(404, 'DRIVE_SYNC_CHANNEL_NOT_FOUND', 'Unknown notification channel');
      background(service.engine.run());
      context.json(204, undefined);
    }),
  };
}
