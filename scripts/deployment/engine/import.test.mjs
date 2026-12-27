import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { withHostLock } from './lock.mjs';
import { changedAttributeNames, classifyImportFailure, failureDetail, importObservedResources, PlanStopped } from './tofu.mjs';

// A real child process under the real host lock: a stand-in `tofu` keeps its "State" in the working directory so the
// import transaction's own checks (State readable, id-bound imports, State matching the observation) are exercised.
const approvedTarget = { accountId: 'acc', zoneId: 'zone' };
const fakeTofu = `#!${process.execPath}
const fs = require('node:fs');
const file = process.cwd() + '/fake-state.json';
const args = process.argv.slice(2);
const read = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { resources: [] };
if (args[0] === 'init') process.exit(0);
if (args[0] === 'state' && args[1] === 'pull') {
  if (fs.existsSync(process.cwd() + '/broken')) { console.error('database does not exist'); process.exit(1); }
  const state = read(); console.log(state.resources.length ? JSON.stringify(state) : ''); process.exit(0);
}
if (args[0] === 'import') {
  if (fs.existsSync(process.cwd() + '/import-fails')) { console.error('Error: Invalid index on tunnel.tf for ' + process.env.CLOUDFLARE_API_TOKEN); process.exit(1); }
  fs.appendFileSync(process.cwd() + '/calls.log', args.join(' ') + '\\n');
  const [address, id] = args.slice(-2);
  const match = /^(\\w+)\\.(\\w+)(?:\\["(.*)"\\])?$/.exec(address);
  const state = read();
  state.resources.push({ mode: 'managed', type: match[1], name: match[2], instances: [{ ...(match[3] ? { index_key: match[3] } : {}), attributes: { id: id.split('/').at(-1) } }] });
  fs.writeFileSync(file, JSON.stringify(state)); process.exit(0);
}
process.exit(1);
`;

function workspace() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'import-home-'));
  const directory = path.join(home, '.config/codexia-opentofu');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(directory, name), 'secret\n', { mode: 0o600 });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'import-work-'));
  const tofuBinary = path.join(work, 'tofu');
  fs.writeFileSync(tofuBinary, fakeTofu, { mode: 0o700 });
  return {
    home,
    work,
    config: {
      serviceHome: home,
      socketDirectory: '/run/pg',
      cliConfigFile: '/c/cli.tfrc',
      tofuBinary,
      workingDirectory: work,
      token: 'x'.repeat(30),
    },
    cleanup: () => {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(work, { recursive: true, force: true });
    },
  };
}

const observation = {
  target: approvedTarget,
  existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': 'tun-1', 'cloudflare_zero_trust_access_application.probe["a"]': 'app-1' },
  absent: ['cloudflare_dns_record.product'],
};
const imports = [
  { address: 'cloudflare_zero_trust_tunnel_cloudflared.codexia', importId: 'acc/tun-1' },
  { address: 'cloudflare_zero_trust_access_application.probe["a"]', importId: 'accounts/acc/app-1' },
];

test('observed resources are imported once, bound to the observation, and a rerun is a no-op', async () => {
  const w = workspace();
  try {
    const run = () =>
      withHostLock(w.work, lock =>
        importObservedResources(lock, w.config, { approvedTarget, observation, imports, confirm: async () => true }),
      );
    const first = await run();
    assert.equal(first.status, 'IMPORTED');
    assert.equal(first.imported.length, 2);
    const logged = fs.readFileSync(path.join(w.work, 'calls.log'), 'utf8');
    assert.match(logged, /import -input=false .* cloudflare_zero_trust_access_application\.probe\["a"\] accounts\/acc\/app-1/u);
    assert.ok(!logged.includes(w.config.token), 'the token never reaches argv');
    const second = await run();
    assert.equal(second.status, 'NOOP');
    assert.equal(fs.readFileSync(path.join(w.work, 'calls.log'), 'utf8'), logged, 'converged State is not imported again');
  } finally {
    w.cleanup();
  }
});

test('an import that is not backed by the observation, or whose ID differs, never reaches OpenTofu', async () => {
  const w = workspace();
  try {
    const attempt = list =>
      withHostLock(w.work, lock =>
        importObservedResources(lock, w.config, { approvedTarget, observation, imports: list, confirm: async () => true }),
      );
    await assert.rejects(attempt([{ address: 'cloudflare_dns_record.product', importId: 'zone/rec' }]), /not backed by an observation/u);
    await assert.rejects(
      attempt([{ address: 'cloudflare_zero_trust_tunnel_cloudflared.codexia', importId: 'acc/other' }]),
      /observed resource id/u,
    );
    await assert.rejects(
      withHostLock(w.work, lock =>
        importObservedResources(lock, w.config, {
          approvedTarget: { accountId: 'x', zoneId: 'zone' },
          observation,
          imports,
          confirm: async () => true,
        }),
      ),
      /differs from the approved target/u,
    );
    assert.ok(!fs.existsSync(path.join(w.work, 'calls.log')));
  } finally {
    w.cleanup();
  }
});

test('an unreadable State (lost database or key) imports nothing', async () => {
  const w = workspace();
  try {
    fs.writeFileSync(path.join(w.work, 'broken'), '');
    await assert.rejects(
      withHostLock(w.work, lock =>
        importObservedResources(lock, w.config, { approvedTarget, observation, imports, confirm: async () => true }),
      ),
      /State is unreadable/u,
    );
    assert.ok(!fs.existsSync(path.join(w.work, 'calls.log')));
  } finally {
    w.cleanup();
  }
});

test('the import needs the held host lock and the owner-only State credentials', async () => {
  const w = workspace();
  try {
    await assert.rejects(
      importObservedResources({ held: () => false }, w.config, { approvedTarget, observation, imports, confirm: async () => true }),
      /host lock/u,
    );
    fs.chmodSync(path.join(w.home, '.config/codexia-opentofu/state.pgpass'), 0o644);
    await assert.rejects(
      withHostLock(w.work, lock =>
        importObservedResources(lock, w.config, { approvedTarget, observation, imports, confirm: async () => true }),
      ),
      /owner-only/u,
    );
  } finally {
    w.cleanup();
  }
});

test('a refused import approval imports nothing and the approval sees exactly the pending list', async () => {
  const w = workspace();
  try {
    let seen = null;
    const result = await withHostLock(w.work, lock =>
      importObservedResources(lock, w.config, {
        approvedTarget,
        observation,
        imports,
        confirm: async ({ pending }) => {
          seen = pending;
          return false;
        },
      }),
    );
    assert.equal(result.status, 'NOT_APPROVED');
    assert.deepEqual(seen.map(item => item.address).sort(), imports.map(item => item.address).sort());
    assert.ok(!fs.existsSync(path.join(w.work, 'calls.log')), 'nothing reached OpenTofu import');
  } finally {
    w.cleanup();
  }
});

import assert2 from 'node:assert/strict';
import { test as test2 } from 'node:test';
import { describeChanges as describePlanChanges } from './tofu.mjs';

test2('the approval shows the concrete redacted before/after of each change, never a secret', () => {
  const lines = describePlanChanges({
    resource_changes: [
      { address: 'a.noop', change: { actions: ['no-op'], before: { x: 1 }, after: { x: 1 } } },
      {
        address: 'cloudflare_zero_trust_tunnel_cloudflared.codexia',
        change: {
          actions: ['update'],
          before: { name: 'old', secret: 'S3CRET', ttl: 1 },
          after: { name: 'new', secret: 'N3WSECRET', ttl: 1 },
          before_sensitive: { secret: true },
          after_sensitive: { secret: true },
          after_unknown: { id: true },
        },
      },
    ],
  });
  const text = lines.join('\n');
  assert2.match(text, /変更: cloudflare_zero_trust_tunnel_cloudflared\.codexia \[update\]/u);
  assert2.match(text, /name: "old" -> "new"/u);
  assert2.match(text, /id: null -> \(適用後に決定\)/u);
  assert2.doesNotMatch(text, /S3CRET|N3WSECRET|a\.noop|ttl/u);
});

test2('removed, added and reordered Tunnel ingress rules are printed whole', () => {
  const kept = { hostname: 'app.example', path: null, origin_request: { access: { aud_tag: ['a'.repeat(64)] } } };
  const open = { hostname: 'app.example', path: null, origin_request: { access: null } };
  const linesFor = (before, after) =>
    describePlanChanges({
      resource_changes: [
        {
          address: 't.config',
          change: { actions: ['update'], before: { config: { ingress: before } }, after: { config: { ingress: after } } },
        },
      ],
    }).slice(1);
  assert2.deepEqual(linesFor([open, open, kept], [kept]), [
    `  ingress - 1番目: {"hostname":"app.example","origin_request":{"access":null},"path":null}`,
    `  ingress - 2番目: {"hostname":"app.example","origin_request":{"access":null},"path":null}`,
  ]);
  assert2.match(linesFor([kept], [kept, open])[0], /ingress \+ 2番目/u);
  assert2.match(linesFor([kept, open], [open, kept])[0], /順序変更後 1番目/u);
});

test('a failed import reports only a secret-free class, never the OpenTofu stderr', async () => {
  const w = workspace();
  try {
    fs.writeFileSync(path.join(w.work, 'import-fails'), '');
    await assert.rejects(
      withHostLock(w.work, lock =>
        importObservedResources(lock, w.config, { approvedTarget, observation, imports, confirm: async () => true }),
      ),
      error => {
        assert.match(error.message, /import of \S+ failed \(CONFIGURATION_EVALUATION\); observe before any retry/u);
        assert.ok(!error.message.includes('tunnel.tf') && !error.message.includes(w.config.token), 'no stderr text in the error');
        return true;
      },
    );
  } finally {
    w.cleanup();
  }
});

test('import failures fall into a fixed set of classes', () => {
  for (const [stderr, expected] of [
    ['Error: ... 403 Authentication error', 'PERMISSION_DENIED'],
    ['Error: Cannot import non-existent remote object', 'RESOURCE_NOT_FOUND'],
    ['Error: Invalid index', 'CONFIGURATION_EVALUATION'],
    ['Error: Error acquiring the state lock', 'STATE_BACKEND'],
    ['Error: Failed to load plugin schemas', 'PROVIDER'],
    ['something else', 'UNCLASSIFIED'],
    [undefined, 'UNCLASSIFIED'],
  ]) {
    assert.equal(classifyImportFailure(stderr), expected, String(stderr));
  }
});

test('a stopped plan names the addresses and the changed attribute names, never the values', () => {
  const plan = {
    resource_changes: [
      { address: 'a.b["x"]', change: { before: { tags: ['one'], secret: 'old-value' }, after: { tags: ['two'], secret: 'old-value' } } },
    ],
  };
  assert.deepEqual(changedAttributeNames(plan, 'a.b["x"]'), ['tags']);
  const stopped = new PlanStopped({ violations: [{ code: 'unapproved-update', address: 'a.b["x"]' }] }, plan);
  assert.match(stopped.message, /unapproved-update a\.b\["x"\] \[tags\]/u);
  assert.ok(!stopped.message.includes('old-value') && !stopped.message.includes('two'));
  assert.match(new PlanStopped({ violations: [{ code: 'x', address: 'y' }] }).message, /x y$/u);
});

test('a failed command keeps only its class, the failing address and the Cloudflare error number', () => {
  const stderr = [
    'Error: failed to make http request: Authorization: Bearer secret-token-value',
    '  with cloudflare_workers_route.codexia["x.example.com/*"],',
    '  on worker.tf line 9: {"code":10020,"message":"script has no deployment"}',
  ].join('\n');
  const detail = failureDetail(stderr);
  assert.equal(detail, 'UNCLASSIFIED at cloudflare_workers_route.codexia["x.example.com/*"] cf=10020');
  assert.ok(!detail.includes('secret-token-value') && !detail.includes('no deployment'));
  assert.equal(failureDetail('already exists'), 'RESOURCE_CONFLICT');
  assert.equal(
    failureDetail('400 Bad Request {"code":12130,"message":"access.api.error.invalid_request: bad version 0123456789abcdef01234567"}'),
    'UNCLASSIFIED cf=12130 (access.api.error.invalid_request)',
  );
  assert.equal(failureDetail(undefined), 'UNCLASSIFIED');
});
