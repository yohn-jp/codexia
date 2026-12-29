import type { LocalInference } from '@codexia/contracts';
import { McpServer } from '@modelcontextprotocol/server';
import type { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import type { McpActionClient } from './api-client.js';
import { registerChangeSetTools } from './tools/change-sets.js';
import { registerContextTools } from './tools/context.js';
import { registerDiagnosticsTools } from './tools/diagnostics.js';
import { registerEntityTools } from './tools/entities.js';
import { registerKnowledgeTools } from './tools/knowledge.js';
import { registerLocalInferenceTool } from './tools/local-inference.js';
import { registerProjectTools } from './tools/project.js';
import { registerProjectStateTools } from './tools/project-state.js';
import { registerSearchTools } from './tools/search.js';
import { errorResult, signalAwareClient } from './tools/shared.js';
import { registerStoryTools } from './tools/story.js';

/** Compose every feature registrar over the same project, error and cancellation boundary. */
export function registerMcpTools(server: McpServer, baseClient: McpActionClient): void {
  const client = signalAwareClient(baseClient);
  registerProjectTools(server, client);
  registerSearchTools(server, client);
  registerStoryTools(server, client);
  registerEntityTools(server, client);
  registerContextTools(server, client);
  registerProjectStateTools(server, client);
  registerChangeSetTools(server, client);
  registerDiagnosticsTools(server, client);
  registerKnowledgeTools(server, client);
}

const INSTRUCTIONS = [
  'List assigned works with list_projects. Supply project_id with each project-specific tool when multiple projects are assigned.',
  'Find IDs with get_volume_tree, list_entities or search_lexical before reading details.',
  'Changes are proposals by default. If the author has explicitly enabled coauthor mode for this project and client, supported actions apply directly; other proposals still require author approval. Check status and receipts with list_change_sets and get_change_set.',
  'Send revision and project_version values from your latest read; after a stale or precondition error, read again and retry.',
  'Use discover_actions and invoke_action only for operations that have no named tool.',
].join(' ');

/**
 * The SDK reports rejected arguments as bare text. Give them the same typed error result as every other failure.
 * `createToolError` is the SDK's single formatter for such failures; tools.test.ts fails if an upgrade renames it.
 */
function returnInputErrorsAsResults(server: McpServer): void {
  Object.assign(server, {
    createToolError: (message: string) => errorResult(message.includes('Invalid arguments') ? 'INVALID_INPUT' : 'INTERNAL_ERROR', message),
  });
}

/** Create the MCP tool server for one authorized, project-bound action client. */
export function createCodexiaMcpServer(client: McpActionClient, localInference?: LocalInference, events?: EventsExtension): McpServer {
  const server = new McpServer(
    { name: 'codexia', version: '0.1.0' },
    { instructions: INSTRUCTIONS, ...(events ? { extensions: [events] } : {}) },
  );
  returnInputErrorsAsResults(server);
  registerMcpTools(server, client);
  if (localInference) registerLocalInferenceTool(server, signalAwareClient(client), localInference);
  return server;
}
