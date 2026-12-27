import assert from 'node:assert/strict';
import test from 'node:test';
import { mcpEndpointUrl, probeMcpPublication } from './mcp-endpoint';

test('builds the client connection URL, with the work selector only when one is named', () => {
  assert.equal(mcpEndpointUrl('https://codexia.example'), 'https://codexia.example/mcp');
  assert.equal(mcpEndpointUrl('https://codexia.example', 'work-1'), 'https://codexia.example/mcp?projectId=work-1');
});

test('reports publication only for the API bearer challenge', async () => {
  const answering = (status: number, headers: Record<string, string> = {}) =>
    probeMcpPublication(async () => new Response(null, { status, headers }));
  const challenge = { 'www-authenticate': 'Bearer resource_metadata="https://codexia.example/.well-known/x"' };
  assert.equal(await answering(401, challenge), true);
  assert.equal(await answering(401), false);
  assert.equal(await answering(403), false);
  assert.equal(
    await probeMcpPublication(async () => {
      throw new TypeError('network');
    }),
    false,
  );
});
