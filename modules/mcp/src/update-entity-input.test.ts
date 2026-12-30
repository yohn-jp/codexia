import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActionResult, SnapshotId } from '@codexia/contracts';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { McpActionClient } from './api-client.js';
import { registerEntityTools } from './tools/entities.js';
import { MAX_TOOL_INPUT_BYTES } from './tools/shared.js';

const snapshot: SnapshotId = { projectId: 'project-one', projectVersion: 7 };

test('update_entity rejects an oversized patch before invoking the Story action', async () => {
  const tools = new Map<string, (args: Record<string, unknown>, context: ServerContext) => Promise<unknown>>();
  const server = {
    registerTool(name: string, _config: unknown, handler: (args: Record<string, unknown>, context: ServerContext) => Promise<unknown>) {
      tools.set(name, handler);
    },
  } as unknown as McpServer;
  let invoked = false;
  const client: McpActionClient = {
    projectId: 'project-one',
    async listActions() {
      return [];
    },
    async invoke(): Promise<ActionResult> {
      invoked = true;
      return { ok: true, snapshot, data: {} };
    },
  };
  registerEntityTools(server, client);
  const updateEntity = tools.get('update_entity');
  assert.ok(updateEntity);

  const result = await updateEntity(
    {
      project_id: 'project-one',
      id: 'entity-one',
      base_revision: 'revision-one',
      operation_id: 'update-one',
      patch: { notes: 'x'.repeat(MAX_TOOL_INPUT_BYTES) },
    },
    { mcpReq: { signal: new AbortController().signal } } as ServerContext,
  );

  const failure = result as { isError: boolean; structuredContent: { error: { code: string } }; content: { type: string; text: string }[] };
  assert.equal(failure.isError, true);
  assert.equal(failure.structuredContent.error.code, 'INVALID_INPUT');
  assert.equal(failure.content.length, 1);
  assert.deepEqual([failure.content[0]?.type, JSON.parse(failure.content[0]?.text ?? '').code], ['text', 'INVALID_INPUT']);
  assert.equal(invoked, false);
});
