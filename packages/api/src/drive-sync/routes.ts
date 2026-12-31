import type { Persistence, ProjectId } from '@codexia/persistence-contracts';
import type { createBetterAuthRuntime } from '../better-auth.js';
import type { Handler } from '../server/handler-context.js';
import { DriveError, type DriveProvider } from './drive-client.js';
import { type DriveSyncEngine, DriveSyncError, isPublished } from './engine.js';
import { type DriveSyncStore, DriveSyncSupersededError, type FileRow } from './store.js';

/** HTTP operations of the Drive publication. Admission (Owner only) already ran. */

export interface DriveSyncService {
  store: DriveSyncStore;
  engine: DriveSyncEngine;
  provider: DriveProvider;
}

export interface DriveSyncHandlerDependencies {
  service: DriveSyncService | undefined;
  persistence: Persistence;
  betterAuth: ReturnType<typeof createBetterAuthRuntime>;
}

type Context = Parameters<Handler>[0];

export function fileState(row: FileRow): 'synced' | 'pending' | 'failed' {
  if (row.error && isPublished(row)) return 'failed';
  return isPublished(row) ? 'synced' : 'pending';
}

export function fileCounts(all: readonly ReturnType<typeof fileState>[]) {
  const count = (state: ReturnType<typeof fileState>) => all.filter(value => value === state).length;
  return { total: all.length, synced: count('synced'), pending: count('pending'), failed: count('failed') };
}

const iso = (value: Date | null | undefined) => value?.toISOString();
const optional = <K extends string, V>(key: K, value: V | null | undefined) =>
  (value === null || value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

async function connectionView({ store, provider }: DriveSyncService) {
  const connection = await store.connection();
  if (!connection) return { state: 'disconnected' as const, clientConfigured: provider.clientConfigured };
  return {
    state: connection.status,
    clientConfigured: provider.clientConfigured,
    ...optional('retryAt', (connection.retryAt?.getTime() ?? 0) > Date.now() ? iso(connection.retryAt) : undefined),
    ...optional('lastError', connection.lastError),
  };
}

async function workView(service: DriveSyncService, projectId: string) {
  const { store } = service;
  const connection = await connectionView(service);
  const work = await store.work(projectId);
  if (!work) return { projectId, connection };
  const files = (await store.files(projectId)).map(row => ({
    documentId: row.documentId,
    title: row.title,
    state: fileState(row),
    ...optional('fileUrl', row.fileId && `https://docs.google.com/document/d/${encodeURIComponent(row.fileId)}/edit`),
    ...optional('error', row.error),
    ...optional('syncedAt', iso(row.syncedAt)),
  }));
  return {
    projectId,
    connection,
    link: {
      folderName: work.folderName,
      folderUrl: `https://drive.google.com/drive/folders/${encodeURIComponent(work.folderId)}`,
      paused: work.paused,
      version: work.version,
      ...optional('lastSuccessAt', iso(work.succeededAt)),
      counts: fileCounts(files.map(file => file.state)),
      files,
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
          return {
            projectId: work.projectId,
            title: found?.title ?? '',
            paused: work.paused,
            counts: fileCounts((await service.store.files(work.projectId)).map(fileState)),
            ...optional('lastSuccessAt', iso(work.succeededAt)),
          };
        }),
      );
      context.json(200, { works });
    }),
    drive_sync_work_get: handle(async (service, context) => respond(service, context)),
    drive_sync_work_post: handle(async (service, context) => {
      await service.engine.link(project(context));
      background(service.engine.run());
      await respond(service, context);
    }),
    drive_sync_work_patch: handle(async (service, context) => {
      const body = context.parsedBody as { expectedVersion: number; paused?: boolean };
      if (!(await service.store.updateWork(project(context), body.expectedVersion, body.paused)))
        return context.reject(409, 'DRIVE_SYNC_STALE', 'The settings changed; reload them');
      background(service.engine.run());
      await respond(service, context);
    }),
    drive_sync_work_delete: handle(async (service, context) => {
      await service.store.deleteWork(project(context));
      context.json(204, undefined);
    }),
    drive_sync_run_post: handle(async (service, context) => {
      if (!(await service.store.requestCheck(project(context))))
        return context.reject(404, 'DRIVE_SYNC_NOT_LINKED', 'The work is not linked');
      background(service.engine.run());
      await respond(service, context, 202);
    }),
  };
}
