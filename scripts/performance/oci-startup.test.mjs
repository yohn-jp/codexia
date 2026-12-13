import assert from 'node:assert/strict';
import test from 'node:test';
import { observeOciStartup } from './oci-startup.mjs';

test('reports retained probe attempts using a single OCI wall-clock domain and excludes output', () => {
  const input =
    '"2026-01-01T00:00:00.000Z"|"2026-01-01T00:00:00.100Z"|' +
    JSON.stringify([
      { Start: '2026-01-01T00:00:05.100Z', End: '2026-01-01T00:00:05.200Z', ExitCode: 0, Output: 'private|data' },
      { Start: '2026-01-01T00:00:01.100Z', End: '2026-01-01T00:00:01.300Z', ExitCode: 1 },
      { Start: '2025-12-31T23:59:59Z', End: '2026-01-01T00:00:00Z', ExitCode: 0 },
    ]);
  assert.deepEqual(observeOciStartup(input), {
    status: 'OBSERVED',
    ociCreateToStartMs: 100,
    coverage: 'retained-health-history-only',
    attempts: [
      { sinceContainerStartMs: 1000, durationMs: 200, exitCode: 1 },
      { sinceContainerStartMs: 5000, durationMs: 100, exitCode: 0 },
    ],
  });
  assert.equal(observeOciStartup('"2026-01-01T00:00:00Z"|"2026-01-01T00:00:01Z"|null').status, 'NOT_CHECKED');
});
