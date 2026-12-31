import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import type { Persistence } from '@codexia/persistence-contracts';
import { DriveError } from '../../drive-sync/drive-client.js';
import { type DriveSyncEngine, DriveSyncError } from '../../drive-sync/engine.js';
import type { httpContract } from '../../http-contract.js';
import { httpContractAdmission } from '../../http-contract.js';
import { generateOpenWorkZip, OPEN_WORK_EXPORT_GENERATE_MS, OPEN_WORK_EXPORT_SEND_MS, WorkArchiveError } from '../../open-work-export.js';
import { handlePersistenceOperation } from '../../persistence-routes.js';
import type { AdmitRequest, Handler } from '../handler-context.js';
import type { ProjectAccess } from '../project-access.js';

let openWorkExportInProgress = false;

// Direct persistence API handlers. The generated operation id selects the handler; admission already ran.
export interface PersistenceHandlerDependencies {
  persistence: Persistence;
  access: Pick<ProjectAccess, 'findAuthorizedProject'>;
  admit: AdmitRequest;
  driveSync?: Pick<DriveSyncEngine, 'decideProposal'>;
}

const changeSetDecisions = new Set(['persistence_changeset_approve_post', 'persistence_changeset_apply_post']);

export function createPersistenceHandlers(deps: PersistenceHandlerDependencies) {
  const { persistence, admit } = deps;
  const { findAuthorizedProject } = deps.access;
  const persistenceHandler =
    (route: (typeof httpContract.routes)[number]): Handler =>
    async context => {
      const { limit: queryLimit } = context.reply.request.query as { limit?: number };
      const operation = () =>
        handlePersistenceOperation(route.operationId, {
          persistence,
          params: context.params,
          query: context.query,
          queryLimit,
          body: context.parsedBody,
          requestHeaders: context.request.headers,
          canReviewPrivateChangeSets: context.canReviewPrivateChangeSets,
          allowedProjectIds: context.allowedProjectIds,
          memberUserId: context.member?.userId,
          requireAuthor: context.requireAuthorSession,
        });
      // Drive proposals are Owner-only, so another principal is left to the ordinary not-found answer.
      let result: Awaited<ReturnType<typeof operation>>;
      if (deps.driveSync && !context.member && changeSetDecisions.has(route.operationId)) {
        await context.requireAuthorSession();
        try {
          result = await deps.driveSync.decideProposal(context.projectId, context.params.changeSetId as string, operation);
        } catch (error) {
          if (error instanceof DriveSyncError) return context.reject(error.status, error.code, error.message);
          if (error instanceof DriveError) return context.reject(503, 'DRIVE_UNAVAILABLE', 'Google Drive could not complete the request');
          throw error;
        }
      } else result = await operation();
      context.json(result.status, result.body);
    };
  const openWorkExport: Handler = async context => {
    await context.requireAuthorSession();
    const projectId = context.projectId.toLowerCase() as import('@codexia/persistence-contracts').ProjectId;
    if (!persistence) return context.reject(503, 'PERSISTENCE_UNAVAILABLE', 'PostgreSQL persistence is not ready');
    if (!(await findAuthorizedProject(projectId))) return context.reject(404, 'WORK_NOT_FOUND', 'Work was not found');
    if (openWorkExportInProgress) return context.reject(503, 'OPEN_WORK_EXPORT_BUSY', 'An export is already in progress');
    openWorkExportInProgress = true;
    const generationDeadline = AbortSignal.timeout(OPEN_WORK_EXPORT_GENERATE_MS);
    const generateSignal = AbortSignal.any([context.signal, generationDeadline]);
    let archive: Awaited<ReturnType<typeof generateOpenWorkZip>> | undefined;
    try {
      archive = await generateOpenWorkZip(persistence, projectId, generateSignal);
      generateSignal.throwIfAborted();
      const completed = new AbortController();
      try {
        const reauthorize = (async () => {
          const fresh = await admit(
            context.request,
            context.response,
            context.params,
            context.query,
            'persistence',
            generateSignal,
            httpContractAdmission('persistence_project_open_export_get'),
          );
          await fresh.requireAuthorSession();
          return findAuthorizedProject(projectId, undefined, generateSignal);
        })();
        const timeout = once(generateSignal, 'abort', { signal: completed.signal }).then(() => generateSignal.throwIfAborted());
        if (!(await Promise.race([reauthorize, timeout]))) return context.reject(404, 'WORK_NOT_FOUND', 'Work was not found');
      } finally {
        completed.abort();
      }
      generateSignal.throwIfAborted();
      context.response.statusCode = 200;
      context.response.setHeader('Content-Type', 'application/zip');
      context.response.setHeader('Content-Disposition', `attachment; filename="codexia-work-${projectId}.zip"`);
      context.response.setHeader('Content-Length', archive.bytes);
      context.response.setHeader('Cache-Control', 'private, no-store, no-transform');
      const sendSignal = AbortSignal.any([context.signal, AbortSignal.timeout(OPEN_WORK_EXPORT_SEND_MS)]);
      context.reply.hijack();
      await pipeline(archive.createReadStream(), context.response, { signal: sendSignal });
    } catch (error) {
      // An unsent response must still be answered; a handler that sends nothing would hold the reply open.
      if (context.signal.aborted)
        return context.reply.sent ? undefined : context.reject(499, 'ACTION_CANCELLED', 'Export request was cancelled');
      if (generationDeadline.aborted && !context.reply.sent)
        return context.reject(503, 'OPEN_WORK_EXPORT_TIMEOUT', 'The export could not be completed before its generation deadline');
      if (error instanceof WorkArchiveError && !context.reply.sent) return context.reject(error.status, error.code, error.message);
      throw error;
    } finally {
      try {
        await archive?.dispose();
      } finally {
        openWorkExportInProgress = false;
      }
    }
  };
  return { persistenceHandler, openWorkExport };
}
