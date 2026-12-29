import type { LocalInference } from '@codexia/contracts';
import type { EventStreamAuthorization } from '../../auth-credentials.js';
import type { FastifyHttpContributionRoute } from '../../http-contributions.js';
import type { ActionHostFactory } from '../action-host.js';
import type { Handler, RuntimeHttpHost } from '../handler-context.js';
import { httpFailure, isRecord } from '../http-support.js';
import type { ProjectAccess } from '../project-access.js';
import { createWebRequest, serveModuleResponse } from '../web-bridge.js';

// HTTP contributions declared by trusted modules. The route is registered explicitly in server.ts and admitted before this runs.
export interface ContributionHandlerDependencies {
  runtime: RuntimeHttpHost;
  actionHost: ActionHostFactory;
  access: Pick<ProjectAccess, 'findAuthorizedProject' | 'freshReader'>;
  localInferenceForProject?: (
    projectId: string,
    authorization?: EventStreamAuthorization,
    memberUserId?: string,
  ) => LocalInference | undefined;
  trustProxy: boolean;
  /** Subscriber identity for MCP Events; null when the client may not subscribe to this project. */
  eventPrincipalFor?: (clientId: string, userId: string, projectId: string) => Promise<string | null>;
}

export type ContributionInvoker = (
  contribution: Pick<FastifyHttpContributionRoute, 'moduleId' | 'contributionId' | 'effect' | 'access' | 'relativePath'>,
  mcpStreamableRoute: boolean,
) => Handler;

export function createContributionInvoker(deps: ContributionHandlerDependencies): ContributionInvoker {
  const { runtime, actionHost, localInferenceForProject, trustProxy, eventPrincipalFor } = deps;
  const { findAuthorizedProject, freshReader } = deps.access;
  return (
    contribution: Pick<FastifyHttpContributionRoute, 'moduleId' | 'contributionId' | 'effect' | 'access' | 'relativePath'>,
    mcpStreamableRoute: boolean,
  ): Handler =>
    async ({
      request,
      reply,
      response,
      params,
      projectId,
      projectSelectionRequired,
      isAuthor,
      admittedMcpClient,
      member,
      allowedProjectIds,
      isBearer,
      requireMcpEffect,
      requireCurrentMcpAssignment,
      mcpAllowedEffects,
      authorizeActionProposal,
      resolveNativeProposalActor,
      canReviewPrivateChangeSets,
      resolvePublishingAuthor,
      withCoauthorGrant,
      signal,
      parsedBody,
    }) => {
      if (signal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Module request was cancelled');
      const { moduleId, contributionId, effect } = contribution;
      const relativePath = contribution.relativePath
        .split('/')
        .map(segment => {
          if (!segment.startsWith(':')) return segment;
          const param = params[segment.slice(1)];
          if (!param || !/^[A-Za-z0-9._~-]{1,256}$/u.test(param))
            throw httpFailure(404, 'MODULE_ROUTE_UNAVAILABLE', 'Module route is unavailable');
          return param;
        })
        .join('/');
      try {
        await runtime.activate(moduleId);
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (code === 'module_disabled' || code === 'redeployment_required' || code === 'unknown_module_id') {
          throw httpFailure(404, 'MODULE_ROUTE_UNAVAILABLE', 'Module route is unavailable');
        }
        throw error;
      }
      if (contribution.access === 'public') {
        if (!(await findAuthorizedProject(projectId))) throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Public project was not found');
        if (!runtime.invokeHttp)
          throw httpFailure(503, 'MODULE_HTTP_UNAVAILABLE', 'The runtime does not support HTTP module contributions');
        const reader = await freshReader(projectId);
        const host = actionHost(projectId, reader, signal, 'module', 'public');
        const result = await runtime.invokeHttp(
          moduleId,
          contributionId,
          createWebRequest(request, parsedBody, signal, trustProxy, relativePath),
          host,
        );
        if (signal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Module request was cancelled');
        reply.hijack();
        await serveModuleResponse(result, response, signal, true);
        return;
      }
      if (admittedMcpClient && moduleId !== 'mcp') {
        throw httpFailure(403, 'OAUTH_MCP_MODULE_DENIED', 'Standalone MCP clients may only use the MCP transport route');
      }
      if (!runtime.invokeHttp) throw httpFailure(503, 'MODULE_HTTP_UNAVAILABLE', 'The runtime does not support HTTP module contributions');
      if (admittedMcpClient && !mcpStreamableRoute) requireMcpEffect(effect);
      const reader = await freshReader(projectId);
      let domainJobId: string | undefined;
      const host = actionHost(
        projectId,
        reader,
        signal,
        isBearer || moduleId === 'mcp' ? 'mcp' : 'module',
        'owner',
        id => {
          domainJobId = id;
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
        false,
        requireCurrentMcpAssignment,
      );
      if (projectSelectionRequired) host.projectSelectionRequired = true;
      if (admittedMcpClient) host.mcpDelegations = admittedMcpClient.delegations;
      // The SDK may return a streaming Response before the tool has completed.
      if (mcpStreamableRoute && admittedMcpClient) host.authorizeResult = requireCurrentMcpAssignment;
      if (
        mcpStreamableRoute &&
        !projectSelectionRequired &&
        moduleId === 'mcp' &&
        admittedMcpClient &&
        mcpAllowedEffects?.includes('read') &&
        eventPrincipalFor
      ) {
        const { clientId, userId } = admittedMcpClient;
        host.eventPrincipal = () => eventPrincipalFor(clientId, userId, projectId);
      }
      const canUseLocalInference =
        mcpStreamableRoute && moduleId === 'mcp' && (admittedMcpClient ? mcpAllowedEffects?.includes('compute') === true : isAuthor);
      const inference =
        projectSelectionRequired && admittedMcpClient
          ? Object.entries(admittedMcpClient.delegations)
              .filter(([, delegation]) => delegation.compute)
              .map(([id]) => localInferenceForProject?.(id, admittedMcpClient.authorization, member?.userId))
              .find(Boolean)
          : canUseLocalInference
            ? localInferenceForProject?.(projectId, admittedMcpClient?.authorization, member?.userId)
            : undefined;
      const localInference: LocalInference | undefined =
        inference &&
        (async (...args) => {
          await requireCurrentMcpAssignment();
          return inference(...args);
        });
      const result = await runtime.invokeHttp(
        moduleId,
        contributionId,
        createWebRequest(request, parsedBody, signal, trustProxy, relativePath),
        host,
        localInference,
      );
      if (!(host.authorizeResult && isRecord(parsedBody) && parsedBody.method === 'tools/call')) await requireCurrentMcpAssignment();
      // A cancelled signal would tear down a hijacked connection, so answer while the reply is still ours.
      if (signal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Module request was cancelled');
      if (domainJobId) response.setHeader('X-Codexia-Job-Id', domainJobId);
      reply.hijack();
      await serveModuleResponse(result, response, signal);
    };
}
