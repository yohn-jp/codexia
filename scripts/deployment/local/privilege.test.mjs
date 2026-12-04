import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { withStagePrivilege } from './privilege.mjs';

test('R4 acquires only during the Ansible call and releases even on failure', async () => {
  for (const stage of ['bootstrap', 'connector']) {
    const calls = [];
    const request = async value => { calls.push(value); return true; };
    await assert.rejects(withStagePrivilege(stage, async () => { calls.push('ansible'); throw new Error('failed'); }, { request }), /failed/u);
    assert.deepEqual(calls, [stage === 'bootstrap' ? 'B' : 'C', 'ansible', 'R']);
  }
});

test('refusal prevents any operation; failed release prevents advancement; R5/R6 require no broad sudo', async () => {
  await assert.rejects(withStagePrivilege('bootstrap', () => assert.fail('unapproved'), { request: async () => false }), /承認/u);
  await assert.rejects(withStagePrivilege('connector', async () => 42, { request: async value => value !== 'R' }), /撤去/u);
  for (const stage of ['deploy', 'auth-runtime', 'inspect']) {
    assert.equal(await withStagePrivilege(stage, async () => 42, { request: () => assert.fail('unexpected sudo') }), 42);
  }
});

test('interruption after the grant releases the lease without starting Ansible', async () => {
  let calls = 0;
  const requests = [];
  await assert.rejects(withStagePrivilege('bootstrap', () => assert.fail('interrupted'), {
    request: async value => { requests.push(value); return true; },
    assertRunning: () => { if (++calls === 2) throw new Error('stopped'); },
  }), /stopped/u);
  assert.deepEqual(requests, ['B', 'R']);
});

test('root lease policy has a 600-second bound, is atomically installed, and rejects active or unknown residuals', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const result = spawnSync('python3', ['-I', '-c', `
import os, pathlib, runpy, sys, tempfile
m = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as root:
    policy = pathlib.Path(root) / "policy"
    now = [1700000000]
    validated = []
    def check():
        return policy.exists()
    def verify(path):
        validated.append(pathlib.Path(path).read_text())
    lease = m["Lease"](policy, clock=lambda: now[0], monotonic=lambda: now[0],
                       check=check, verify=verify, owner=os.getuid())
    lease.prepare()
    lease.acquire()
    assert validated == [m["RULE"].format("20231114222320Z")], validated
    assert policy.read_text() == validated[0]
    assert policy.stat().st_mode & 0o777 == 0o440
    other = m["Lease"](policy, clock=lambda: now[0], monotonic=lambda: now[0],
                       check=check, verify=verify, owner=os.getuid())
    try:
        other.prepare()
        raise AssertionError("active policy was accepted")
    except RuntimeError:
        pass
    assert policy.exists()
    assert lease.release()
    assert not policy.exists()
    lease.acquire()
    now[0] += 600
    assert not lease.release()
    lease.acquire()
    now[0] += 601
    other.prepare()
    assert not policy.exists()
    policy.write_text("unrecognized")
    policy.chmod(0o440)
    try:
        other.prepare()
        raise AssertionError("unknown policy was accepted")
    except RuntimeError:
        pass
    assert policy.read_text() == "unrecognized"
`, file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
