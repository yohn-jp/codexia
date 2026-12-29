import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { actionResult, byteLength, errorResult, guarded, invoke, isRecord, MAX_TOOL_INPUT_BYTES, outputResult } from './shared.js';

const EFFECTS = ['read', 'compute', 'propose'] as const;

/** Register project discovery and the bounded generic Action adapter. */
export function registerProjectTools(server: McpServer, client: McpActionClient): void {
  server.registerTool(
    'list_projects',
    {
      description:
        'List the projects assigned to this connection. Each connection is bound to one project: connect to the returned mcp_path to work on another',
      inputSchema: z.strictObject({}),
    },
    guarded(async () => {
      const result = await client.invoke('core.projects.list', {});
      if (!result.ok) return actionResult(result);
      const data = isRecord(result.data) ? result.data : {};
      if (!Array.isArray(data.projects)) return errorResult('INVALID_RESPONSE', 'Project list is invalid');
      return outputResult({
        current_project_id: client.projectId,
        projects: data.projects.filter(isRecord).map(project => ({
          id: project.id,
          title: project.title,
          mcp_path: `/mcp?projectId=${encodeURIComponent(String(project.id))}`,
        })),
      });
    }),
  );

  server.registerTool(
    'discover_actions',
    {
      description:
        'List action IDs callable through invoke_action, grouped by effect. Inspect core.hierarchy.create to request a new volume, chapter or scene, core.hierarchy.update for a rename, move or placement, core.documents for document identities, core.note.change for note structure, and core.operation.save for raw manuscript edits. Pass action_id for one action input schema. Prefer a named tool when one exists',
      inputSchema: z.strictObject({
        module: z.string().max(64).optional().describe('Only actions of this module, for example story or core'),
        action_id: z.string().min(1).max(256).optional().describe('Return this action with its input JSON Schema'),
      }),
    },
    guarded(async ({ module, action_id }) => {
      if (action_id) {
        const action = (await client.listActions()).find(candidate => candidate.id === action_id);
        if (!action || !(EFFECTS as readonly string[]).includes(action.effect))
          return errorResult('ACTION_UNAVAILABLE', `${action_id} is not enabled, or this connection lacks the scope for its effect`);
        const inputSchema = await client.describeActionInput?.(action_id);
        return outputResult({ action_id, effect: action.effect, input_schema: inputSchema ?? null });
      }
      const actions = (await client.listActions()).filter(action => !module || action.module === module);
      return outputResult(
        Object.fromEntries(EFFECTS.map(effect => [effect, actions.filter(action => action.effect === effect).map(action => action.id)])),
      );
    }),
  );

  server.registerTool(
    'invoke_action',
    {
      description:
        'Invoke one read, compute, or change-request action listed by discover_actions. A supported coauthor action may apply directly; check its status or receipt with get_change_set.',
      inputSchema: z.strictObject({
        action_id: z.string().min(1).max(256).describe('Action ID from discover_actions'),
        input: z
          .record(z.string(), z.unknown())
          .default({})
          .describe('Action input; discover_actions with action_id returns its schema when declared'),
      }),
    },
    guarded(async ({ action_id, input }) => {
      if (byteLength(input) > MAX_TOOL_INPUT_BYTES) return errorResult('INVALID_INPUT', 'Action input exceeds the 1 MiB MCP limit');
      const action = (await client.listActions()).find(candidate => candidate.id === action_id);
      if (!action)
        return errorResult('ACTION_UNAVAILABLE', `${action_id} is not enabled, or this connection lacks the scope for its effect`);
      if (!(EFFECTS as readonly string[]).includes(action.effect))
        return errorResult('FORBIDDEN', 'MCP can invoke only read, compute, and proposal actions');
      const actionInput = action_id === 'story.entities.list' && input.page === undefined ? { ...input, page: {} } : input;
      return invoke(client, action_id, actionInput);
    }),
  );
}
