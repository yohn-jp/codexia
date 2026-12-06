import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyPreflightFailure } from './failure-cause.mjs';

test('a stopped operation keeps only a fixed cause class and never the error text', () => {
  const secret = 'https://example.invalid/token=SECRET-VALUE';
  const cases = [
    [new Error('Stale or future deployment observation'), 'stale-observation'],
    [Object.assign(new assert.AssertionError({ message: secret }), {}), 'invalid-evidence'],
    [new Error('Invalid deployment evidence binding ' + secret), 'invalid-evidence'],
    [new SyntaxError(secret), 'unreadable-evidence'],
    [Object.assign(new Error(secret), { code: 'ENOENT' }), 'evidence-file'],
    [Object.assign(new Error(secret), { code: 'ECONNRESET' }), 'unexpected'],
    [new Error(secret), 'unexpected'],
    [secret, 'unexpected'],
    [undefined, 'unexpected'],
  ];
  for (const [error, expected] of cases) {
    const cause = classifyPreflightFailure(error);
    assert.equal(cause, expected);
    assert.ok(!cause.includes('SECRET'));
  }
});
