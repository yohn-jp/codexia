import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { guard } from './plan-guard.mjs';

const contract = JSON.parse(readFileSync('deploy/opentofu/cloudflare/import-contract.json', 'utf8'));
const plan = (...changes) => ({
  format_version: '1.2',
  resource_changes: changes.map(([address, actions, before, after, mode = 'managed']) => ({
    address,
    mode,
    change: { actions, before, after },
  })),
});
const run = (p, options = {}) => guard(p, { contract, ...options });
const codes = r => r.violations.map(v => `${v.code}:${v.address}`);

test('an up-to-date plan passes and counts no-ops and data reads', () => {
  const result = run(
    plan(
      ['cloudflare_zero_trust_tunnel_cloudflared.codexia', ['no-op']],
      ['data.cloudflare_zero_trust_tunnel_cloudflared_token.codexia', ['read'], null, null, 'data'],
    ),
  );
  assert.deepEqual([result.verdict, result.summary.noop, result.summary.read], ['PASS', 1, 1]);
});

test('replacement is never admitted and deletion only for declared transition resources', () => {
  const all = new Set(['cloudflare_zero_trust_tunnel_cloudflared.codexia', 'cloudflare_worker.frontend']);
  const result = run(
    plan(['cloudflare_zero_trust_tunnel_cloudflared.codexia', ['delete', 'create']], ['cloudflare_worker.frontend', ['delete']]),
    { allowCreate: all, allowUpdate: all, allowDelete: all },
  );
  assert.deepEqual(codes(result), ['replacement:cloudflare_zero_trust_tunnel_cloudflared.codexia', 'deletion:cloudflare_worker.frontend']);
  assert.equal(result.verdict, 'STOP');
});

test('retired Access resources in a managed State are deleted only by an approved Plan, never replaced', () => {
  const retired = [
    'cloudflare_zero_trust_access_policy.probe',
    'cloudflare_zero_trust_access_application.probe["backend"]',
    'cloudflare_zero_trust_access_application.probe["frontend"]',
    'cloudflare_zero_trust_access_application.native[0]',
    'cloudflare_zero_trust_access_service_token.purpose["probe"]',
  ];
  const deletion = plan(...retired.map(address => [address, ['delete']]));
  assert.deepEqual(
    codes(run(deletion)),
    retired.map(address => `unapproved-deletion:${address}`),
  );
  assert.equal(run(deletion, { allowDelete: new Set(retired) }).verdict, 'PASS');
  const ssh = 'cloudflare_zero_trust_access_service_token.purpose["ssh_bootstrap"]';
  assert.deepEqual(codes(run(plan([ssh, ['delete']]), { allowDelete: new Set([ssh]) })), [`deletion:${ssh}`]);
  const token = retired.at(-1);
  assert.deepEqual(codes(run(plan([token, ['delete', 'create']]), { allowDelete: new Set([token]), allowRotate: new Set([token]) })), [
    `replacement:${token}`,
  ]);
});

test('a lost State plans every resource as a create and is refused until absence is attested per address', () => {
  const creates = Object.keys(contract.resources).map(address => [address, ['create']]);
  const refused = run(plan(...creates));
  assert.equal(refused.verdict, 'STOP');
  assert.ok(refused.violations.every(v => v.code === 'unattested-create'));
  const attested = run(plan(...creates), { allowCreate: new Set(Object.keys(contract.resources)) });
  assert.equal(attested.verdict, 'PASS');
  const partial = run(plan(['cloudflare_dns_record.product', ['create']], ['cloudflare_dns_record.management', ['create']]), {
    allowCreate: new Set(['cloudflare_dns_record.product']),
  });
  assert.deepEqual(codes(partial), ['unattested-create:cloudflare_dns_record.management']);
});

test('instances of a declared for_each resource inherit the contract of their base address', () => {
  const result = run(
    plan(
      ['cloudflare_zero_trust_access_service_token.purpose["ssh_production"]', ['no-op']],
      ['cloudflare_workers_route.codexia["h.example/*"]', ['no-op']],
    ),
  );
  assert.equal(result.verdict, 'PASS');
});

test('a resource outside the contract, such as a shared policy body, is always refused', () => {
  const result = run(plan(['cloudflare_zero_trust_access_policy.shared_author', ['update']], ['cloudflare_zone_setting.waf', ['create']]), {
    allowCreate: new Set(['cloudflare_zone_setting.waf']),
    allowUpdate: new Set(['cloudflare_zero_trust_access_policy.shared_author']),
  });
  assert.deepEqual(codes(result), [
    'unmanaged-resource:cloudflare_zero_trust_access_policy.shared_author',
    'unmanaged-resource:cloudflare_zone_setting.waf',
  ]);
});

test('import residue needs update approval; Secret rotation needs its own approval that an update approval never implies', () => {
  const app = 'cloudflare_zero_trust_access_application.product';
  const token = 'cloudflare_zero_trust_access_service_token.purpose["ssh_bootstrap"]';
  const changed = [token, ['update'], { client_secret_version: 1 }, { client_secret_version: 2 }];
  const residue = plan([app, ['update'], { auto_redirect_to_identity: false }, { auto_redirect_to_identity: null }], changed);
  assert.deepEqual(codes(run(residue)), [`unapproved-update:${app}`, `secret-rotation:${token}`]);
  assert.deepEqual(codes(run(residue, { allowUpdate: new Set([app, token]) })), [`secret-rotation:${token}`]);
  assert.equal(run(residue, { allowUpdate: new Set([app]), allowRotate: new Set([token]) }).verdict, 'PASS');
  // A secret the plan cannot prove unchanged counts as a rotation, whatever the version says.
  const unprovable = plan([token, ['update'], { client_secret_version: 1 }, { client_secret_version: 1 }]);
  unprovable.resource_changes[0].change.after_unknown = { client_secret: true };
  assert.deepEqual(codes(run(unprovable, { allowUpdate: new Set([token]) })), [`secret-rotation:${token}`]);
  assert.equal(run(unprovable, { allowRotate: new Set([token]) }).verdict, 'PASS');
  // An ordinary tag change with the secret known and unchanged is a normal update.
  const ordinary = plan([
    token,
    ['update'],
    { client_secret_version: 1, tags: { a: 'x' } },
    { client_secret_version: 1, tags: { a: 'y' } },
  ]);
  assert.equal(run(ordinary, { allowUpdate: new Set([token]) }).verdict, 'PASS');
});

test('malformed input is refused rather than treated as an empty plan', () => {
  assert.equal(run({}).verdict, 'STOP');
});

test('an adopted Tunnel whose observed ingress differs (service host, missing management hostname) converges only as an approved in-place config update', () => {
  const tunnel = 'cloudflare_zero_trust_tunnel_cloudflared.codexia';
  const config = 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia';
  const before = { config: { ingress: [{ hostname: 'p.example', service: 'http://codexia-api:3000' }, { service: 'http_status:404' }] } };
  const after = {
    config: {
      ingress: [
        { hostname: 'p.example', service: 'unix:/run/codexia-ingress.sock' },
        { hostname: 'm.example', service: 'ssh://127.0.0.1:22' },
        { service: 'http_status:404' },
      ],
    },
  };
  const adopted = plan([tunnel, ['no-op']], [config, ['update'], before, after]);
  assert.deepEqual(codes(run(adopted)), [`unapproved-update:${config}`]);
  assert.equal(run(adopted, { allowUpdate: new Set([config]) }).verdict, 'PASS');
  // The Tunnel identity is never traded for the ingress: replacing it stays refused even when the config update is approved.
  const recreated = plan([tunnel, ['delete', 'create']], [config, ['update'], before, after]);
  assert.deepEqual(codes(run(recreated, { allowCreate: new Set([tunnel]), allowUpdate: new Set([config, tunnel]) })), [
    `replacement:${tunnel}`,
  ]);
});

test('removal admits only approved deletions of contract resources', () => {
  const address = 'cloudflare_zero_trust_tunnel_cloudflared.codexia';
  const approved = { removal: true, allowDelete: new Set([address]) };
  assert.deepEqual(codes(run(plan([address, ['delete']]), approved)), []);
  assert.deepEqual(codes(run(plan([address, ['delete']]), { removal: true })), [`unapproved-deletion:${address}`]);
  assert.deepEqual(codes(run(plan([address, ['delete', 'create']]), approved)), [`replacement:${address}`]);
});
