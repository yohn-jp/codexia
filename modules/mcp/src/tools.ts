import type { LocalInference } from '@codexia/contracts';
import { McpServer } from '@modelcontextprotocol/server';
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
import { signalAwareClient } from './tools/shared.js';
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
  'Codexia holds one story project per connection (list_projects shows the others).',
  'Find IDs with get_volume_tree, list_entities or search_lexical before reading details.',
  'Every write is a proposal: nothing changes until the author approves it in Codexia. Track it with list_change_sets and get_change_set.',
  'Send revision and project_version values from your latest read; after a stale or precondition error, read again and retry.',
  'Use discover_actions and invoke_action only for operations that have no named tool.',
].join(' ');

/** Create the MCP tool server for one authorized, project-bound action client. */
export function createCodexiaMcpServer(client: McpActionClient, localInference?: LocalInference): McpServer {
  const server = new McpServer({ name: 'codexia', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  registerMcpTools(server, client);
  if (localInference) registerLocalInferenceTool(server, signalAwareClient(client), localInference);
  return server;
}
