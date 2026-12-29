import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ActionDescriptor } from '@codexia/contracts';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { createCodexiaMcpServer, registerMcpTools } from './tools.js';

const identity = { name: 'codexia-tool-contract-test', version: '1.0.0' };

// Public names captured before the SDK migration, independent of the registrar.
const publicToolNames = [
  'adopt_scenario',
  'analyze_manuscript',
  'check_consistency',
  'check_continuity',
  'check_dialogue_voice',
  'check_plot_semantics',
  'compare_scenarios',
  'compute_cooccurrence',
  'create_scene',
  'discover_actions',
  'format_manuscript',
  'get_assertion',
  'get_change_set',
  'get_context_package',
  'get_diagnostics',
  'get_dialogue',
  'get_entity',
  'get_evidence',
  'get_history',
  'get_knowledge_node',
  'get_scene_context',
  'get_status',
  'get_thread_status',
  'get_volume_tree',
  'get_world_state',
  'get_writing_context',
  'invoke_action',
  'lint_manuscript',
  'list_assertion_evidence',
  'list_change_sets',
  'list_document_evidence',
  'list_entities',
  'list_knowledge_nodes',
  'list_node_evidence',
  'list_projects',
  'list_scenarios',
  'preview_knowledge_merge',
  'propose_knowledge',
  'propose_knowledge_merge',
  'review_narrative',
  'save_scenario',
  'search_lexical',
  'submit_change_set',
  'update_entity',
];

async function connectToolClient(t: TestContext, actions: ActionDescriptor[] = []) {
  const client = new Client(identity);
  const server = new McpServer(identity);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const calls: Array<{ actionId: string; input: unknown }> = [];
  const snapshot = { projectId: 'tool-contract-project', projectVersion: 1 };
  registerMcpTools(server, {
    projectId: snapshot.projectId,
    async listActions() {
      return actions;
    },
    async invoke(actionId, input) {
      calls.push({ actionId, input });
      return { ok: true, snapshot, data: { actionId } };
    },
  });

  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, calls };
}

test('[TEST-MCPV-001-002] MCP tools/list publishes the public tool names and object input schemas', async t => {
  const { client } = await connectToolClient(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), publicToolNames);
  for (const { name, inputSchema } of tools) {
    assert.equal(inputSchema.type, 'object', name);
    assert.equal(Object.hasOwn(inputSchema.properties ?? {}, 'project_id'), name !== 'list_projects', name);
    const schema = JSON.parse(JSON.stringify(inputSchema)) as { properties?: Record<string, unknown>; required?: string[] };
    const properties = schema.properties;
    assert.ok(properties && typeof properties === 'object', `${name} exposes generated properties`);
    assert.ok(
      (schema.required ?? []).every(field => Object.hasOwn(properties, field)),
      `${name} required fields exist in generated properties`,
    );
  }

  const requireTool = (name: string) => {
    const found = tools.find(tool => tool.name === name);
    assert.ok(found, name);
    return found;
  };
  const invokeAction = requireTool('invoke_action');
  assert.ok(invokeAction.inputSchema.required?.includes('action_id'));
  const propose = requireTool('propose_knowledge');
  for (const field of ['project_version', 'idempotency_key', 'operations']) {
    assert.ok(propose.inputSchema.required?.includes(field), field);
  }
});

test('MCP tools/call rejects invalid arguments before dispatching the action', async t => {
  const readAction: ActionDescriptor = { id: 'search.query', module: 'search', effect: 'read' };
  const { client, calls } = await connectToolClient(t, [readAction]);
  const result = await client.callTool({ name: 'invoke_action', arguments: { action_id: readAction.id, input: [] } });
  assert.equal(result.isError, true);
  assert.deepEqual(calls, []);
});

test('MCP generic dispatch forwards proposal actions to server-side admission', async t => {
  const proposalAction = 'core.knowledge.propose';
  const { client, calls } = await connectToolClient(t, [{ id: proposalAction, module: 'core', effect: 'propose' }]);
  const result = await client.callTool({ name: 'invoke_action', arguments: { action_id: proposalAction } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ actionId: proposalAction, input: {} }]);
});

test('MCP argument errors and module failures use the same typed result with upper-case codes', async t => {
  const client = new Client(identity);
  const server = createCodexiaMcpServer({
    projectId: 'tool-contract-project',
    listActions: async () => [],
    invoke: async () => {
      throw new Error('Rejected calls must not reach an action');
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const code = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'invoke_action', arguments: args });
    assert.equal(result.isError, true);
    return (result.structuredContent as { error: { code: string } }).error.code;
  };
  assert.equal(await code({}), 'INVALID_INPUT');
  assert.equal(await code({ action_id: 'story.missing' }), 'ACTION_UNAVAILABLE');
});
