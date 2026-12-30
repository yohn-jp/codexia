import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type ActionDescriptor,
  type ActionResult,
  type ChangeProposal,
  type NativeChangeSetReference,
  snapshotKey,
} from '@codexia/contracts';
import type { ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { McpWritingContextInputError } from '../context-manifest.js';

const MAX_TOOL_RESULT_BYTES = 8 * 1024 * 1024;
export const MAX_TOOL_INPUT_BYTES = 1_048_576;

export type JsonRecord = Record<string, unknown>;
const snapshotIdSchema = z
  .object({
    projectId: z.string(),
    projectVersion: z.number().int(),
  })
  .passthrough();

/** OAuth scope that gates an action effect, named in errors so a client can request it. */
export type McpScope = 'mcp:read' | 'mcp:compute' | 'mcp:propose';
type ToolResponse = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: 'text'; text: string }>;
};
export const toolCancellation = new AsyncLocalStorage<AbortSignal>();

export class ToolFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ToolFailure';
  }
}

export function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function errorResult(code: string, message: string, details?: unknown) {
  // Module, host and MCP codes share one spelling at the MCP boundary.
  const error = { code: code.toUpperCase(), message: message.slice(0, 512), ...(details === undefined ? {} : { details }) };
  return { isError: true, structuredContent: { error }, content: [{ type: 'text' as const, text: JSON.stringify(error) }] };
}

/** A scope-limited catalog looks the same as a disabled module, so both messages name the scope. */
export function unavailableModuleAction(actions: readonly ActionDescriptor[], moduleId: string, toolName: string, scope: McpScope) {
  const installed = actions.some(action => action.module === moduleId);
  return errorResult(
    installed ? 'ACTION_UNAVAILABLE' : 'MODULE_UNAVAILABLE',
    installed
      ? `${toolName} is unavailable: this connection needs the ${scope} scope, or the ${moduleId} module does not expose it`
      : `Enable the ${moduleId} module to use ${toolName}, and check that this connection has the ${scope} scope`,
  );
}

export function outputResult(
  data: unknown,
  snapshot?: unknown,
  proposals?: ChangeProposal[],
  changeSets?: NativeChangeSetReference[],
): ToolResponse {
  const output = {
    ...(snapshot === undefined ? {} : { snapshot }),
    data,
    ...(proposals?.length ? { proposals } : {}),
    ...(changeSets?.length ? { changeSets } : {}),
  };
  return structuredRecord(
    output,
    [...(proposals ?? []), ...(changeSets ?? [])].map(({ id }) => id),
  );
}

export function actionResult(result: ActionResult) {
  if (!result.ok) return errorResult(result.error.code, result.error.message);
  return outputResult(result.data, result.snapshot, result.proposals, result.changeSets);
}

export function requireSameSnapshot(left: unknown, right: unknown): void {
  const leftSnapshot = snapshotIdSchema.safeParse(left);
  const rightSnapshot = snapshotIdSchema.safeParse(right);
  if (!leftSnapshot.success || !rightSnapshot.success || snapshotKey(leftSnapshot.data) !== snapshotKey(rightSnapshot.data)) {
    throw new ToolFailure('STALE_PRECONDITION', 'Project snapshot changed while the MCP tool was running');
  }
}

function apiError(error: unknown) {
  if (error instanceof ToolFailure) return errorResult(error.code, error.message);
  if (error instanceof McpWritingContextInputError) return errorResult('INVALID_INPUT', error.message);
  return errorResult('INTERNAL_ERROR', 'MCP tool failed');
}

/** Every project-scoped tool exposes the same selector. Transport admission resolves it before creating the host. */
export function projectInput<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject({
    ...shape,
    project_id: z.string().uuid().optional().describe('Project ID from list_projects; required when several projects are assigned'),
  });
}

export function guarded<TArgs>(handler: (args: TArgs, ctx: ServerContext) => Promise<ToolResponse>, projectDiscovery = false) {
  return async (args: TArgs, ctx: ServerContext) =>
    toolCancellation.run(ctx.mcpReq.signal, async () => {
      let result: ToolResponse;
      try {
        const selection = ctx.http?.authInfo?.extra?.projectSelectionRequired;
        if (selection === true && !projectDiscovery) return errorResult('MCP_PROJECT_REQUIRED', 'Select project_id from list_projects');
        // project_id belongs to transport admission, not to the underlying Action input.
        const scopedArgs = isRecord(args) ? { ...args } : args;
        if (isRecord(scopedArgs)) delete scopedArgs.project_id;
        result = await handler(scopedArgs as TArgs, ctx);
      } catch (error) {
        if (ctx.mcpReq.signal.aborted) throw error;
        result = apiError(error);
      }
      const authorizeResult = ctx.http?.authInfo?.extra?.authorizeResult as (() => Promise<void>) | undefined;
      try {
        await authorizeResult?.();
      } catch (error) {
        if (ctx.mcpReq.signal.aborted) throw error;
        if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string')
          return errorResult(error.code, error.message);
        return apiError(error);
      }
      return result;
    });
}

export function signalAwareClient(client: McpActionClient): McpActionClient {
  const signal = () => toolCancellation.getStore();
  return {
    projectId: client.projectId,
    ...(client.mcpDelegations ? { mcpDelegations: client.mcpDelegations } : {}),
    listActions: () => client.listActions(signal()),
    describeActionInput: async actionId => client.describeActionInput?.(actionId),
    invoke: (actionId, input) => client.invoke(actionId, input, signal()),
  };
}

export function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export async function invoke(client: McpActionClient, actionId: string, input: unknown) {
  return actionResult(await client.invoke(actionId, input));
}

export function structuredRecord(record: Record<string, unknown>, proposalIds?: readonly string[]): ToolResponse {
  const serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_RESULT_BYTES) {
    const retainedIds = proposalIds?.slice(0, 50).filter(id => id.length <= 128);
    const message = 'MCP tool result exceeds the 8 MiB JSON limit';
    return retainedIds?.length
      ? errorResult('RESULT_TOO_LARGE', `${message}. The listed proposals remain available for review`, { proposalIds: retainedIds })
      : errorResult('RESULT_TOO_LARGE', message);
  }
  return { structuredContent: record, content: [{ type: 'text', text: serialized }] };
}

/** MCP operation ids are caller-supplied stable idempotency tokens; every tool reuses this one bound. */
export const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
export const operationIdSchema = z.string().regex(OPERATION_ID_PATTERN);
