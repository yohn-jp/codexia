import type { McpServer } from '@modelcontextprotocol/server';
import type { McpActionClient } from '../api-client.js';
import { guarded, invoke, projectInput } from './shared.js';

/** Register project status and history tools. */
export function registerProjectStateTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'get_status',
    {
      description: 'Get current project revision and status',
      inputSchema: projectInput({}),
    },
    guarded(async () => invoke(baseClient, 'core.status', {})),
  );

  server.registerTool(
    'get_history',
    {
      description: 'Get recent project change history',
      inputSchema: projectInput({}),
    },
    guarded(async () => invoke(baseClient, 'core.history', {})),
  );
}
