import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { guard } from './plan-guard.mjs';

const contract = JSON.parse(readFileSync('deploy/opentofu/cloudflare/import-contract.json', 'utf8'));
const plan = (...changes) => ({ format_version: '1.2', resource_changes: changes.map(([address, actions, before, after, mode = 'managed']) => ({ address, mode, change: { actions, before, after } })) });
const run = (p, options = {}) => guard(p, { contract, ...options });
const codes = (r) => r.violations.map((v) => `${v.code}:${v.address}`);

test('an up-to-date plan passes and counts no-ops and data reads', () => {
  const result = run(plan(['cloudflare_zero_trust_tunnel_cloudflared.codexia', ['no-op']], ['data.cloudflare_zero_trust_tunnel_cloudflared_token.codexia', ['read'], null, null, 'data']));
  assert.deepEqual([result.verdict, result.summary.noop, result.summary.read], ['PASS', 1, 1]);
});

test('deletion and replacement are never admitted, even when the caller allows updates and creates', () => {
  const all = new Set(['cloudflare_zero_trust_tunnel_cloudflared.codexia', 'cloudflare_worker.frontend']);
  const result = run(plan(['cloudflare_zero_trust_tunnel_cloudflared.codexia', ['delete', 'create']], ['cloudflare_worker.frontend', ['delete']]), { allowCreate: all, allowUpdate: all });
  assert.deepEqual(codes(result), ['replacement:cloudflare_zero_trust_tunnel_cloudflared.codexia', 'deletion:cloudflare_worker.frontend']);
  assert.equal(result.verdict, 'STOP');
});

test('a lost State plans every resource as a create and is refused until absence is attested per address', () => {
  const creates = Object.keys(contract.resources).map((address) => [address, ['create']]);
  const refused = run(plan(...creates));
  assert.equal(refused.verdict, 'STOP');
  assert.ok(refused.violations.every((v) => v.code === 'unattested-create'));
  const attested = run(plan(...creates), { allowCreate: new Set(Object.keys(contract.resources)) });
  assert.equal(attested.verdict, 'PASS');
  const partial = run(plan(['cloudflare_dns_record.product', ['create']], ['cloudflare_dns_record.management', ['create']]), { allowCreate: new Set(['cloudflare_dns_record.product']) });
  assert.deepEqual(codes(partial), ['unattested-create:cloudflare_dns_record.management']);
});

test('instances of a declared for_each resource inherit the contract of their base address', () => {
  const result = run(plan(['cloudflare_zero_trust_access_application.probe["backend"]', ['no-op']], ['cloudflare_workers_route.codexia["h.example/*"]', ['no-op']]));
  assert.equal(result.verdict, 'PASS');
});

test('a resource outside the contract, such as a shared policy body, is always refused', () => {
  const result = run(plan(['cloudflare_zero_trust_access_policy.shared_author', ['update']], ['cloudflare_zone_setting.waf', ['create']]), { allowCreate: new Set(['cloudflare_zone_setting.waf']), allowUpdate: new Set(['cloudflare_zero_trust_access_policy.shared_author']) });
  assert.deepEqual(codes(result), ['unmanaged-resource:cloudflare_zero_trust_access_policy.shared_author', 'unmanaged-resource:cloudflare_zone_setting.waf']);
});

test('import residue and Service Token rotation need explicit approval', () => {
  const app = 'cloudflare_zero_trust_access_application.product';
  const token = 'cloudflare_zero_trust_access_service_token.purpose["probe"]';
  const residue = plan([app, ['update'], { auto_redirect_to_identity: false }, { auto_redirect_to_identity: null }], [token, ['update'], { client_secret_version: 1 }, { client_secret_version: 2 }]);
  assert.deepEqual(codes(run(residue)), [`unapproved-update:${app}`, `secret-rotation:${token}`]);
  assert.equal(run(residue, { allowUpdate: new Set([app, token]) }).verdict, 'PASS');
});

test('malformed input is refused rather than treated as an empty plan', () => {
  assert.equal(run({}).verdict, 'STOP');
});
