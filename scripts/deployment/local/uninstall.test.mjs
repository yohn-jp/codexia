import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireHostLock, HostLockBusy } from '../engine/lock.mjs';
import { unresumableInstallation } from './session.mjs';
import { stateVolumeAbsent, uninstallCloudflare } from './uninstall.mjs';

const resources = [
  { address: 'cloudflare_dns_record.product', attributes: { id: 'dns', name: 'codexia.example.com' } },
  { address: 'cloudflare_zero_trust_tunnel_cloudflared.codexia', attributes: { id: 'tunnel' } },
];

function removal({ read = async () => resources, state = true, retained = false, absent = true, answer = 'codexia.example.com' } = {}) {
  const calls = [];
  const run = uninstallCloudflare({
    hasState: () => state,
    stateAbsent: () => absent,
    retainedState: () => retained,
    recover: async () => calls.push('recover'),
    readResources: async () => {
      calls.push('read');
      return read();
    },
    select: async () => {
      calls.push('select');
      return { accountId: 'account', zoneId: 'zone' };
    },
    destroy: async ({ confirm }) => {
      calls.push('plan');
      await confirm({ digest: 'a'.repeat(64), recorded: resources, unrecorded: [] });
      calls.push('apply');
      return { status: 'REMOVED' };
    },
    confirm: async expected => {
      calls.push(`confirm:${expected}`);
      return answer;
    },
    stopConnector: async () => calls.push('stop'),
    assertNoConnectors: async () => calls.push('connectors'),
    notice: () => {},
  });
  return { run, calls };
}

test('the Plan is approved before the connector stops and the saved Plan is applied', async () => {
  const { run, calls } = removal();
  await run;
  assert.deepEqual(calls, ['read', 'select', 'plan', 'confirm:codexia.example.com', 'stop', 'connectors', 'apply']);
});

test('a wrong confirmation or an unreadable State deletes nothing', async () => {
  const rejected = removal({ answer: 'yes' });
  await assert.rejects(rejected.run, { code: 'NOT_APPROVED' });
  assert.ok(!rejected.calls.includes('stop') && !rejected.calls.includes('apply'));
  const unreadable = removal({ read: () => Promise.reject(new Error('unreadable')) });
  await assert.rejects(unreadable.run, /unreadable/u);
  assert.deepEqual(unreadable.calls, ['read']);
});

test('a retained State goes through the existing recovery before it is read', async () => {
  const { run, calls } = removal({ retained: true });
  await run;
  assert.deepEqual(calls.slice(0, 3), ['select', 'recover', 'read']);
});

test('without a State or a record Cloudflare is not selected and the VM removal is still approved', async () => {
  for (const input of [{ state: false }, { read: async () => [] }]) {
    const { run, calls } = removal({ ...input, answer: 'uninstall' });
    await run;
    assert.ok(calls.includes('confirm:uninstall') && !calls.includes('select'));
  }
});

test('missing credentials never prove that there is no State', async () => {
  for (const input of [{ retained: true }, { absent: false }]) {
    const { run, calls } = removal({ state: false, answer: 'uninstall', ...input });
    await assert.rejects(run, { code: 'STATE_UNPROVEN' });
    assert.deepEqual(calls, []);
  }
});

test('only Podman on the product graph root proves that there is no State volume', () => {
  const observe = (root, exists, status = 0) =>
    stateVolumeAbsent('/home/codexia', (_, [command]) =>
      command === 'info' ? { status, stdout: `${root}\n` } : { status: exists, stdout: '' },
    );
  const product = '/home/codexia/.local/share/containers/storage';
  assert.equal(observe(product, 1), true);
  assert.equal(observe(product, 0), false);
  assert.equal(observe(product, 125), false);
  assert.equal(observe(product, 1, 125), false);
  assert.equal(observe('/srv/other-graphroot', 1), false);
});

test('only an installation this release cannot continue stops, and removal is recommended only when proven empty', () => {
  const plan = (D, blockers) => ({ blockers, candidateRoute: 'R3', observation: { state: { D, A: 'pending', H: 'ok' } } });
  const host = (database, rest = {}) => ({ backend: { state: 'absent' }, database, topology: {}, ...rest });
  const judge = (database, { D = 'compatible', blockers = [], ...rest } = {}) =>
    unresumableInstallation({ plan: plan(D, blockers), host: host(database, rest), image: 'image@new' });

  assert.equal(judge({ setupImage: 'image@old', authoringEmpty: true }).removable, true);
  assert.equal(judge({ setupImage: 'image@old' }).removable, false);
  assert.equal(judge({ setupImage: 'image@old', authoringEmpty: true }, { backend: { state: 'unknown' } }).removable, false);
  assert.match(judge({ setupImage: 'image@new' }, { D: 'incompatible', blockers: ['unsupported'] }).reason, /データベース/u);
  assert.equal(judge({ setupImage: 'image@new' }), null);
  // An untouched database still belongs to the first installation that recorded its image.
  assert.equal(judge({ intentImage: 'image@old', authoringEmpty: true }).removable, true);
  assert.equal(judge(null), null);
  // A completed, serving or data-holding installation is never stopped here.
  assert.equal(judge({ setupImage: 'image@old' }, { topology: { releaseRecord: true } }), null);
  assert.equal(judge({ setupImage: 'image@old' }, { backend: { state: 'running' } }), null);
  assert.equal(judge({ setupImage: 'image@old' }, { transaction: {} }), null);
  assert.equal(judge({ setupImage: 'image@old', authoringEmpty: false }), null);
  assert.equal(judge({ setupImage: 'image@old', authState: 'ready' }), null);
  // Without a plan the recorded image alone decides.
  const early = unresumableInstallation({ plan: null, host: host({ setupImage: 'image@old' }), image: 'image@new' });
  assert.match(early.reason, /版/u);
});

test('the removal shares the parent lock and excludes every other holder', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-uninstall-lock-'));
  try {
    const parent = acquireHostLock(directory);
    const shared = acquireHostLock(directory, { inherited: parent.stdio.at(-1) });
    assert.ok(shared.held());
    assert.throws(() => acquireHostLock(directory), HostLockBusy);
    shared.release();
    // A removal that began after the entry check is still seen once the lock is held, and the lock is given back.
    assert.throws(() => acquireHostLock(directory, { removing: () => true }), /撤去が途中/u);
    acquireHostLock(directory).release();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// The root half runs against a temporary root with every system command faked.
const rootHalf = `
import contextlib, importlib.util, io, json, os, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("uninstall", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.time.sleep = lambda _: None
identity = (os.getuid(), os.getgid())

def machine(active="inactive", mount=None, owner=identity[0], filesystem="ext4", member=None, lingering=0):
    root = Path(tempfile.mkdtemp())
    for name in ("home/codexia", "etc/codexia", "var/lib/codexia-bootstrap", "var/lib/codexia-origin", "srv/shared", "usr/bin"):
        (root / name).mkdir(parents=True)
    # A stopped runtime may leave an inode in the dedicated origin directory.
    (root / "var/lib/codexia-origin/api.sock").write_text("stale")
    (root / "usr/bin/cloudflared").write_text("shared")
    os.chmod(root / "home/codexia", 0o700)
    accounts = {"codexia": SimpleNamespace(pw_dir=str(root / "home/codexia"), pw_uid=identity[0], pw_gid=identity[1])}
    commands = []
    remaining_processes = [lingering]
    def run(argv, **kwargs):
        name = argv[0].rsplit("/", 1)[1]
        commands.append(name)
        if name == "userdel":
            accounts.clear()
        if name == "systemctl" and argv[1] == "show":
            return SimpleNamespace(returncode=0, stdout=active + chr(10))
        if name == "passwd":
            return SimpleNamespace(returncode=0, stdout="codexia L")
        if name == "pgrep":
            remaining_processes[0] -= 1
            return SimpleNamespace(returncode=0 if remaining_processes[0] >= 0 else 1, stdout="")
        return SimpleNamespace(returncode=0, stdout="")
    table = f"1 0 8:1 / / rw - {filesystem} /dev/sda1 rw"
    if mount is not None:
        table += chr(10) + f"2 1 0:1 / {root / mount} rw - nfs server:/backup rw"
    shared = SimpleNamespace(gr_gid=identity[1], gr_mem=[member] if member else [])
    group = lambda _: shared
    everyone = lambda: []
    remove = lambda *args, **kwargs: module.remove_vm(*args, **kwargs, mountinfo=lambda: table, system_owner=owner,
                                                     group=group, everyone=everyone)
    inspect = lambda base: module.inspect_vm(base, lambda: table, owner)
    return root, accounts, commands, run, remove, inspect, group

def attempt(state, args=(), status=0, done=True, approve=False):
    root, accounts, commands, run, remove, inspect, group = state
    seen = []
    def cloudflare(args, lock_fd):
        seen.append("cloudflare")
        return status, done
    def ask(*_):
        seen.append("ask")
        return approve
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            code = module.uninstall(list(args), root=root, run=run, ask=ask, lookup=accounts.__getitem__,
                                    cloudflare=cloudflare, lock=lambda *_: os.open(os.devnull, os.O_RDONLY),
                                    identity=identity, path_check=lambda: None, remove=remove,
                                    inspect=inspect, owner=identity[0], group=group,
                                    everyone=lambda: [])
    except RuntimeError:
        code = "refused"
    return {"code": code, "asked": seen, "accountRemoved": "userdel" in commands,
            "left": module.remaining(root, accounts.__getitem__),
            "originLeft": (root / "var/lib/codexia-origin").exists(),
            "other": (root / "srv/shared").is_dir() and (root / "usr/bin/cloudflared").is_file(),
            "commands": len(commands)}

results = {
    "help": attempt(machine(), args=["--help"]),
    "unreported": attempt(machine(), done=False),
    "failed": attempt(machine(), status=3),
    "active": attempt(machine(active="active")),
    "unknown": attempt(machine(active="")),
    "mounted": attempt(machine(mount="home/codexia/backup")),
    "originMounted": attempt(machine(mount="var/lib/codexia-origin")),
    "exiting": attempt(machine(lingering=2)),
    "surviving": attempt(machine(lingering=1000)),
    "sharedHome": attempt(machine(mount="home")),
    "remoteDisk": attempt(machine(filesystem="nfs4")),
    "sharedGroup": attempt(machine(member="operator")),
    "foreign": attempt(machine(owner=identity[0] + 1)),
    "done": attempt(machine()),
}
orphaned = machine()
orphaned[1].clear()
results["orphaned"] = attempt(orphaned, approve=True)
homeless = machine()
(homeless[0] / "home/codexia").rmdir()
results["homeless"] = attempt(homeless, approve=True)
partial = machine()
(partial[0] / module.supervisor.UNINSTALL_MARKER).write_text('{"uid":')
results["partialMarker"] = attempt(partial, approve=True)
# An interrupted record write leaves only its staged file, which never counts as a started removal.
staged = machine()
(staged[0] / (module.supervisor.UNINSTALL_MARKER + ".new")).write_text('{"uid":')
results["staged"] = attempt(staged)
interrupted = machine()
marker = interrupted[0] / module.supervisor.UNINSTALL_MARKER
marker.write_text(json.dumps({"uid": identity[0], "gid": identity[1]}))
marker.chmod(0o600)
results["markerRefused"] = attempt(interrupted)
results["markerApproved"] = attempt(interrupted, approve=True)
results["rerun"] = attempt(interrupted)

def session(chain, address="192.0.2.1", cloudflare=False, clients=()):
    names = dict(enumerate(chain.split(), start=2))
    # Artificial tmux clients each have their own actual sshd ancestor.
    for index, is_cf in enumerate(clients):
        names[100 + index * 10] = "tmux-client"
        names[101 + index * 10] = "sshd-session"
    def stat_of(pid):
        return names[pid], pid + 1 if pid + 1 in names else 1
    def env(pid):
        client = "127.0.0.1" if pid >= 100 else address
        port = 1000 + (pid - 100) // 10 if pid >= 100 else 5
        return f"SSH_CONNECTION={client} {port} 127.0.0.1 22".encode()
    def peer(connection):
        return cloudflare if connection.split()[1] == "5" else clients[int(connection.split()[1]) - 1000]
    try:
        module.refuse_cloudflare_ssh(start=2, environment=env, stat_of=stat_of,
                                    peer=peer, clients=lambda _: [100 + i * 10 for i in range(len(clients))])
        return "allowed"
    except RuntimeError:
        return "refused"
results["sessions"] = [
    session("python sudo bash sshd-session sshd"),
    session("python sudo bash sshd", "::1", True),
    session("python sudo bash sshd-session", "127.0.0.1", True),
    session("python sudo bash sshd-session", "::ffff:127.0.0.1", True),
    session("python sudo bash sshd-session", "127.0.0.1"), # direct localhost SSH
    session("python sudo bash login"),
    session("python sudo claude node"), # agent/Remote Control, no SSH ancestor
    session("python sudo bash tmux:server", clients=(False,)),
    session("python sudo bash tmux:server", clients=(True,)),
    session("python sudo bash tmux:server", clients=(True, False)),
    session("python sudo bash tmux:server bash sshd-session", "127.0.0.1", True), # stale server ancestry
    session("python sudo bash SCREEN sshd"),
    session("python sudo bash login screen"),
]
def peer(connection, main_pid="123", sockets='users:(("cloudflared",pid=123,fd=9))', status=0):
    commands = []
    def run(argv, **kwargs):
        commands.append(argv)
        return SimpleNamespace(returncode=status, stdout=main_pid if argv[0].endswith("systemctl") else sockets)
    return module.cloudflare_ssh_peer(connection, run=run), commands
results["socket"] = [
    peer("127.0.0.1 50000 127.0.0.1 22")[0],
    peer("::ffff:127.0.0.1 50000 ::ffff:127.0.0.1 22")[0],
    peer("127.0.0.1 50000 127.0.0.1 22", sockets='users:(("ssh",pid=321,fd=9))')[0],
    peer("127.0.0.1 50000 127.0.0.1 22", sockets='users:(("cloudflared",pid=1234,fd=9))')[0],
    peer("127.0.0.1 50000 127.0.0.1 22", status=1)[0],
    peer("garbage")[0],
    peer("192.0.2.1 50000 127.0.0.1 22")[0],
]
# Linux process data and the tmux read-only client query are independently joined.
def tmux_lookup(tty_match=True, owner_match=True, pipe=False):
    commands = []
    fake_path = lambda value: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_uid=1001, st_mode=0o20600, st_rdev=7),
        lstat=lambda: SimpleNamespace(st_uid=1001 if owner_match else 1002, st_mode=0o140600))
    def run(argv, **kwargs):
        commands.append(argv)
        return SimpleNamespace(returncode=0, stdout=chr(10).join(["pane 5 $8 /dev/pts/7", "pane 5 $9 /dev/pts/7", "pane 10 $0 /dev/pts/8", "client 101 $8", "client 102 $9", "client 103 $0", ""]))
    chain = [(2, "python"), (3, "sudo"), (4, "bash"), (5, "claude"), (6, "tmux: server")]
    with patch.object(module, "Path", fake_path), patch.object(module, "process_input_device", lambda p: None if pipe and p == 4 else (7 if tty_match or p == 4 else 8)), \
         patch.object(module, "process_variables", lambda p: {b"TMUX": b"/tmp/tmux-1001/default,6,0"}), \
         patch.object(module.pwd, "getpwuid", lambda _: SimpleNamespace(pw_uid=1001, pw_gid=1001, pw_name="operator")), \
         patch.dict(module.os.environ, {"SUDO_USER": "operator"}):
        found = module.tmux_clients(chain, run=run)
    return [found, commands]
results["tmuxLookup"] = [tmux_lookup(), tmux_lookup(tty_match=False), tmux_lookup(owner_match=False), tmux_lookup(pipe=True)]
print(json.dumps(results))
`;

test('the VM side is removed only after an approved completion, proven stops and clear mount boundaries', () => {
  const script = fileURLToPath(new URL('./uninstall.py', import.meta.url));
  const child = spawnSync('python3', ['-I', '-c', rootHalf, script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const results = JSON.parse(child.stdout);
  const outcome = name => {
    const { code, asked, accountRemoved, left, other } = results[name];
    assert.ok(other, name);
    return [code, asked, accountRemoved, left];
  };
  const kept = (code, asked = ['cloudflare']) => [code, asked, false, true];
  assert.deepEqual(outcome('help'), kept(0, []));
  assert.equal(results.help.commands, 0);
  assert.deepEqual(outcome('unreported'), kept(3));
  assert.deepEqual(outcome('failed'), kept(3));
  for (const name of ['active', 'unknown']) assert.deepEqual(outcome(name), kept('refused'), name);
  // A preservation problem known in advance stops before anything in Cloudflare changes.
  for (const name of ['mounted', 'sharedHome', 'remoteDisk', 'sharedGroup', 'foreign', 'orphaned', 'homeless', 'partialMarker'])
    assert.deepEqual(outcome(name), kept('refused', []), name);
  assert.deepEqual(outcome('done'), [0, ['cloudflare'], true, false]);
  assert.equal(results.done.originLeft, false, 'a stale socket cannot be left for a new subordinate UID');
  assert.deepEqual(outcome('originMounted'), kept('refused', []));
  assert.equal(results.originMounted.originLeft, true);
  assert.deepEqual(outcome('staged'), [0, ['cloudflare'], true, false]);
  // A process that is still exiting is waited for; one that survives stops the removal before the account is deleted.
  assert.deepEqual(outcome('exiting'), [0, ['cloudflare'], true, false]);
  assert.deepEqual(outcome('surviving'), kept('refused'));
  assert.deepEqual(outcome('markerRefused'), kept('refused', ['ask']));
  assert.deepEqual(outcome('markerApproved'), [0, ['ask'], true, false]);
  assert.deepEqual(outcome('rerun').slice(0, 2), [0, []]);
  assert.deepEqual(results.sessions, [
    'allowed',
    'refused',
    'refused',
    'refused',
    'allowed',
    'allowed',
    'allowed',
    'allowed',
    'refused',
    'allowed',
    'allowed',
    'allowed',
    'allowed',
  ]);
  assert.deepEqual(results.socket, [true, true, false, false, false, false, false]);
  assert.deepEqual(results.tmuxLookup, [
    [
      [101, 102],
      [
        [
          '/usr/bin/setpriv',
          '--reuid=1001',
          '--regid=1001',
          '--init-groups',
          '/usr/bin/tmux',
          '-S',
          '/tmp/tmux-1001/default',
          'list-panes',
          '-a',
          '-F',
          'pane #{pane_pid} #{session_id} #{pane_tty}',
          ';',
          'list-clients',
          '-F',
          'client #{client_pid} #{session_id}',
        ],
      ],
    ],
    [[], []],
    [[], []],
    [[], []],
  ]);
});
