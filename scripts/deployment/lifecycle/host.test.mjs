import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('push-host refuses an unmarked runner before inspecting or changing the host', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codexia-host-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const observed = path.join(directory, 'host-inspected');
  await writeFile(path.join(directory, 'lsb_release'), '#!/bin/bash\n: > "$OBSERVED"\n', { mode: 0o755 });
  const script = path.join(root, 'deploy/ansible/test-push-host.sh');
  for (const env of [
    { GITHUB_ACTIONS: 'true', CODEXIA_DISPOSABLE_HOST: 'other-fixture' },
    { GITHUB_ACTIONS: 'false', CODEXIA_DISPOSABLE_HOST: 'push-host' },
  ]) {
    const result = spawnSync('/bin/bash', [script], {
      encoding: 'utf8',
      env: { PATH: directory, OBSERVED: observed, ...env },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Run only inside the dedicated disposable Push push-host workflow/u);
    await assert.rejects(readFile(observed), { code: 'ENOENT' });
  }
});
