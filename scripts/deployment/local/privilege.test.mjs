import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { withStagePrivilege } from './privilege.mjs';

test('R4 acquires only during the Ansible call and releases even on failure', async () => {
  for (const stage of ['bootstrap', 'connector']) {
    const calls = [];
    const request = async value => {
      calls.push(value);
      return true;
    };
    await assert.rejects(
      withStagePrivilege(
        stage,
        async () => {
          calls.push('ansible');
          throw new Error('failed');
        },
        { request },
      ),
      /failed/u,
    );
    assert.deepEqual(calls, [stage === 'bootstrap' ? 'B' : 'C', 'ansible', 'R']);
  }
});

test('refusal prevents any operation; failed release prevents advancement; R5/R6 require no broad sudo', async () => {
  await assert.rejects(
    withStagePrivilege('bootstrap', () => assert.fail('unapproved'), { request: async () => false }),
    /承認/u,
  );
  await assert.rejects(
    withStagePrivilege('connector', async () => 42, { request: async value => value !== 'R' }),
    /撤去/u,
  );
  for (const stage of ['deploy', 'auth-runtime', 'inspect']) {
    assert.equal(await withStagePrivilege(stage, async () => 42, { request: () => assert.fail('unexpected sudo') }), 42);
  }
});

test('interruption after the grant releases the lease without starting Ansible', async () => {
  let calls = 0;
  const requests = [];
  await assert.rejects(
    withStagePrivilege('bootstrap', () => assert.fail('interrupted'), {
      request: async value => {
        requests.push(value);
        return true;
      },
      assertRunning: () => {
        if (++calls === 2) throw new Error('stopped');
      },
    }),
    /stopped/u,
  );
  assert.deepEqual(requests, ['B', 'R']);
});

test('root lease policy has a 600-second bound, is atomically installed, and rejects active or unknown residuals', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `
import os, pathlib, runpy, sys, tempfile
m = runpy.run_path(sys.argv[1])
service = {"username": "codexia", "uid": 4501, "gid": 4502, "home": "/srv/codexia-home"}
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
`,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('supervisor derives the service account UID/GID from product contract and HOME from passwd', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `
import json, pathlib, runpy, sys, tempfile
from types import SimpleNamespace
m = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as root:
    contract = pathlib.Path(root) / "product-contract.json"
    contract.write_text(json.dumps({"serviceUid": 4501, "serviceGid": 4502}))
    identity = m["service_identity"](contract, lookup=lambda name: SimpleNamespace(pw_name=name, pw_uid=4501, pw_gid=4502, pw_dir="/srv/codexia"))
    assert identity == {"username":"codexia", "uid":4501, "gid":4502, "home":"/srv/codexia"}, identity
    env = m["service_environment"](identity)
    assert env["HOME"] == "/srv/codexia" and env["XDG_RUNTIME_DIR"] == "/run/user/4501"
    try:
        m["service_identity"](contract, lookup=lambda name: SimpleNamespace(pw_name=name, pw_uid=1, pw_gid=2, pw_dir="/root"))
        raise AssertionError("contract mismatch was accepted")
    except RuntimeError:
        pass
`,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('a mistyped sudo approval retries but an explicit refusal, EOF, or interruption stops', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      String.raw`
import contextlib, runpy, sys
from types import SimpleNamespace
from unittest.mock import patch
approve = runpy.run_path(sys.argv[1])["approve"]
child = SimpleNamespace(poll=lambda: None)
tty = SimpleNamespace(fileno=lambda: 10)

def check(inputs, expected, reads, stopping=lambda: False):
    with patch("builtins.open", return_value=contextlib.nullcontext(tty)), \
            patch("select.select", return_value=([tty], [], [])), \
            patch("os.read", side_effect=inputs) as read:
        assert approve("bootstrap", child, stopping) is expected
        assert read.call_count == reads

check([b"y\n", b"bootstrap\n", b"2 yes\n", b"2\n"], True, 4)
check([b"\n", b"2\n"], False, 1)
check([b"1\n", b"2\n"], False, 1)
check([b"\x1b2\n", b"2\n"], False, 1)
check([b"", b"2\n"], False, 1)
check([b"2", b"2\n"], False, 1)
check([b"2\n"], False, 0, stopping=lambda: True)
`,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('supervisor uses the actual pipe protocol and releases before the next stage and on child exit', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `
import os, pathlib, runpy, subprocess, sys, tempfile
m = runpy.run_path(sys.argv[1])
service = {"username": "codexia", "uid": 4501, "gid": 4502, "home": "/srv/codexia-home"}
with tempfile.TemporaryDirectory() as root:
    policy = pathlib.Path(root) / "policy"
    lease = m["Lease"](policy, check=policy.exists, verify=lambda path: None, owner=os.getuid())
    code = """
import os, pathlib, sys
req = int(os.environ["CODEXIA_LEASE_REQUEST_FD"])
res = int(os.environ["CODEXIA_LEASE_RESPONSE_FD"])
policy = pathlib.Path(sys.argv[1])
for stage in (b"B", b"C"):
    assert not policy.exists()
    os.write(req, stage)
    assert os.read(res, 1) == b"Y"
    assert policy.exists()
    if sys.argv[2] == "crash":
        os._exit(7)
    if sys.argv[2] == "unacknowledged":
        os._exit(0)
    os.write(req, b"R")
    assert os.read(res, 1) == b"Y"
    assert not policy.exists()
"""
    for kind, expected in (("normal", 0), ("crash", 7), ("unacknowledged", 3)):
        def launch(_args, **kwargs):
            return subprocess.Popen([sys.executable, "-I", "-c", code, str(policy), kind],
                                    env=kwargs["env"], pass_fds=kwargs["pass_fds"])
        confirmed = []
        def confirm(stage, child, stopping):
            assert not policy.exists()
            confirmed.append(stage)
            return True
        assert m["supervise"]([], lease, service=service, launch=launch, confirm=confirm) == expected
        assert not policy.exists()
        assert confirmed == (["bootstrap", "connector"] if kind == "normal" else ["bootstrap"])
`,
      file,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('the real Node client completes both stage leases through the supervisor pipes', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const client = fileURLToPath(new URL('./privilege.mjs', import.meta.url));
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `
import json, os, pathlib, runpy, subprocess, sys, tempfile
m = runpy.run_path(sys.argv[1])
service = {"username": "codexia", "uid": 4501, "gid": 4502, "home": "/srv/codexia-home"}
with tempfile.TemporaryDirectory() as root:
    policy = pathlib.Path(root) / "policy"
    lease = m["Lease"](policy, check=policy.exists, verify=lambda path: None, owner=os.getuid())
    code = "import { withStagePrivilege } from " + json.dumps(pathlib.Path(sys.argv[2]).as_uri()) + ";"
    code += "import assert from 'node:assert/strict'; import fs from 'node:fs'; const policy = " + json.dumps(str(policy)) + ";"
    code += """
for (const stage of ['bootstrap','connector']) {
  assert.equal(fs.existsSync(policy), false);
  await withStagePrivilege(stage, async () => assert.equal(fs.existsSync(policy), true));
  assert.equal(fs.existsSync(policy), false);
}
"""
    def launch(_args, **kwargs):
        return subprocess.Popen([sys.argv[3], "--input-type=module", "-e", code],
                                env=kwargs["env"], pass_fds=kwargs["pass_fds"])
    assert m["supervise"]([], lease, service=service, launch=launch, confirm=lambda *_: True) == 0
    assert not policy.exists()
`,
      file,
      client,
      process.execPath,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('operator-parent signal is translated to internal graceful stop, not a duplicate termination signal', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `
import os, pathlib, runpy, signal, subprocess, sys, tempfile
m = runpy.run_path(sys.argv[1])
service = {"username": "codexia", "uid": 4501, "gid": 4502, "home": "/srv/codexia-home"}
with tempfile.TemporaryDirectory() as root:
    policy = pathlib.Path(root) / "policy"
    lease = m["Lease"](policy, check=policy.exists, verify=lambda path: None, owner=os.getuid())
    code = """
import os, signal, sys
req = int(os.environ["CODEXIA_LEASE_REQUEST_FD"])
res = int(os.environ["CODEXIA_LEASE_RESPONSE_FD"])
signal.signal(signal.SIGUSR2, lambda _sig, _frame: os._exit(130))
signal.signal(signal.SIGTERM, lambda _sig, _frame: os._exit(99))
os.write(req, b"B")
assert os.read(res, 1) == b"N"
sys.exit(0)
"""
    def launch(_args, **kwargs):
        return subprocess.Popen([sys.executable, "-I", "-c", code],
                                env=kwargs["env"], pass_fds=kwargs["pass_fds"])
    def confirm(_stage, child, _stopping):
        os.kill(os.getpid(), signal.SIGTERM)
        child.wait(timeout=2)  # The pipe is already closed when the refusal is sent.
        return True
    assert m["supervise"]([], lease, service=service, launch=launch, confirm=confirm) == 130
    assert not policy.exists()
`,
      file,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('an interrupted service account creation completes only from its own record, and unknown resources stay untouched', () => {
  const file = fileURLToPath(new URL('./privilege-supervisor.py', import.meta.url));
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `
import grp, json, os, pathlib, pwd, runpy, sys, tempfile
from types import SimpleNamespace
m = runpy.run_path(sys.argv[1])
ensure = m["ensure_service_account"]
UID, GID = os.getuid(), os.getgid()

def scenario(stop_at=None, *, group=None, account=None, record=True):
    root = pathlib.Path(tempfile.mkdtemp())
    home = root / "home"
    contract = root / "product-contract.json"
    contract.write_text(json.dumps({"serviceUid": UID, "serviceGid": GID}))
    marker = root / "state" / "service-account.pending"
    world = {"group": group, "account": account, "locked": False, "calls": []}
    def lookup(name):
        if world["account"] is None:
            raise KeyError(name)
        return world["account"]
    def missing(*_):
        raise KeyError()
    def named(_):
        if world["group"] is None:
            raise KeyError()
        return world["group"]
    pwd.getpwuid, pwd.getpwall = missing, lambda: []
    grp.getgrgid, grp.getgrnam = named, named
    def run(command, **_):
        name = os.path.basename(command[0])
        if command[1] == "--status":
            return SimpleNamespace(stdout="codexia " + ("L" if world["locked"] else "P"))
        if name == stop_at:
            raise InterruptedError(name)
        world["calls"].append(name)
        if name == "groupadd":
            world["group"] = SimpleNamespace(gr_gid=GID, gr_mem=[])
        if name == "useradd":
            assert "--no-create-home" in command and "--create-home" not in command
            world["account"] = SimpleNamespace(pw_uid=UID, pw_gid=GID, pw_dir=str(home))
        if name == "passwd":
            world["locked"] = True
    def call(run=run):
        ensure(contract, ask=lambda *_: True, run=run, lookup=lookup, marker=marker, marker_owner=UID, service_home=str(home))
    return SimpleNamespace(world=world, home=home, marker=marker, call=call, run=run)

# Interrupted after the group, after the user, and after the lock: the same entry completes it without creating twice.
for stop_at, created in (("useradd", ["groupadd", "useradd", "passwd"]), ("passwd", ["groupadd", "useradd", "passwd"])):
    s = scenario(stop_at)
    try:
        s.call()
        raise AssertionError("not interrupted")
    except InterruptedError:
        pass
    assert s.marker.exists()
    stop_at = None
    def resume(command, **options):
        name = os.path.basename(command[0])
        if command[1] == "--status":
            return s.run(command, **options)
        s.world["calls"].append(name)
        if name == "useradd":
            s.world["account"] = SimpleNamespace(pw_uid=UID, pw_gid=GID, pw_dir=str(s.home))
        if name == "passwd":
            s.world["locked"] = True
    s.call(resume)
    assert s.world["calls"] == created, s.world["calls"]
    assert not s.marker.exists() and s.home.stat().st_mode & 0o777 == 0o700

real_chmod = os.chmod
s = scenario()
def fail(*_):
    raise InterruptedError()
os.chmod = fail
try:
    s.call()
except InterruptedError:
    pass
os.chmod = real_chmod
assert s.world["locked"] and s.marker.exists()
s.call()
assert s.world["calls"].count("useradd") == 1 and not s.marker.exists()
s.world["calls"].clear()
s.call()
assert s.world["calls"] == [], "a completed account is not touched again"

# A record in a directory others can write, or an unfinished account with another home, changes nothing.
for spoil in ("directory", "home"):
    s = scenario()
    s.marker.parent.mkdir()
    s.marker.write_text(json.dumps({"uid": UID, "gid": GID}))
    s.marker.chmod(0o600)
    s.world["account"] = SimpleNamespace(pw_uid=UID, pw_gid=GID, pw_dir=str(s.home))
    if spoil == "directory":
        s.marker.parent.chmod(0o777)
    else:
        s.world["account"].pw_dir = str(s.home.parent)
    try:
        s.call()
        raise AssertionError(spoil + " was accepted")
    except RuntimeError:
        pass
    assert s.world["calls"] == [] and not s.home.exists()

# Without the record, a leftover group or an unfinished account is somebody else's: nothing runs.
for existing in ({"group": SimpleNamespace(gr_gid=GID, gr_mem=[])},
                 {"account": SimpleNamespace(pw_uid=UID, pw_gid=GID, pw_dir="/nonexistent-codexia")}):
    leftover = scenario(**existing)
    try:
        leftover.call()
        raise AssertionError("unknown resource was adopted")
    except RuntimeError:
        pass
    assert leftover.world["calls"] == [] and not leftover.marker.exists()
`,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
});
