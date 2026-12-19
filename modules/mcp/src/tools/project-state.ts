import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { guarded, invoke, scopedClient, toolOutputSchema } from './shared.js';

const projectIdSchema = z.string().min(1).max(256).optional().describe('Registered project ID');

/** Register project status and history tools. */
export function registerProjectStateTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'get_status',
    {
      description: 'Get current project revision and status',
      inputSchema: z.object({ project_id: projectIdSchema }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id }) => invoke(scopedClient(baseClient, project_id), 'core.status', {})),
  );

  server.registerTool(
    'get_history',
    {
      description: 'Get recent project change history',
      inputSchema: z.object({ project_id: projectIdSchema }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id }) => invoke(scopedClient(baseClient, project_id), 'core.history', {})),
  );

  server.registerTool(
    'get_observation',
    {
      description: 'Observe the current PostgreSQL project revision',
      inputSchema: z.object({ project_id: projectIdSchema }),
      outputSchema: toolOutputSchema,
    },
    guarded(async ({ project_id }) => invoke(scopedClient(baseClient, project_id), 'core.observation', {})),
  );
}
