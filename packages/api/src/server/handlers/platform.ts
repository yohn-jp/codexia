import { CONTRACT_VERSION, type ModuleStatus } from '@codexia/contracts';
import type { Persistence } from '@codexia/persistence-contracts';
import type { EventStreams } from '../../event-streams.js';
import type { JobHistoryStore } from '../../job-history-store.js';
import { type MemberAccessStore, permittedProjectIds } from '../../member-access.js';
import type { Handler, RuntimeHttpHost } from '../handler-context.js';
import { httpFailure, isHttpFailure, requirePathParam } from '../http-support.js';
import { type ServerLifecycle, startupMark } from '../lifecycle.js';

// Liveness, readiness, release identity, owner job history/inbox and module-runtime metadata routes.
export interface PlatformHandlerDependencies {
  persistence: Persistence;
  lifecycle: ServerLifecycle;
  profileStartup: boolean;
  profile: string;
  apiVersion: string;
  standaloneIdentity: { version: string; apiEpoch: number } | undefined;
  runtime: RuntimeHttpHost;
  jobHistory: JobHistoryStore;
  projectEventStreams: EventStreams;
  jobEventStreams: EventStreams;
  memberAccess?: MemberAccessStore;
}

async function postgresReady(persistence: Persistence | undefined): Promise<boolean> {
  if (!persistence?.checkHealth) return false;
  try {
    await persistence.checkHealth();
    return true;
  } catch {
    return false;
  }
}

export function createPlatformHandlers(deps: PlatformHandlerDependencies): Record<string, Handler> {
  const {
    persistence,
    lifecycle,
    profileStartup,
    profile,
    apiVersion,
    standaloneIdentity,
    runtime,
    jobHistory,
    projectEventStreams,
    jobEventStreams,
    memberAccess,
  } = deps;
  const enabledStatuses = async (): Promise<ModuleStatus[]> => runtime.statuses();
  const activateEnabled = async (): Promise<void> => {
    for (const status of await enabledStatuses()) {
      if (status.availability === 'enabled-idle' || status.availability === 'active') await runtime.activate(status.id);
    }
  };
  return {
    api_health_get: async ({ json }) => {
      json(200, { status: 'ok' });
      return;
    },
    api_ready_get: async ({ json }) => {
      const databaseReady = await postgresReady(persistence);
      const ready = !lifecycle.shuttingDown && databaseReady;
      json(ready ? 200 : 503, { ok: ready, pendingRequests: lifecycle.activeRequests, persistenceReady: databaseReady });
      return;
    },
    health_live_get: async ({ json }) => {
      json(200, { ok: true });
      return;
    },
    health_ready_get: async ({ json }) => {
      if (profileStartup && !lifecycle.startupReadinessEntered) {
        lifecycle.startupReadinessEntered = true;
        startupMark('readiness_entered');
      }
      const databaseReady = await postgresReady(persistence);
      const ready = !lifecycle.shuttingDown && databaseReady;
      if (profileStartup && ready && !lifecycle.startupReadyObserved) {
        lifecycle.startupReadyObserved = true;
        startupMark('first_ready');
      }
      json(ready ? 200 : 503, { ok: ready, pendingRequests: lifecycle.activeRequests, persistenceReady: databaseReady });
      return;
    },
    health_startup_get: async ({ json }) => {
      json(lifecycle.started && !lifecycle.closed ? 200 : 503, { ok: lifecycle.started && !lifecycle.closed, started: lifecycle.started });
      return;
    },
    api_version_get: async ({ json }) => {
      json(200, {
        name: 'codexia',
        version: apiVersion,
        contractVersion: CONTRACT_VERSION,
        ...(standaloneIdentity ? { apiEpoch: standaloneIdentity.apiEpoch } : {}),
        profile,
        auth: ['oauth-owner', 'oauth-mcp'],
        runtime: {
          name: '@codexia/module-runtime',
          contractVersion: CONTRACT_VERSION,
          ...(runtime.metadata ? { metadata: runtime.metadata() } : {}),
        },
        modules: await enabledStatuses(),
      });
      return;
    },
    api_session_get: async ({ requireAuthorSession, ownerId, member, response, json }) => {
      await requireAuthorSession();
      response.setHeader('Cache-Control', 'no-store');
      json(200, {
        authenticated: true,
        ownerId,
        // The author scope names the single deployment data set; `member` describes an additional user's limits.
        authorScope: 'owner',
        ...(member
          ? {
              member: {
                userId: member.userId,
                createProjects: member.createProjects,
                projects: [...member.projects].map(([projectId, permissions]) => ({ projectId, permissions: [...permissions] })),
              },
            }
          : {}),
      });
      return;
    },
    project_events_get: async ({ response, reply, admittedMcpClient, streamAuthorization }) => {
      if (admittedMcpClient)
        throw httpFailure(
          403,
          'OAUTH_MCP_PROJECT_EVENTS_DENIED',
          'Standalone MCP clients cannot subscribe to the owner-wide project event stream',
        );
      if (projectEventStreams.full) throw httpFailure(503, 'PROJECT_EVENT_STREAM_LIMIT', 'Too many project event streams are open');
      if (!streamAuthorization) throw httpFailure(401, 'UNAUTHORIZED', 'Authentication required');
      reply.hijack();
      projectEventStreams.open(response, 'no-store', undefined, streamAuthorization);
      return;
    },
    job_events_get: async ({ response, reply, isAuthor, member, reject, streamAuthorization }) => {
      if (!isAuthor) {
        reject(403, 'AUTHOR_SESSION_REQUIRED', 'Job events require an owner identity');
        return;
      }
      if (jobEventStreams.full) throw httpFailure(503, 'JOB_EVENT_STREAM_LIMIT', 'Too many job event streams are open');
      if (!streamAuthorization) {
        reject(401, 'UNAUTHORIZED', 'Authentication required');
        return;
      }
      reply.hijack();
      const userId = member?.userId;
      jobEventStreams.open(
        response,
        'no-cache',
        ': ok\n\n',
        streamAuthorization,
        userId === undefined
          ? undefined
          : async jobId => {
              const current = await memberAccess?.read(userId);
              return current !== undefined && (await jobHistory.getJob(jobId, permittedProjectIds(current))) !== undefined;
            },
      );
      return;
    },
    jobs_list_get: async ({ isAuthor, allowedProjectIds, json, reject }) => {
      if (!isAuthor) {
        reject(403, 'AUTHOR_SESSION_REQUIRED', 'Job history requires an owner identity');
        return;
      }
      try {
        json(200, await jobHistory.listJobs(allowedProjectIds));
      } catch {
        throw httpFailure(503, 'JOB_HISTORY_UNAVAILABLE', 'Job history is temporarily unavailable');
      }
      return;
    },
    inbox_list_get: async ({ query, isAuthor, allowedProjectIds, json, reject }) => {
      if (!isAuthor) {
        reject(403, 'AUTHOR_SESSION_REQUIRED', 'Inbox requires an owner identity');
        return;
      }
      try {
        json(
          200,
          await jobHistory.listInbox({
            unreadOnly: query.get('unread') === '1',
            ...(allowedProjectIds ? { projectIds: allowedProjectIds } : {}),
          }),
        );
      } catch {
        throw httpFailure(503, 'JOB_HISTORY_UNAVAILABLE', 'Inbox is temporarily unavailable');
      }
      return;
    },
    inbox_read_all_post: async ({ requireAuthorSession, allowedProjectIds, json }) => {
      await requireAuthorSession();
      try {
        json(200, { marked: await jobHistory.markAllInboxRead(allowedProjectIds) });
      } catch {
        throw httpFailure(503, 'JOB_HISTORY_UNAVAILABLE', 'Inbox is temporarily unavailable');
      }
      return;
    },
    job_get: async ({ params, isAuthor, allowedProjectIds, json, reject }) => {
      if (!isAuthor) {
        reject(403, 'AUTHOR_SESSION_REQUIRED', 'Job history requires an owner identity');
        return;
      }
      const jobId = requirePathParam(params, 'jobId');
      try {
        const job = await jobHistory.getJob(jobId, allowedProjectIds);
        if (!job) throw httpFailure(404, 'JOB_NOT_FOUND', 'Job was not found');
        json(200, job);
      } catch (error) {
        if (isHttpFailure(error)) throw error;
        throw httpFailure(503, 'JOB_HISTORY_UNAVAILABLE', 'Job history is temporarily unavailable');
      }
      return;
    },
    inbox_item_read_post: async ({ params, requireAuthorSession, allowedProjectIds, json }) => {
      await requireAuthorSession();
      const inboxId = requirePathParam(params, 'inboxId');
      try {
        const item = await jobHistory.markInboxRead(inboxId, allowedProjectIds);
        if (!item) throw httpFailure(404, 'INBOX_ITEM_NOT_FOUND', 'Inbox item was not found');
        json(200, { item });
      } catch (error) {
        if (isHttpFailure(error)) throw error;
        throw httpFailure(503, 'JOB_HISTORY_UNAVAILABLE', 'Inbox is temporarily unavailable');
      }
      return;
    },
    project_modules_get: async ({ json }) => {
      json(200, await enabledStatuses());
      return;
    },
    project_contributions_get: async ({ json }) => {
      await activateEnabled();
      const contributions = (await enabledStatuses())
        .filter(status => status.availability === 'enabled-idle' || status.availability === 'active')
        .flatMap(status => runtime.contributions(status.id));
      json(200, contributions);
      return;
    },
  };
}
