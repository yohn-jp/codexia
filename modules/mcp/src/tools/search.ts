import { MODULE_SEARCH_QUERY_MAX_LENGTH } from '@codexia/contracts';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { guarded, invoke, projectInput, unavailableModuleAction } from './shared.js';

/** Register the search adapter. */
export function registerSearchTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'search_lexical',
    {
      description: 'Search project content using ordinary lexical retrieval. Semantic enrichment is optional and disabled by default.',
      inputSchema: projectInput({
        query: z
          .string()
          .min(1)
          .max(MODULE_SEARCH_QUERY_MAX_LENGTH)
          .refine(value => value.trim().length > 0)
          .describe('Search query'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum result count (default 20)'),
        mode: z.enum(['fulltext', 'exact', 'prefix']).optional().describe('Lexical matching mode'),
        scope: z.string().max(1024).optional().describe('Optional repository path scope'),
        include_semantic: z
          .boolean()
          .optional()
          .default(false)
          .describe('Enrich lexical results with semantic results when explicitly enabled'),
      }),
    },
    guarded(async ({ query, limit, mode, scope, include_semantic }) => {
      const client = baseClient;
      const actions = await client.listActions();
      if (!actions.some(action => action.id === 'search.query')) {
        return unavailableModuleAction(actions, 'search', 'search_lexical', 'mcp:compute');
      }
      return invoke(client, 'search.query', {
        query,
        ...(limit === undefined ? {} : { limit }),
        ...(mode === undefined ? {} : { mode }),
        ...(scope === undefined ? {} : { scope }),
        includeSemantic: include_semantic === true,
      });
    }),
  );
}
