import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Runs the CLI-11 PTY harness in the root script tests, so a CLI change that breaks it fails Verify.
test('Bootstrap PTY acceptance completes at every terminal width', { skip: process.platform !== 'linux' }, () => {
  const harness = fileURLToPath(new URL('./pty-acceptance.py', import.meta.url));
  const result = spawnSync('python3', [harness], { encoding: 'utf8', timeout: 180_000 });
  assert.equal(result.status, 0, `${result.error ?? ''}${result.stdout}${result.stderr}`);
  for (const columns of [40, 80, 120, 160]) assert.match(result.stdout, new RegExp(`PTY width=${columns}: pass`, 'u'));
});
