import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { guarded, invoke } from './shared.js';

/** Register project status and history tools. */
export function registerProjectStateTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'get_status',
    {
      description: 'Get current project revision and status',
      inputSchema: z.strictObject({}),
    },
    guarded(async () => invoke(baseClient, 'core.status', {})),
  );

  server.registerTool(
    'get_history',
    {
      description: 'Get recent project change history',
      inputSchema: z.strictObject({}),
    },
    guarded(async () => invoke(baseClient, 'core.history', {})),
  );
}
