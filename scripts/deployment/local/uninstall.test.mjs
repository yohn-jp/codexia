import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { unresumableInstallation } from './session.mjs';
import { uninstallCloudflare } from './uninstall.mjs';

const resources = [
  { address: 'cloudflare_dns_record.product', attributes: { name: 'codexia.example.com', zone_id: 'zone' } },
  { address: 'cloudflare_zero_trust_tunnel_cloudflared.this', attributes: { account_id: 'account' } },
];

function removal({ read = async () => resources, answer = 'codexia.example.com' } = {}) {
  const calls = [];
  const run = uninstallCloudflare({
    readResources: read,
    confirm: async expected => {
      calls.push(['confirm', expected]);
      return answer;
    },
    connect: async target => calls.push(['connect', target]),
    stopConnector: async () => calls.push(['stop']),
    destroy: async () => calls.push(['destroy']),
    notice: () => {},
  });
  return { run, calls };
}

test('confirms the recorded hostname, then stops the connector before deleting what the State records', async () => {
  const { run, calls } = removal();
  await run;
  assert.deepEqual(calls, [
    ['confirm', 'codexia.example.com'],
    ['connect', { accountId: 'account', zoneId: 'zone', hostname: 'codexia.example.com' }],
    ['stop'],
    ['destroy'],
  ]);
});

test('a wrong confirmation changes nothing', async () => {
  const { run, calls } = removal({ answer: 'yes' });
  await assert.rejects(run, { code: 'NOT_APPROVED' });
  assert.equal(calls.length, 1);
});

test('without a readable or populated State nothing in Cloudflare is touched', async () => {
  for (const read of [async () => [], async () => Promise.reject(new Error('unreadable'))]) {
    const { run, calls } = removal({ read, answer: 'uninstall' });
    await run;
    assert.deepEqual(calls, [['confirm', 'uninstall']]);
  }
});

test('only an installation this release cannot continue is sent to uninstall', () => {
  const plan = (D, blockers) => ({ blockers, candidateRoute: 'R3', observation: { state: { D, A: 'pending', H: 'ok' } } });
  const host = (database, rest = {}) => ({ backend: { state: 'stopped' }, database, topology: {}, ...rest });
  const judge = (database, { D = 'compatible', blockers = [], ...rest } = {}) =>
    unresumableInstallation({ plan: plan(D, blockers), host: host(database, rest), image: 'image@new' })?.reason ?? null;

  assert.match(judge({ setupImage: 'image@old', authoringEmpty: true }), /版/u);
  assert.match(judge({ setupImage: 'image@new' }, { D: 'incompatible', blockers: ['unsupported'] }), /データベース/u);
  assert.equal(judge({ setupImage: 'image@new' }), null);
  assert.equal(judge(null), null);
  // A completed, serving or data-holding installation is never offered removal.
  assert.equal(judge({ setupImage: 'image@old' }, { topology: { releaseRecord: true } }), null);
  assert.equal(judge({ setupImage: 'image@old' }, { backend: { state: 'running' } }), null);
  assert.equal(judge({ setupImage: 'image@old' }, { transaction: {} }), null);
  assert.equal(judge({ setupImage: 'image@old', authoringEmpty: false }), null);
  assert.equal(judge({ setupImage: 'image@old', authState: 'ready' }), null);
});

// The root half runs against a temporary root with every system command faked.
const rootHalf = `
import importlib.util, json, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location("uninstall", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
root = Path(tempfile.mkdtemp())
for name in ("home/codexia", "etc/codexia", "var/lib/codexia-bootstrap"):
    (root / name).mkdir(parents=True)
account = SimpleNamespace(pw_dir=str(root / "home/codexia"), pw_uid=991)
accounts = {"codexia": account}
commands = []
def run(argv, **kwargs):
    commands.append(argv[0].rsplit("/", 1)[1])
    if argv[0].endswith("userdel"):
        accounts.clear()
    return SimpleNamespace(returncode=1 if argv[0].endswith("dpkg-query") else 0)
results = []
def attempt(status):
    calls = []
    def cloudflare(args):
        calls.append("cloudflare")
        return status
    code = module.uninstall([], root=root, run=run, ask=lambda *_: False, lookup=accounts.__getitem__, cloudflare=cloudflare)
    results.append({"code": code, "cloudflare": len(calls), "removedAccount": "userdel" in commands,
                    "left": module.remaining(root, run, accounts.__getitem__)})
attempt(3)
attempt(0)
attempt(0)
print(json.dumps(results))
`;

test('the VM side is removed only after Cloudflare succeeds, and a rerun removes nothing more', () => {
  const script = fileURLToPath(new URL('./uninstall.py', import.meta.url));
  const child = spawnSync('python3', ['-I', '-c', rootHalf, script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [
    { code: 3, cloudflare: 1, removedAccount: false, left: true },
    { code: 0, cloudflare: 1, removedAccount: true, left: false },
    { code: 0, cloudflare: 0, removedAccount: true, left: false },
  ]);
});
