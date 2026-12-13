import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('new service account does not copy /etc/skel and gets an owned private empty home', async () => {
  const host = await readFile(path.join(root, 'deploy/ansible/host.yml'), 'utf8');
  const createAccount = host
    .split('    - name: Create explicitly authorized service account when absent')[1]
    ?.split('    - name: Create an empty private home only for a newly authorized service account')[0];
  assert.ok(createAccount, 'authorized service account creation task must exist');
  assert.match(createAccount, /create_home: false/u, 'a new account must not copy the runner skeleton');
  assert.match(createAccount, /when: host_identity\.results\[0\]\.rc == 2/u);
  const createHome = host
    .split('    - name: Create an empty private home only for a newly authorized service account')[1]
    ?.split('    - name: Verify system-allocated subordinate ID mappings')[0];
  assert.ok(createHome, 'new private home creation task must exist');
  for (const expected of [
    'ansible.builtin.file:',
    'path: "{{ codexia_service_home }}"',
    'state: directory',
    'owner: "{{ codexia_service_user }}"',
    'group: "{{ codexia_service_group }}"',
    "mode: '0700'",
    'when: host_identity.results[0].rc == 2',
  ])
    assert.ok(createHome.includes(expected), `missing new-home invariant: ${expected}`);
  const fixture = await readFile(path.join(root, 'deploy/ansible/test-host-integration.sh'), 'utf8');
  for (const property of ['%a', '%u', '%g']) {
    assert.ok(fixture.includes(`stat -c ${property} "$home"`), `disposable integration must verify actual home ${property}`);
  }
});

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
