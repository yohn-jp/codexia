import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distribution } from './common.mjs';
import { parseMcpLoadArgs, phaseRecorder, saveLoad, summarizeAttempts } from './mcp-load-args.mjs';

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
  assert.equal(summary.errors.timeout.count, 1);
  assert.equal(summary.errors.timeout.ms.p95, 60000);
  assert.equal(summary.ms.n, 2);
  assert.equal(summary.ms.p99, 30);
});

test('saves that start after every client finished stay out of the mixed percentiles', () => {
  const row = { concurrency: 4, operation: 'save', phase: 'reuse' };
  const summary = summarizeAttempts(
    [
      { ...row, load: saveLoad(4, 0), ms: 10 },
      { ...row, load: saveLoad(4, 0), ms: 20 },
    ],
    distribution,
  );
  assert.deepEqual(
    summary.map(item => [item.load, item.attempts, item.ms.p95]),
    [
      ['after', 2, 20],
      ['mixed', 0, null],
    ],
  );
  assert.equal(saveLoad(4, 1), 'mixed');
  assert.equal(saveLoad(0, 0), 'alone');
});

test('the first request actually sent is first even when an earlier cycle skipped the operation', () => {
  const phaseOf = phaseRecorder();
  assert.equal(phaseOf('mcp.get_entity'), 'first');
  // The failed get_entity skipped update_entity; the next cycle sends it for the first time.
  assert.equal(phaseOf('mcp.get_entity'), 'reuse');
  assert.equal(phaseOf('mcp.update_entity'), 'first');
});

test('arguments keep the requested concurrency order and reject unusable counts', () => {
  assert.deepEqual(parseMcpLoadArgs(['work-100k', 'out', '--concurrency', '0,16']).concurrency, [0, 16]);
  assert.throws(() => parseMcpLoadArgs(['work-100k', 'out', '--trials', '0']), /--trials/u);
  assert.throws(() => parseMcpLoadArgs(['work-100k']), /Usage/u);
});
