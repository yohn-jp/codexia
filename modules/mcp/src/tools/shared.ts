import { AsyncLocalStorage } from 'node:async_hooks';
import { type ActionResult, type ChangeProposal, snapshotKey } from '@codexia/contracts';
import type { ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { type McpActionClient, McpApiError } from '../api-client.js';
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
const changeProposalSchema = z
  .object({
    id: z.string(),
    snapshot: snapshotIdSchema,
    operations: z.array(z.unknown()),
    source: z.enum(['author', 'module', 'mcp']),
    evidence: z.array(z.unknown()).optional(),
  })
  .passthrough();

/** Successful output contract for delegated Action results; Action data stays producer-owned. */
export const toolOutputSchema = z
  .object({
    data: z.unknown(),
    snapshot: snapshotIdSchema.optional(),
    proposals: z.array(changeProposalSchema).optional(),
  })
  .passthrough();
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
  const error = { code, message: message.slice(0, 512), ...(details === undefined ? {} : { details }) };
  return { isError: true, structuredContent: { error }, content: [{ type: 'text' as const, text: JSON.stringify(error) }] };
}

export async function unavailableModuleAction(client: McpActionClient, moduleId: string, toolName: string) {
  const actions = await client.listActions();
  const installed = actions.some(action => action.module === moduleId);
  return errorResult(
    installed ? 'ACTION_UNAVAILABLE' : 'MODULE_UNAVAILABLE',
    installed
      ? `The ${moduleId} module does not currently expose the source capability for ${toolName}`
      : `Enable the ${moduleId} module to use ${toolName}`,
  );
}

export function outputResult(data: unknown, snapshot?: unknown, proposals?: ChangeProposal[]): ToolResponse {
  const output = { ...(snapshot === undefined ? {} : { snapshot }), data, ...(proposals?.length ? { proposals } : {}) };
  return structuredRecord(
    output,
    proposals?.map(({ id }) => id),
  );
}

export function actionResult(result: ActionResult) {
  if (!result.ok) return errorResult(result.error.code, result.error.message);
  return outputResult(result.data, result.snapshot, result.proposals);
}

export function requireSameSnapshot(left: unknown, right: unknown): void {
  const leftSnapshot = snapshotIdSchema.safeParse(left);
  const rightSnapshot = snapshotIdSchema.safeParse(right);
  if (!leftSnapshot.success || !rightSnapshot.success || snapshotKey(leftSnapshot.data) !== snapshotKey(rightSnapshot.data)) {
    throw new ToolFailure('STALE_PRECONDITION', 'Project snapshot changed while the MCP tool was running');
  }
}

function apiError(error: unknown) {
  if (error instanceof McpApiError) return errorResult(error.code, error.message);
  if (error instanceof ToolFailure) return errorResult(error.code, error.message);
  if (error instanceof McpWritingContextInputError) return errorResult('INVALID_INPUT', error.message);
  return errorResult('INTERNAL_ERROR', 'MCP tool failed');
}

export function guarded<TArgs>(handler: (args: TArgs, ctx: ServerContext) => Promise<ToolResponse>) {
  return async (args: TArgs, ctx: ServerContext) =>
    toolCancellation.run(ctx.mcpReq.signal, async () => {
      try {
        return await handler(args, ctx);
      } catch (error) {
        if (ctx.mcpReq.signal.aborted) throw error;
        return apiError(error);
      }
    });
}

export function signalAwareClient(client: McpActionClient): McpActionClient {
  const signal = () => toolCancellation.getStore();
  const wrapped: McpActionClient = {
    get projectId() {
      return client.projectId;
    },
    listActions: () => client.listActions(signal()),
    invoke: (actionId, input) => client.invoke(actionId, input, signal()),
    propose: (operations, evidence, proposalId) => client.propose(operations, evidence, proposalId, signal()),
    forProject(projectId) {
      if (!client.forProject) {
        if (client.projectId && client.projectId !== projectId)
          throw new ToolFailure('PROJECT_SCOPE_MISMATCH', 'The requested project does not match the selected MCP project');
        return wrapped;
      }
      return signalAwareClient(client.forProject(projectId));
    },
  };
  const listProjectPage = client.listProjectPage;
  if (listProjectPage) wrapped.listProjectPage = (limit, cursor) => listProjectPage.call(client, limit, cursor, signal());
  return wrapped;
}

export function scopedClient(client: McpActionClient, requestedProjectId?: string): McpActionClient {
  const projectId = requestedProjectId || client.projectId;
  if (!projectId) throw new ToolFailure('INVALID_PROJECT', 'Pass project_id or set CODEXIA_PROJECT_ID');
  if (client.forProject) return client.forProject(projectId);
  if (client.projectId && client.projectId !== projectId)
    throw new ToolFailure('PROJECT_SCOPE_MISMATCH', 'The requested project does not match the selected MCP project');
  return client;
}

export function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export async function invoke(client: McpActionClient, actionId: string, input: unknown) {
  return actionResult(await client.invoke(actionId, input));
}

export function structuredRecord(record: Record<string, unknown>, proposalIds?: readonly string[]): ToolResponse {
  const serialized = JSON.stringify(record, null, 2);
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
