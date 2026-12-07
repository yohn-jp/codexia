import assert from 'node:assert/strict';
import test from 'node:test';
import { isMcpStrict, MCP_2025_PROTOCOL_CUTOFF } from './protocol-version.js';

test('[TEST-MCPV-007-004] 2025 protocol compatibility ends at the six-month cutoff', () => {
  assert.equal(isMcpStrict(MCP_2025_PROTOCOL_CUTOFF - 1), false);
  assert.equal(isMcpStrict(MCP_2025_PROTOCOL_CUTOFF), true);
  assert.equal(isMcpStrict(MCP_2025_PROTOCOL_CUTOFF + 1), true);
});

test('the cutoff is the instant the migration design declares, independent of the production constant', () => {
  // docs/architecture/MCP-V2-MIGRATION.sdoc: stateless fallback is available before 2027-01-28 00:00 UTC.
  const declared = Date.parse('2027-01-28T00:00:00Z');
  assert.equal(isMcpStrict(declared - 1), false);
  assert.equal(isMcpStrict(declared), true);
  assert.equal(MCP_2025_PROTOCOL_CUTOFF, declared);
});
