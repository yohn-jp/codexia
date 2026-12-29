import type { ActionDescriptor, ActionResult, ChangeProposal, ModuleActionContext, SnapshotId } from '@codexia/contracts';
import { discloseResult } from '@codexia/module-runtime';
import type { JobHistoryStore } from '../../job-history-store.js';
import type { ActionHostFactory } from '../action-host.js';
import type { Handler, RuntimeHttpHost } from '../handler-context.js';
import { httpFailure, isRecord, requirePathParam } from '../http-support.js';
import type { ProjectAccess } from '../project-access.js';

// Action discovery and invocation. Core actions run in-process; module actions go through the runtime with the admitted host context.
export interface ProjectActionHandlerDependencies {
  runtime: RuntimeHttpHost;
  actionHost: ActionHostFactory;
  freshReader: ProjectAccess['freshReader'];
  jobHistory: JobHistoryStore;
  asyncDomainJobControllers: Set<AbortController>;
}

export function createProjectActionHandlers(deps: ProjectActionHandlerDependencies): Record<string, Handler> {
  const { runtime, actionHost, freshReader, jobHistory, asyncDomainJobControllers } = deps;
  const listActionDescriptors = async (
    projectId: string,
    signal: AbortSignal,
    source: ChangeProposal['source'],
    allowedEffects?: readonly ActionDescriptor['effect'][],
    allowedProjectIds?: readonly string[],
    resolveNativeProposalActor?: () => Promise<string>,
    resolvePublishingAuthor?: () => Promise<string>,
  ): Promise<ActionDescriptor[]> => {
    const reader = await freshReader(projectId);
    return runtime.listActions(
      actionHost(
        projectId,
        reader,
        signal,
        source,
        'owner',
        undefined,
        undefined,
        'owner',
        allowedEffects,
        allowedProjectIds,
        resolveNativeProposalActor,
        false,
        resolvePublishingAuthor,
      ),
    );
  };
  return {
    project_actions_get: async ({
      signal,
      projectId,
      isBearer,
      allowedProjectIds,
      mcpAllowedEffects,
      resolveNativeProposalActor,
      resolvePublishingAuthor,
      json,
    }) => {
      json(200, {
        actions: await listActionDescriptors(
          projectId,
          signal,
          isBearer ? 'mcp' : 'author',
          mcpAllowedEffects,
          allowedProjectIds,
          resolveNativeProposalActor,
          resolvePublishingAuthor,
        ),
      });
      return;
    },
    project_action_post: async ({
      request,
      response,
      parsedBody,
      params,
      signal,
      projectId,
      isAuthor,
      isBearer,
      canReviewPrivateChangeSets,
      admittedMcpClient,
      member,
      commit,
      allowedProjectIds,
      mcpAllowedEffects,
      requireMcpEffect,
      requireCurrentMcpAssignment,
      authorizeActionProposal,
      resolveNativeProposalActor,
      resolvePublishingAuthor,
      withCoauthorGrant,
      json,
    }) => {
      const body = parsedBody;
      if (!isRecord(body) || !('input' in body)) throw httpFailure(400, 'INVALID_ACTION', 'Action input is required');
      const actionId = requirePathParam(params, 'actionId');
      if (isBearer && actionId.startsWith('assistant.')) {
        throw httpFailure(403, 'external_agent_assistant_denied', 'External agents cannot invoke Assistant');
      }
      const descriptors = await listActionDescriptors(
        projectId,
        signal,
        isBearer || requirePathParam(params, 'actionId').startsWith('mcp.') ? 'mcp' : 'author',
        mcpAllowedEffects,
        allowedProjectIds,
        resolveNativeProposalActor,
        resolvePublishingAuthor,
      );
      const descriptor = descriptors.find(item => item.id === actionId);
      if (!descriptor && admittedMcpClient) {
        const completeDescriptors = await listActionDescriptors(
          projectId,
          signal,
          'mcp',
          undefined,
          allowedProjectIds,
          resolveNativeProposalActor,
        );
        const requestedDescriptor = completeDescriptors.find(item => item.id === actionId);
        if (requestedDescriptor) requireMcpEffect(requestedDescriptor.effect);
      }
      if (!descriptor) throw httpFailure(404, 'ACTION_NOT_FOUND', `Action ${actionId} is unavailable`);
      if (isBearer && !['read', 'compute', 'propose'].includes(descriptor.effect))
        throw httpFailure(403, 'BEARER_EFFECT_DENIED', 'Bearer credentials may only invoke read, compute, and propose actions');
      requireMcpEffect(descriptor.effect);
      let boundSnapshot: SnapshotId | undefined;
      if (body.snapshot !== undefined) {
        const selected = body.snapshot;
        if (
          !isRecord(selected) ||
          selected.projectId !== projectId ||
          !Number.isSafeInteger(selected.projectVersion) ||
          (selected.projectVersion as number) < 1
        ) {
          throw httpFailure(400, 'INVALID_SNAPSHOT', 'A project-bound PostgreSQL version is required');
        }
        boundSnapshot = selected as unknown as SnapshotId;
      }
      const reader = await freshReader(projectId, boundSnapshot);
      const source =
        descriptor.module === 'core' ? (isBearer ? 'mcp' : 'author') : isBearer || descriptor.module === 'mcp' ? 'mcp' : 'module';
      const prefer = request.headers.prefer;
      const respondAsyncRequested =
        isAuthor &&
        (Array.isArray(prefer) ? prefer : [prefer ?? ''])
          .flatMap(value => value.split(','))
          .some(value => value.trim().toLowerCase() === 'respond-async');
      const jobController = respondAsyncRequested && descriptor.module !== 'core' ? new AbortController() : undefined;
      let domainJobId: string | undefined;
      let resolveDomainJobStart!: (id: string) => void;
      const domainJobStarted = new Promise<string>(resolveStarted => {
        resolveDomainJobStart = resolveStarted;
      });
      const abortBeforeAcceptance = (): void => {
        if (!domainJobId) jobController?.abort(signal.reason ?? new Error('The action request was cancelled before job registration'));
      };
      if (jobController) {
        asyncDomainJobControllers.add(jobController);
        if (signal.aborted) abortBeforeAcceptance();
        else signal.addEventListener('abort', abortBeforeAcceptance, { once: true });
      }
      const actionSignal = jobController?.signal ?? signal;
      const host = actionHost(
        projectId,
        reader,
        actionSignal,
        source,
        'owner',
        id => {
          domainJobId = id;
          signal.removeEventListener('abort', abortBeforeAcceptance);
          resolveDomainJobStart(id);
        },
        authorizeActionProposal,
        member?.userId ?? 'owner',
        mcpAllowedEffects,
        allowedProjectIds,
        resolveNativeProposalActor,
        canReviewPrivateChangeSets,
        resolvePublishingAuthor,
        withCoauthorGrant,
        admittedMcpClient,
        boundSnapshot !== undefined,
        requireCurrentMcpAssignment,
      );
      if (member && respondAsyncRequested) {
        const propose = host.propose;
        // An accepted job outlives the request's member lock, so its proposal takes the lock and reads the assignment again.
        host.propose = (...proposal) =>
          domainJobId
            ? commit(async () => {
                await authorizeActionProposal();
                return propose(...proposal);
              })
            : propose(...proposal);
      }
      if (descriptor.module === 'core') {
        const coreAction = host.actions?.find(({ action }) => action.id === descriptor.id)?.action;
        if (!coreAction) throw httpFailure(404, 'ACTION_NOT_FOUND', `Action ${actionId} is unavailable`);
        const moduleContext: ModuleActionContext = {
          projectId,
          reader,
          signal,
          invoke: async () => ({
            ok: false,
            snapshot: reader.snapshot,
            error: { code: 'ACTION_UNAVAILABLE', message: 'Core host actions cannot dispatch module actions', retryable: false },
          }),
          listActions: async () => descriptors,
          linkedReader: async (repositoryId: string) => {
            if (!host.linkedReader) throw new Error('Linked repository readers are not available');
            return host.linkedReader(repositoryId);
          },
          propose: async (operations, evidence, proposalId) => {
            if (coreAction.effect !== 'propose')
              throw httpFailure(403, 'ACTION_EFFECT_DENIED', 'Read-only Core actions cannot propose changes');
            return host.propose(operations, evidence, proposalId, signal);
          },
          runJob: async request => ({
            ok: false,
            id: request.id,
            snapshot: reader.snapshot,
            error: { code: 'ACTION_EFFECT_DENIED', message: 'Core host actions cannot run jobs', retryable: false },
          }),
        };
        let input: unknown;
        try {
          input = coreAction.inputSchema.parse(body.input);
        } catch (error) {
          json(200, {
            ok: false,
            snapshot: reader.snapshot,
            error: {
              code: 'invalid_action_input',
              message: error instanceof Error ? error.message.slice(0, 512) : 'Action input is invalid',
              retryable: false,
            },
          } satisfies ActionResult);
          return;
        }
        let result = await coreAction.invoke(input, moduleContext);
        if (result.ok) {
          try {
            result = { ...result, data: coreAction.outputSchema.parse(result.data) };
          } catch (error) {
            result = {
              ok: false,
              snapshot: reader.snapshot,
              error: {
                code: 'invalid_action_result',
                message: error instanceof Error ? error.message.slice(0, 512) : 'Action result is invalid',
                retryable: false,
              },
            };
          }
        }
        // Core actions answer here without the runtime, so this route is their client boundary.
        json(200, discloseResult(result, coreAction.effect, host));
        return;
      }
      const invocation = runtime.invokeAction(descriptor.module, actionId, body.input, host);
      const settledInvocation = invocation.then(
        result => ({ kind: 'result' as const, result }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
      if (jobController) {
        void settledInvocation.then(() => {
          asyncDomainJobControllers.delete(jobController);
          signal.removeEventListener('abort', abortBeforeAcceptance);
        });
      }
      if (respondAsyncRequested) {
        const outcome = await Promise.race([
          domainJobStarted.then(id => ({ kind: 'started' as const, id })),
          settledInvocation.then(settled => ({ kind: 'settled' as const, settled })),
        ]);
        if (outcome.kind === 'started') {
          const job = await jobHistory.getJob(outcome.id);
          if (!job) throw httpFailure(503, 'JOB_HISTORY_UNAVAILABLE', 'The registered job could not be read back');
          response.setHeader('X-Codexia-Job-Id', job.id);
          response.setHeader('Location', `/api/jobs/${encodeURIComponent(job.id)}`);
          response.setHeader('Preference-Applied', 'respond-async');
          json(202, job);
          return;
        }
        if (outcome.settled.kind === 'error') throw outcome.settled.error;
        if (domainJobId) response.setHeader('X-Codexia-Job-Id', domainJobId);
        json(200, outcome.settled.result);
        return;
      }
      const outcome = await settledInvocation;
      if (outcome.kind === 'error') throw outcome.error;
      if (domainJobId) response.setHeader('X-Codexia-Job-Id', domainJobId);
      json(200, outcome.result);
      return;
    },
  };
}
