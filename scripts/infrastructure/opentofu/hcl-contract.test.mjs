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
const contract = JSON.parse(readFileSync(path.join(directory, 'import-contract.json'), 'utf8'));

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

test('every declared resource has an import contract entry and nothing else is managed', () => {
  const declared = [...all.matchAll(/^resource "([a-z_]+)" "([a-z_]+)"/gm)].map(m => `${m[1]}.${m[2]}`).sort();
  assert.deepEqual(declared, Object.keys(contract.resources).sort());
  for (const entry of Object.values(contract.resources)) assert.match(entry.importId, /^(accounts\/)?<(account_id|zone_id)>\/<[a-z_]+>$/);
  assert.ok(contract.resources['cloudflare_zero_trust_access_service_token.purpose'].secretNotRestored.includes('client_secret'));
  assert.deepEqual(
    [...all.matchAll(/^data "([a-z_]+)"/gm)].map(m => m[1]),
    ['cloudflare_zero_trust_tunnel_cloudflared_token'],
  );
});

test('identity-bearing resources cannot be destroyed or replaced silently', () => {
  for (const block of ['resource "cloudflare_zero_trust_tunnel_cloudflared" "codexia"', 'resource "cloudflare_worker" "frontend"']) {
    const body = all.slice(all.indexOf(block));
    assert.match(body.slice(0, body.indexOf('\n}\n') + 3), /prevent_destroy\s*=\s*true/, block);
  }
  assert.doesNotMatch(all, /ignore_changes/);
});

test('the Worker is empty and shared policy bodies are never declared', () => {
  const worker = /resource "cloudflare_worker" "frontend" \{[\s\S]*?\n\}/.exec(all)[0];
  assert.doesNotMatch(worker, /content|assets|bindings|script_name/);
  assert.doesNotMatch(
    all,
    /cloudflare_workers_script|cloudflare_worker_version|cloudflare_workers_deployment|cloudflare_ruleset|cloudflare_zone_setting|cloudflare_zero_trust_access_identity_provider/,
  );
  // The shared author policy is referenced only by id inside application policy links.
  const refs = [...all.matchAll(/var\.author_policy_id/g)].length;
  const links = [...all.matchAll(/\{ id = var\.author_policy_id, precedence = \d \}/g)].length;
  assert.equal(refs, links + 1 /* the variable validation */);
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
