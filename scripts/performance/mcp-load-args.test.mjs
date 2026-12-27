import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distribution } from './common.mjs';
import { parseMcpLoadArgs, summarizeAttempts } from './mcp-load-args.mjs';

test('failed attempts count toward the failure rate and stay out of the percentiles', () => {
  const row = { concurrency: 4, operation: 'save', phase: 'reuse' };
  const [summary] = summarizeAttempts(
    [
      { ...row, ms: 10 },
      { ...row, ms: 30 },
      { ...row, ms: 60000, error: 'timeout' },
    ],
    distribution,
  );
  assert.equal(summary.attempts, 3);
  assert.equal(summary.failures, 1);
  assert.equal(summary.failureRate, 1 / 3);
  assert.deepEqual(summary.errors, { timeout: 1 });
  assert.equal(summary.ms.n, 2);
  assert.equal(summary.ms.p99, 30);
});

test('arguments keep the requested concurrency order and reject unusable counts', () => {
  assert.deepEqual(parseMcpLoadArgs(['work-100k', 'out', '--concurrency', '0,16']).concurrency, [0, 16]);
  assert.throws(() => parseMcpLoadArgs(['work-100k', 'out', '--trials', '0']), /--trials/u);
  assert.throws(() => parseMcpLoadArgs(['work-100k']), /Usage/u);
});
