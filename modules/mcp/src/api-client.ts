import type { ActionDescriptor, ActionResult, ProjectDelegations } from '@codexia/contracts';

/** The project-bound action surface the host admits for one MCP request. */
export interface McpActionClient {
  readonly projectId: string;
  readonly mcpDelegations?: ProjectDelegations;
  listActions(signal?: AbortSignal): Promise<ActionDescriptor[]>;
  describeActionInput?(actionId: string): Promise<object | undefined>;
  invoke(actionId: string, input: unknown, signal?: AbortSignal): Promise<ActionResult>;
}

export function actionClientFromContext(context: McpActionClient): McpActionClient {
  return {
    projectId: context.projectId,
    ...(context.mcpDelegations ? { mcpDelegations: context.mcpDelegations } : {}),
    invoke: (actionId, input, signal) => context.invoke(actionId, input, signal),
    listActions: signal => context.listActions(signal),
    describeActionInput: async actionId => context.describeActionInput?.(actionId),
  };
}
