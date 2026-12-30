import assert from 'node:assert/strict';
import test from 'node:test';
import { isHttpsUrl, MCP_CLIENT_PRESETS, mcpClientGuide, mcpClientName } from './mcp-client-presets';
import { mcpEndpointUrl } from './mcp-endpoint';

test('only the exact published URL is attributed to a product', () => {
  assert.equal(mcpClientName('https://chatgpt.com/oauth/client.json'), 'ChatGPT');
  assert.equal(mcpClientName('https://chatgpt.com/oauth/abc/client.json'), 'chatgpt.com');
  assert.equal(mcpClientGuide('https://claude.ai/oauth/other').id, 'other');
  assert.equal(mcpClientName(''), '');
});

test('an unsupported client offers no identification URL to register', () => {
  for (const preset of MCP_CLIENT_PRESETS.filter(item => item.unsupported)) assert.equal(preset.clientId, '');
  for (const preset of MCP_CLIENT_PRESETS.filter(item => item.clientId)) assert.ok(isHttpsUrl(preset.clientId));
});

test('client settings are built for the origin that serves this installation', () => {
  for (const origin of ['https://codexia.example.com', 'https://write.example.org:8443']) {
    const endpoint = mcpEndpointUrl(origin);
    const snippet = (id: string) => MCP_CLIENT_PRESETS.find(preset => preset.id === id)?.snippet?.value(endpoint) ?? '';
    assert.equal(snippet('claude-code'), `claude mcp add --transport http codexia ${origin}/mcp`);
    assert.deepEqual(JSON.parse(snippet('antigravity')), { mcpServers: { codexia: { serverUrl: `${origin}/mcp` } } });
  }
});
