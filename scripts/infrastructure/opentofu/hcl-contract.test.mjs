import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const directory = 'deploy/opentofu/cloudflare';
const sources = Object.fromEntries(
  readdirSync(directory)
    .filter(n => n.endsWith('.tf'))
    .map(n => [n, readFileSync(path.join(directory, n), 'utf8')]),
);
const code = text =>
  text
    .split('\n')
    .map(l => l.replace(/#.*$/, '').replace(/\/\/.*$/, ''))
    .join('\n');
const all = code(Object.values(sources).join('\n'));

test('no Cloudflare identifier, hostname or credential is hard-coded in the HCL', () => {
  assert.doesNotMatch(all, /\b[0-9a-f]{32}\b/);
  assert.doesNotMatch(all, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/);
  assert.doesNotMatch(all, /"[a-z0-9-]+(\.[a-z0-9-]+)+\.(com|net|org|io|dev|test|example)"/);
  assert.doesNotMatch(all, /api_token|api_key|api_user_service_key|password/i);
  const provider = /provider "cloudflare" \{([\s\S]*?)\n\}/.exec(all)?.[1] ?? '';
  assert.equal(
    provider.replace(/\s+/g, ''),
    '',
    'the provider block must not carry credentials; CLOUDFLARE_API_TOKEN comes from the child process environment',
  );
});

test('identity-bearing resources cannot be destroyed or replaced silently', () => {
  for (const block of ['resource "cloudflare_zero_trust_tunnel_cloudflared" "codexia"', 'resource "cloudflare_worker" "frontend"']) {
    const body = all.slice(all.indexOf(block));
    assert.match(body.slice(0, body.indexOf('\n}\n') + 3), /prevent_destroy\s*=\s*true/, block);
  }
  assert.doesNotMatch(all, /ignore_changes/);
});

test('State and Plan are encrypted with the standard PBKDF2/AES-GCM from the first write, with no custom key provider', () => {
  const text = code(sources['versions.tf']);
  assert.match(text, /key_provider "pbkdf2" "state"/);
  assert.match(text, /method "aes_gcm" "state"/);
  assert.match(text, /passphrase = trimspace\(file\(var\.state_passphrase_file\)\)/);
  assert.match(text, /state \{\s*method = method\.aes_gcm\.state\s*\}/);
  assert.match(text, /plan \{\s*method = method\.aes_gcm\.state\s*\}/);
  assert.doesNotMatch(text, /key_provider "external"|enforced\s*=\s*false|fallback/);
  assert.doesNotMatch(text, /conn_str|password|PGPASS/);
  assert.match(text, /backend "pg" \{\s*schema_name = "tofu"\s*\}/);
});

test('the Ansible State backend never places a secret in argv, a fact or a log', () => {
  const tasks = readFileSync('deploy/ansible/state-backend.yml', 'utf8');
  const sql = readFileSync('deploy/ansible/provision-state-database.sql', 'utf8');
  assert.match(sql, /\\getenv state_password PG_STATE_PASSWORD/);
  assert.doesNotMatch(sql, /PASSWORD\s+'[^']/);
  for (const needle of ['Read the State role password', 'Converge the State database', 'Verify the application role cannot reach']) {
    const at = tasks.indexOf(needle);
    assert.ok(at >= 0, needle);
    assert.match(
      tasks.slice(at, tasks.indexOf('\n- name:', at + 1) === -1 ? undefined : tasks.indexOf('\n- name:', at + 1)),
      /no_log: true/,
      needle,
    );
  }
  assert.doesNotMatch(tasks, /PGPASSWORD:\s*"\{\{\s*state_backend/);
  assert.match(tasks, /has_database_privilege\(current_user, 'codexia', 'CONNECT'\)/u);
  assert.match(tasks, /state_backend_login\.stdout != 'codexia_state:false'/u);
  assert.match(tasks, /'permission denied for database' not in state_backend_application_denial\.stderr/u);
  assert.match(readFileSync('deploy/ansible/base-runtime.yml', 'utf8'), /include_tasks: state-backend\.yml/);
});

test('the Tunnel ingress is built from the real probe instances and never tolerates a missing probe or a null AUD', () => {
  const tunnel = code(sources['tunnel.tf']);
  // A single import only knows its own instance: the loop must not index probe keys the State does not hold yet.
  assert.match(tunnel, /for key in sort\(keys\(cloudflare_zero_trust_access_application\.probe\)\)/);
  assert.doesNotMatch(tunnel, /for key in sort\(keys\(local\.identity_probes\)\)/);
  assert.doesNotMatch(all, /\btry\s*\(|\bcan\s*\(\s*cloudflare_zero_trust_access_application/);
  assert.match(
    tunnel,
    /cloudflare_zero_trust_access_application\.probe\[key\]\.aud,\s*\n\s*cloudflare_zero_trust_access_application\.product\.aud/,
  );
  assert.match(tunnel, /required\s*=\s*true/);
  assert.match(tunnel, /ingress_public_rules\s*=[\s\S]*?if local\.protocol_paths\[key\]\.tunnelPath != null\]/u);
  // A normal plan still needs every identity probe: the config resource refuses a subset.
  const config = tunnel.slice(tunnel.indexOf('resource "cloudflare_zero_trust_tunnel_cloudflared_config" "codexia"'));
  assert.match(config, /precondition\s*\{[\s\S]*local\.ingress_probe_rules[\s\S]*local\.identity_probes[\s\S]*\}/);
});

test('a policy attached to an Access application has one service_token_tag include (Provider 5.29.0 crashes reading more)', () => {
  const ssh = /resource "cloudflare_zero_trust_access_policy" "ssh" \{([\s\S]*?)\n\}\n/.exec(sources['access.tf'])?.[1] ?? '';
  assert.equal((code(ssh).match(/service_token_tag\s*=/g) ?? []).length, 1);
  assert.doesNotMatch(code(ssh), /include\s*=\s*\[\s*for\b/);
  const locals = code(sources['locals.tf']);
  assert.equal(
    /ssh_bootstrap\s*=\s*(.+)/.exec(locals)?.[1],
    /ssh_production\s*=\s*(.+)/.exec(locals)?.[1],
    'both SSH purposes share the one tag',
  );
});

test('Worker routes are declared only while worker_routes_enabled (Cloudflare refuses a route to a Worker with no version)', () => {
  assert.match(code(sources['variables.tf']), /variable "worker_routes_enabled" \{[^}]*type\s*=\s*bool[^}]*default\s*=\s*true/su);
  const routes = /worker_route_scripts\s*=\s*merge\(([\s\S]*?)\n {2}\)/u.exec(code(sources['locals.tf']))?.[1] ?? '';
  assert.match(
    routes,
    /var\.worker_routes_enabled\s*\?\s*\{\s*for path in local\.ui_routes\.routes[^\n]*=>\s*var\.worker_name\s*\}\s*:\s*\{\}/u,
  );
  assert.match(routes, /originRoutes[^\n]*=>\s*null/u, 'the origin routes are always declared');
});
