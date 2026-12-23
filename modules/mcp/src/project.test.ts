import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { registerProjectTools } from './tools/project.js';

test('MCP project discovery lists assigned projects with the connection path of each', async t => {
  const server = new McpServer({ name: 'project-fixture', version: '1.0.0' });
  const client = new Client({ name: 'project-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });

  registerProjectTools(server, {
    projectId: 'project-one',
    async listActions() {
      return [];
    },
    async invoke(actionId) {
      assert.equal(actionId, 'core.projects.list');
      return {
        ok: true,
        snapshot: { projectId: 'project-one', projectVersion: 1 },
        data: { projects: [{ id: 'project two', title: 'Two', ownerId: 'not-exposed' }] },
      };
    },
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const result = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.deepEqual(result.structuredContent, {
    data: {
      current_project_id: 'project-one',
      projects: [{ id: 'project two', title: 'Two', mcp_path: '/mcp?projectId=project%20two' }],
    },
  });
});
