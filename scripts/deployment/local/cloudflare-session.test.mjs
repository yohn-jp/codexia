// @ts-check
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalogWithDecoys, measuredCatalog } from './cf-catalog.fixture.mjs';
import { CF_PINNED_VERSION, prepareCfRuntime } from './cf-runtime.mjs';
import {
  CF_READ_SCOPES,
  createCloudflareSession,
  describeAccessPolicyConditions,
  describeOAuthScopes,
  ROLE_PLANS,
} from './cloudflare-session.mjs';
import { scriptedHost } from './credential-store.fixture.mjs';
import { createCredentialStore } from './credential-store.mjs';

const defaultCatalog = catalogWithDecoys;

const SUPPLY = fileURLToPath(new URL('../../../deploy/opentofu/supply', import.meta.url));
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ZONE = '89abcdef0123456789abcdef01234567';
const OTHER_ZONE = 'fedcba9876543210fedcba9876543210';
const REPO_ID = 42;
const NOW = new Date('2026-12-02T00:00:00.000Z');
const TTL = 3600_000;
const PROD_HOST = 'codexia.example.test';

/** @param {number} i */
// The fake cf's create output. Error codes are delimited: a random token id may contain the same digits.
const CREATE_OUTPUT_LEAK = /PRIVATE_FIXTURE_MARKER|OUTSIDE_MARKER|\b9998\b|\b123456789\b|\/accounts\/fixture/;
const hex32 = i => i.toString(16).padStart(32, '0');

/**
 * Fake official cf. State lives in a JSON file so tests can observe every call.
 * Its behavior is controlled by `scenario` embedded in the script.
 * @param {{ statePath: string, catalog: unknown[], scenario?: Record<string, boolean> }} cfg
 */
function fakeCfSource(cfg) {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const CFG = ${JSON.stringify({
    accountId: ACCOUNT,
    zones: [
      { id: ZONE, name: PROD_HOST.split('.').slice(1).join('.'), account: { id: ACCOUNT } },
      { id: OTHER_ZONE, name: 'other.example.net', account: { id: '11111111111111111111111111111111' } },
    ],
    accounts: [{ id: ACCOUNT, name: 'test' }],
    ...cfg,
  })};
const args = process.argv.slice(2);
const has = (...p) => p.every((v, i) => args[i] === v);
let state;
try { state = JSON.parse(fs.readFileSync(CFG.statePath, 'utf8')); }
catch { state = { loggedIn: false, scopes: [], tokens: [], calls: [] }; }
state.calls.push({ args: args.join(' '), token: process.env.CLOUDFLARE_API_TOKEN !== undefined, account: process.env.CLOUDFLARE_ACCOUNT_ID ?? null });
const done = (code, text, err) => {
  fs.writeFileSync(CFG.statePath, JSON.stringify(state));
  if (text) process.stdout.write(text);
  if (err) process.stderr.write(err);
  process.exitCode = code;
};
const S = CFG.scenario || {};
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const find = (id) => state.tokens.find((t) => t.id === id);
const plain = (t) => ({ id: t.id, name: t.name, status: t.status, expires_on: t.expires_on, not_before: t.not_before, policies: t.policies });
if (has('--version')) done(0, '${CF_PINNED_VERSION}');
else if (has('auth', 'whoami')) {
  const profile = { name: 'default', source: 'default', overridden: false };
  if (!state.loggedIn) done(0, JSON.stringify({ authenticated: false, error: 'Not logged in', profile }));
  else done(0, JSON.stringify({ authenticated: true, authSource: 'OAuth token from default', tokenValid: !state.oauthExpired,
    scopes: [...state.scopes, 'openid', 'offline_access'], accounts: CFG.accounts.map((a) => ({ id: a.id })), profile }));
}
else if (has('auth', 'login')) {
  if (S.loginFails) done(1, '', 'code expired');
  else { state.loggedIn = true; state.oauthExpired = false; state.scopes = args.slice(args.indexOf('--scopes') + 1); done(0, ''); }
}
else if (has('auth', 'logout')) { state.loggedIn = false; done(0, ''); }
else if (!state.loggedIn) done(1, '', 'HTTP 401 unauthorized');
else if (has('accounts', 'list')) done(0, JSON.stringify(CFG.accounts));
else if (has('zones', 'list')) done(0, JSON.stringify(CFG.zones.filter((z) => z.account.id === flag('--account-id'))));
else if (has('zero-trust', 'organization', 'get')) done(0, JSON.stringify({ auth_domain: 'team.cloudflareaccess.com' }));
else if (has('zero-trust', 'access', 'policies', 'list')) done(0, JSON.stringify([
  { id: '11111111-1111-4111-8111-111111111111', name: 'Shared author policy', decision: 'allow', app_count: 2,
    include: [{ email_domain: { domain: 'yohn.jp' } }], require: [{ login_method: { id: 'idp-1' } }], exclude: [{ email: { email: 'blocked@yohn.jp' } }] },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Service policy', decision: 'deny', app_count: 0 },
]));
else if (has('zero-trust', 'access', 'policies', 'get')) done(0, JSON.stringify(
  { id: args[4], name: 'Shared author policy', decision: 'allow', app_count: 2,
    include: [{ email_domain: { domain: 'yohn.jp' } }], require: [{ login_method: { id: 'idp-1' } }], exclude: [{ email: { email: 'blocked@yohn.jp' } }] }));
else if (has('accounts', 'tokens', 'permission-groups', 'list')) done(0, JSON.stringify(CFG.catalog));
else if (has('accounts', 'tokens', 'list')) done(0, S.listMalformed ? JSON.stringify([{ foo: 1 }]) : JSON.stringify(state.tokens.filter((t) => t.status !== 'deleted').map(plain)));
else if (has('accounts', 'tokens', 'create')) {
  if (S.createRejected) { done(1, '', '│ [9998] OUTSIDE_MARKER\\n┌ APIError\\n│ [9701] PRIVATE_FIXTURE_MARKER\\n│ 403 Forbidden · HTTP /accounts/fixture/tokens\\n└'); return; }
  const id = crypto.randomBytes(16).toString('hex');
  const value = 'cfut_' + crypto.randomBytes(16).toString('hex');
  const policies = JSON.parse(flag('--policies'));
  const notBefore = new Date().toISOString();
  state.tokens.push({ id, name: flag('--name'), value, status: 'active', expires_on: flag('--expires-on'), not_before: notBefore, policies });
  const returned = S.tamperCreate ? [{ effect: 'allow', permission_groups: [{ id: CFG.catalog[0].id }], resources: { ['com.cloudflare.api.account.' + CFG.accountId]: '*' } }] : policies;
  if (S.createLost) { done(1, '', 'CLI failure PRIVATE_FIXTURE_MARKER'); return; }
  if (S.createApiFailed) { done(1, '', '│ [9998] OUTSIDE_MARKER\\n┌ APIError\\n│ [123456789] PRIVATE_FIXTURE_MARKER\\n│ 502 Bad Gateway\\n└'); return; }
  if (S.createNotJson) { done(0, 'PRIVATE_FIXTURE_MARKER'); return; }
  done(0, JSON.stringify({ id, value, name: S.createNameMismatch ? 'other-name' : flag('--name'), status: 'active', expires_on: flag('--expires-on'), not_before: notBefore, policies: returned }));
}
else if (has('accounts', 'tokens', 'verify')) {
  const t = state.tokens.find((x) => x.value === process.env.CLOUDFLARE_API_TOKEN && x.status === 'active');
  const gone = state.tokens.find((x) => x.value === process.env.CLOUDFLARE_API_TOKEN && x.status === 'deleted');
  if (!t && gone && S.verifyDisabled) done(0, JSON.stringify({ id: gone.id, status: 'disabled' }));
  else if (!t && gone && S.verifyEmpty) done(0, '{}');
  else if (!t && gone && S.verifyOtherActive) done(0, JSON.stringify({ id: 'f'.repeat(32), status: 'active' }));
  else if (!t) done(1, '', 'HTTP 401 unauthorized');
  else done(0, JSON.stringify({ id: t.id, status: 'active', expires_on: S.verifyExpiresTamper ? new Date(Date.parse(t.expires_on) + 60000).toISOString() : t.expires_on, not_before: t.not_before }));
}
else if (args[1] === 'tokens' && args[2] === 'get') {
  const t = find(args[3]);
  if (!t || t.status === 'deleted') done(1, '', 'HTTP 404 not found');
  else done(0, JSON.stringify(plain(t)));
}
else if (args[1] === 'tokens' && args[2] === 'delete') {
  const t = find(args[3]);
  if (S.deleteFails || !t) done(1, '', 'HTTP 500 internal');
  else { t.status = 'deleted'; done(0, ''); }
}
else done(2, '', 'unknown command');
`;
}

/** @type {string[]} */
const dirs = [];
afterEach(async () => {
  while (dirs.length) await rm(/** @type {string} */ (dirs.pop()), { recursive: true, force: true });
});

/** @param {Record<string, unknown>} [scenario] @param {{ catalog?: unknown[] }} [extra] */
async function harness(scenario = {}, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cfsess-'));
  dirs.push(dir);
  const statePath = join(dir, 'state.json');
  const catalog = extra.catalog ?? defaultCatalog();
  const npmPath = join(dir, 'fake-npm.mjs');
  const cfSource = fakeCfSource({ statePath, catalog, scenario });
  await writeFile(
    npmPath,
    `import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv[2] === 'ci') {
  const d = join(process.cwd(), 'node_modules', 'cf');
  mkdirSync(join(d, 'bin'), { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'cf', version: ${JSON.stringify(CF_PINNED_VERSION)} }));
  writeFileSync(join(d, 'bin', 'cf'), ${JSON.stringify(cfSource)});
  chmodSync(join(d, 'bin', 'cf'), 0o755);
  process.exit(0);
}
process.exit(0);
`,
  );
  /** @type {Array<{ args: string[], stdout: string, stderr: string }>} */
  const children = [];
  const spawn = (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ options) => {
    const child = nodeSpawn(command, args, options);
    const record = { args: [...args], stdout: '', stderr: '' };
    children.push(record);
    child.stdout?.on('data', (/** @type {Buffer} */ c) => {
      record.stdout += c.toString('utf8');
    });
    child.stderr?.on('data', (/** @type {Buffer} */ c) => {
      record.stderr += c.toString('utf8');
    });
    return child;
  };
  const approval = {
    format: 'codexia-cf-approval/v2',
    releaseCandidate: { approved: true, version: CF_PINNED_VERSION, approvedBy: 'test-operator', reference: 'TEST-RC' },
    oauthPlaintextStorage: { approved: true, scope: 'tmpfs-only', approvedBy: 'test-operator', reference: 'TEST-OAUTH' },
  };
  const xdg = join(dir, 'xdg-runtime');
  await mkdir(xdg, { mode: 0o700 });
  const credentialStore = createCredentialStore({ env: { XDG_RUNTIME_DIR: xdg }, fs: scriptedHost(xdg) });
  const runtime = await prepareCfRuntime({ approval, credentialStore, directory: dir, supplyDirectory: SUPPLY, npmCli: npmPath, spawn });
  /** @type {any[]} */
  const approvals = [];
  /** @type {string[]} */
  const notices = [];
  /** @type {{ allow: boolean }} */
  const policy = { allow: true };
  const approve = async (/** @type {any} */ request) => {
    approvals.push(request);
    return policy.allow;
  };
  let now = NOW;
  const session = createCloudflareSession({
    runtime,
    repositoryId: REPO_ID,
    approve,
    notice: line => notices.push(line),
    clock: () => new Date(now.getTime()),
    ttlMs: TTL,
  });
  const state = async () =>
    JSON.parse(await readFile(statePath, 'utf8').catch(() => '{"loggedIn":false,"scopes":[],"tokens":[],"calls":[]}'));
  return {
    dir,
    runtime,
    session,
    approvals,
    notices,
    children,
    policy,
    state,
    setNow: (/** @type {Date} */ d) => {
      now = d;
    },
    /** @param {string} prefix */
    calls: async prefix => (await state()).calls.filter(c => c.args.startsWith(prefix)),
    session2: () =>
      createCloudflareSession({
        runtime,
        repositoryId: REPO_ID,
        approve,
        notice: line => notices.push(line),
        clock: () => new Date(now.getTime()),
        ttlMs: TTL,
      }),
  };
}

const LOGIN_SCOPES = [...CF_READ_SCOPES, 'argotunnel.write', 'dns.write'];

/** @param {any} h */
async function loggedIn(h) {
  h.policy.allow = true;
  await h.session.login({ scopes: LOGIN_SCOPES });
}

/** @param {any} h */
async function targeted(h) {
  await loggedIn(h);
  await h.session.verifyTarget({ accountId: ACCOUNT, zoneId: ZONE, hostnames: [PROD_HOST] });
}

describe('login', () => {
  it('rejects scopes outside the allowlist before any child starts', async () => {
    const h = await harness();
    const before = h.children.length;
    await assert.rejects(
      h.session.login({ scopes: ['account_api_tokens:create', 'user:delete'] }),
      (/** @type {any} */ e) => e.code === 'SCOPE_NOT_ALLOWED',
    );
    await assert.rejects(h.session.login({ scopes: ['dns.read', 'dns.read'] }), (/** @type {any} */ e) => e.code === 'SCOPE_NOT_ALLOWED');
    assert.equal(h.children.length, before);
    assert.equal(h.approvals.length, 0);
  });

  it('starts the official flow without asking for a bootstrap approval', async () => {
    const h = await harness();
    h.policy.allow = false;
    await h.session.login({ scopes: CF_READ_SCOPES });
    assert.equal((await h.calls('auth login')).length, 1);
    assert.deepEqual(h.approvals, []);
  });

  it('logs in with the official device flow flags and verifies the granted identity', async () => {
    const h = await harness();
    const result = await h.session.login({ scopes: CF_READ_SCOPES });
    assert.equal(result.status, 'LOGGED_IN');
    const login = (await h.calls('auth login'))[0];
    assert.ok(login.args.includes('--device') && login.args.includes('--no-use-keyring') && login.args.includes('--no-browser'));
    assert.equal(login.token, false, 'login must not inherit any token');
  });

  it('does not log in again when the isolated profile is already authenticated', async () => {
    const h = await harness();
    await loggedIn(h);
    const again = await h.session.login({ scopes: LOGIN_SCOPES });
    assert.equal(again.status, 'ALREADY_AUTHENTICATED');
    assert.equal((await h.calls('auth login')).length, 1);
  });

  it('authenticates again if the isolated profile exists but its OAuth token expired', async () => {
    const h = await harness();
    await loggedIn(h);
    const state = await h.state();
    state.oauthExpired = true;
    await writeFile(join(h.dir, 'state.json'), JSON.stringify(state));
    assert.equal(await h.session.isAuthenticated(), false);
    assert.equal((await h.session.login({ scopes: LOGIN_SCOPES })).status, 'LOGGED_IN');
    assert.equal((await h.calls('auth login')).length, 2);
  });

  it('keeps the ambient CLOUDFLARE_API_TOKEN out of every child', async () => {
    const h = await harness();
    const previous = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = 'ambient-must-not-be-used';
    try {
      await loggedIn(h);
      const calls = (await h.state()).calls;
      assert.ok(calls.length > 0);
      assert.ok(calls.every(c => c.token === false));
    } finally {
      if (previous === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = previous;
    }
  });

  it('reports a failed login with a code and no raw CLI output', async () => {
    const h = await harness({ loginFails: true });
    await assert.rejects(h.session.login({ scopes: CF_READ_SCOPES }), (/** @type {any} */ e) => {
      assert.equal(e.code, 'LOGIN_FAILED');
      assert.ok(!String(e.message).includes('code expired'));
      return true;
    });
  });
});

describe('target verification', () => {
  it('rejects a zone that does not belong to the account and a hostname outside the zone', async () => {
    const h = await harness();
    await loggedIn(h);
    await assert.rejects(
      h.session.verifyTarget({ accountId: ACCOUNT, zoneId: OTHER_ZONE, hostnames: [PROD_HOST] }),
      (/** @type {any} */ e) => e.code === 'TARGET_MISMATCH',
    );
    await assert.rejects(
      h.session.verifyTarget({ accountId: ACCOUNT, zoneId: ZONE, hostnames: ['evil.test'] }),
      (/** @type {any} */ e) => e.code === 'TARGET_MISMATCH',
    );
    await assert.rejects(
      h.session.verifyTarget({ accountId: ACCOUNT, zoneId: ZONE, hostnames: ['fooexample.test'] }),
      (/** @type {any} */ e) => e.code === 'TARGET_MISMATCH',
    );
  });

  it('accepts hostnames that are the zone or a subdomain of it', async () => {
    const h = await harness();
    await loggedIn(h);
    const verified = await h.session.verifyTarget({ accountId: ACCOUNT, zoneId: ZONE, hostnames: [PROD_HOST, `api.${PROD_HOST}`] });
    assert.equal(verified.zoneId, ZONE);
  });

  it('refuses to issue tokens before the target is verified', async () => {
    const h = await harness();
    await loggedIn(h);
    await assert.rejects(
      h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'TARGET_MISMATCH',
    );
    assert.equal((await h.calls('accounts tokens create')).length, 0);
  });
});

describe('read-only identity discovery through the official cf OAuth session', () => {
  it('renders include/require/exclude rules with their logic and escapes terminal formatting characters', () => {
    const lines = describeAccessPolicyConditions({
      include: [{ email: { email: `author${String.fromCharCode(0x202e)}@example.test` } }],
      require: [{ login_method: { id: 'idp-1' } }],
      exclude: [],
    });
    assert.equal(lines.length, 3);
    assert.match(lines[0], /include \(OR\):/u);
    assert.match(lines[1], /require \(AND\):/u);
    assert.match(lines[2], /exclude \(NOT\):/u);
    assert.ok(lines[0].includes('\\u202e'));
    assert.equal(lines[0].includes(String.fromCharCode(0x202e)), false);
  });

  it('describes known, empty and unknown conditions without dropping any and keeps one line per section', () => {
    const lines = describeAccessPolicyConditions({
      include: [
        { email_domain: { domain: 'yohn.jp' } },
        { github_organization: { name: 'org', team: 't', identity_provider_id: 'i1' } },
        { any_valid_service_token: {} },
        { everyone: {} },
        { mystery: { v: 'x\nlong'.repeat(30) } },
      ],
      require: [],
      exclude: [{ ip: { ip: '10.0.0.0/8' } }, { certificate: {} }],
    });
    assert.equal(lines.length, 3);
    assert.ok(lines.every(line => !line.includes('\n')));
    assert.match(lines[0], /メールドメイン 「yohn\.jp」/u);
    assert.match(lines[0], /GitHub organization 「org」 「team t」 「IdP i1」/u);
    assert.match(lines[0], /有効なサービストークンすべて/u);
    assert.match(lines[0], /全員/u);
    assert.match(lines[0], /未知の条件種別 mystery/u);
    assert.ok(lines[0].includes('x\\nlong'.repeat(30)));
    assert.match(lines[1], /^require \(AND\): なし/u);
    assert.match(lines[2], /IP範囲 「10\.0\.0\.0\/8」 ／ クライアント証明書/u);
  });

  it('explains each OAuth scope and marks unknown ones instead of omitting them', () => {
    for (const scope of ['access.read', 'access-tag.read', 'teams-connector-cloudflared.read']) {
      assert.ok(CF_READ_SCOPES.includes(scope), scope);
      assert.match(describeOAuthScopes([scope])[0], /読み取りのみ/u);
    }
    const lines = describeOAuthScopes(['account:read', 'account_api_tokens:create', 'unknown.scope\u001b[2J']);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^account:read: .*観測/u);
    assert.match(lines[1], /短寿命 Account API Token/u);
    assert.match(lines[2], /用途不明/u);
    assert.ok(!lines[2].includes('\u001b'));
  });

  it('derives team name and returns observed conditions for Allow policies through OAuth', async () => {
    const h = await harness();
    await loggedIn(h);
    assert.deepEqual(await h.session.getZeroTrustOrganization(ACCOUNT), { authDomain: 'team.cloudflareaccess.com', teamName: 'team' });
    const policies = await h.session.listAccessPolicies(ACCOUNT);
    const { conditionsSha256, ...policy } = policies[0];
    assert.deepEqual(policy, {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Shared author policy',
      decision: 'allow',
      appCount: 2,
      include: [{ email_domain: { domain: 'yohn.jp' } }],
      require: [{ login_method: { id: 'idp-1' } }],
      exclude: [{ email: { email: 'blocked@yohn.jp' } }],
    });
    assert.deepEqual(policies[1], { id: '22222222-2222-4222-8222-222222222222', name: 'Service policy', decision: 'deny', appCount: 0 });
    assert.match(conditionsSha256, /^[a-f0-9]{64}$/u);
    const refreshed = await h.session.getAccessPolicy(ACCOUNT, policies[0].id);
    assert.equal(refreshed.conditionsSha256, conditionsSha256);
    const calls = await h.calls('zero-trust');
    assert.ok(calls.some(call => call.args.startsWith('zero-trust organization get') && call.account === ACCOUNT));
    assert.ok(calls.some(call => call.args.startsWith('zero-trust access policies list') && call.account === ACCOUNT));
    assert.ok(calls.some(call => call.args.startsWith('zero-trust access policies get') && call.account === ACCOUNT));
    assert.ok(
      calls.every(call => call.token === false),
      'identity discovery uses cf OAuth and never exports its token',
    );
  });

  it('rejects malformed organization and policy identities instead of guessing', async () => {
    const h = await harness();
    await loggedIn(h);
    h.runtime.run = async args => ({
      stdout: JSON.stringify(
        args.includes('organization')
          ? { auth_domain: 'external.example.test' }
          : args.includes('list')
            ? [{ id: 'bad', name: 'Shared', decision: 'allow' }]
            : { id: args[4], name: 'Shared', decision: 'allow', include: [], require: [], exclude: [] },
      ),
    });
    await assert.rejects(h.session.getZeroTrustOrganization(ACCOUNT), (/** @type {any} */ error) => error.code === 'CF_RESULT_INVALID');
    await assert.rejects(h.session.listAccessPolicies(ACCOUNT), (/** @type {any} */ error) => error.code === 'CF_RESULT_INVALID');
  });

  it('refuses to summarize an Allow policy when any rule section is not observed', async () => {
    const h = await harness();
    await loggedIn(h);
    h.runtime.run = async () => ({
      stdout: JSON.stringify([
        { id: '11111111-1111-4111-8111-111111111111', name: 'Shared', decision: 'allow', include: [{ everyone: {} }], require: [] },
      ]),
    });
    await assert.rejects(h.session.listAccessPolicies(ACCOUNT), (/** @type {any} */ error) => error.code === 'CF_RESULT_INVALID');
  });
});

describe('issue, verify and revoke', () => {
  it('rejects unknown roles', async () => {
    const h = await harness();
    await targeted(h);
    await assert.rejects(
      h.session.issue({ role: 'admin', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'ROLE_UNKNOWN',
    );
  });

  it('does not create a token when the operator declines, and binds approval without time values', async () => {
    const h = await harness();
    await targeted(h);
    h.policy.allow = false;
    await assert.rejects(
      h.session.issue({ role: 'infrastructure', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'NOT_APPROVED',
    );
    assert.equal((await h.calls('accounts tokens create')).length, 0);
    const request = h.approvals.at(-1);
    assert.equal(request.id, 'cf-token:infrastructure');
    assert.ok(!JSON.stringify(request.binding).includes(NOW.toISOString().slice(0, 10)), 'binding must not contain time values');
    assert.ok(
      request.details.some((/** @type {string} */ line) => line.includes('期限')),
      'expiry is displayed in details',
    );
  });

  it('issues, verifies and returns a handle whose secret is non-enumerable', async () => {
    const h = await harness();
    await targeted(h);
    const handle = await h.session.issue({ role: 'infrastructure', accountId: ACCOUNT, zoneId: ZONE });
    const name = `codexia-${REPO_ID}-${ZONE.slice(0, 8)}-infrastructure`;
    assert.equal(handle.name, name);
    assert.equal(handle.expiresOn.toISOString(), new Date(NOW.getTime() + TTL).toISOString());
    assert.match(handle.token, /^cfut_/);
    assert.ok(!Object.keys(handle).includes('token'));
    assert.ok(!JSON.stringify(handle).includes(handle.token));
    assert.ok(!String(handle).includes(handle.token));
    assert.ok(!require_inspect(handle).includes(handle.token));

    const create = (await h.calls('accounts tokens create'))[0];
    assert.ok(create.args.includes(name));
    const wireExpiry = (await h.state()).tokens[0].expires_on;
    assert.match(wireExpiry, /T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(Date.parse(wireExpiry), handle.expiresOn.getTime());
    assert.ok(!create.args.includes(handle.token), 'token must not appear in argv');
    assert.ok((await h.calls('accounts tokens verify')).length >= 1);
    assert.ok((await h.calls('accounts tokens get')).length >= 1);
    assert.equal(create.account, ACCOUNT);
    assert.equal(create.token, false, 'issuance must not inherit an ambient token');
  });

  it('[TEST-OPS-001-002] keeps the secret out of argv, stderr, notices and approval payloads', async () => {
    const h = await harness();
    await targeted(h);
    const handle = await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    const secret = handle.token;
    for (const child of h.children) {
      assert.ok(!child.args.join(' ').includes(secret));
      assert.ok(!child.stderr.includes(secret));
    }
    const createChild = h.children.find(c => c.args.includes('create'));
    assert.ok(createChild?.stdout.includes(secret), 'secret is only in the create response that the session consumes');
    for (const child of h.children.filter(c => c !== createChild)) assert.ok(!child.stdout.includes(secret));
    assert.ok(h.notices.every(line => !line.includes(secret)));
    assert.ok(h.approvals.every(request => !JSON.stringify(request).includes(secret)));
  });

  it('gives the approval a binding that is identical across repeated requests', async () => {
    const h = await harness();
    await targeted(h);
    const first = await h.session.issue({ role: 'publication', accountId: ACCOUNT, zoneId: ZONE });
    assert.equal(await h.session.revoke(first), 'REVOKED');
    h.setNow(new Date(NOW.getTime() + 5 * 60_000));
    await h.session.issue({ role: 'publication', accountId: ACCOUNT, zoneId: ZONE });
    const binding = h.approvals.filter(r => r.id === 'cf-token:publication').map(r => JSON.stringify(r.binding));
    assert.equal(binding.length, 2);
    assert.equal(binding[0], binding[1], 'binding must be deterministic across time');
  });

  it('stops when a permission group name is ambiguous', async () => {
    for (const id of [hex32(99), 'not-a-hex-id']) {
      const catalog = [
        ...defaultCatalog(),
        { id, name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account'], is_selectable: true },
      ];
      const h = await harness({}, { catalog });
      await targeted(h);
      await assert.rejects(
        h.session.issue({ role: 'publication', accountId: ACCOUNT, zoneId: ZONE }),
        (/** @type {any} */ e) => e.code === 'PERMISSION_UNRESOLVED',
      );
    }
  });

  it('resolves a group whose is_selectable is false and stops when its ID is not canonical', async () => {
    const mark = (/** @type {any} */ patch) => defaultCatalog().map(g => (g.name === 'Workers Scripts Write' ? { ...g, ...patch } : g));
    const ok = await harness({}, { catalog: mark({ is_selectable: false }) });
    await targeted(ok);
    await ok.session.issue({ role: 'publication', accountId: ACCOUNT, zoneId: ZONE });
    const bad = await harness({}, { catalog: mark({ id: 'not-a-hex-id' }) });
    await targeted(bad);
    await assert.rejects(
      bad.session.issue({ role: 'publication', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'PERMISSION_UNRESOLVED',
    );
  });

  it('does not issue a duplicate while a same-name token is live, and does not revoke it', async () => {
    const h = await harness();
    await targeted(h);
    await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    const second = h.session2();
    await second.verifyTarget({ accountId: ACCOUNT, zoneId: ZONE, hostnames: [PROD_HOST] });
    await assert.rejects(
      second.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'TOKEN_EXISTS',
    );
    assert.equal((await h.calls('accounts tokens create')).length, 1);
    assert.equal((await h.calls('accounts tokens delete')).length, 0);
  });

  it('revokes a token whose returned policy does not match and fails closed', async () => {
    const h = await harness({ tamperCreate: true });
    await targeted(h);
    await assert.rejects(
      h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'TOKEN_UNVERIFIED',
    );
    const state = await h.state();
    assert.ok(state.tokens.length === 1 && state.tokens[0].status === 'deleted', 'mismatched token must be revoked');
  });

  it('revokes a token whose verified expiry differs from the approved expiry', async () => {
    const h = await harness({ verifyExpiresTamper: true });
    await targeted(h);
    await assert.rejects(
      h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'TOKEN_UNVERIFIED',
    );
    assert.equal((await h.state()).tokens[0].status, 'deleted');
  });
});

describe('status, usability, revoke, residual and close', () => {
  it('reports active, expired by clock, and revoked states', async () => {
    const h = await harness();
    await targeted(h);
    const handle = await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    assert.equal(await h.session.status(handle), 'active');
    await h.session.assertUsable(handle);

    h.setNow(new Date(NOW.getTime() + TTL + 1000));
    assert.equal(await h.session.status(handle), 'expired');
    await assert.rejects(h.session.assertUsable(handle), (/** @type {any} */ e) => e.code === 'EXPIRED');
    h.setNow(NOW);

    const state = await h.state();
    state.tokens[0].status = 'deleted';
    await writeFile(join(h.dir, 'state.json'), JSON.stringify(state));
    // A 401/403 rejection of the token is stderr classification, not proof that this token was deleted.
    assert.equal(await h.session.status(handle), 'unknown');
    await assert.rejects(h.session.assertUsable(handle), (/** @type {any} */ e) => e.code === 'TOKEN_UNVERIFIED');
  });

  it('reports revoked only when the token itself says disabled', async () => {
    const h = await harness({ verifyDisabled: true });
    await targeted(h);
    const handle = await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    const state = await h.state();
    state.tokens[0].status = 'deleted';
    await writeFile(join(h.dir, 'state.json'), JSON.stringify(state));
    assert.equal(await h.session.status(handle), 'revoked');
    await assert.rejects(h.session.assertUsable(handle), (/** @type {any} */ e) => e.code === 'REVOKED');
  });

  it('confirms revocation by re-observation and reports UNKNOWN when the deletion is not confirmed', async () => {
    const h = await harness({ deleteFails: true });
    await targeted(h);
    const handle = await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    assert.equal(await h.session.revoke(handle), 'UNKNOWN');
  });

  it('revokes and confirms when deletion succeeds', async () => {
    const h = await harness();
    await targeted(h);
    const handle = await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    assert.equal(await h.session.revoke(handle), 'REVOKED');
    assert.equal((await h.state()).tokens[0].status, 'deleted');
  });

  it('lists residual unexpired tokens from a previous run without revoking them', async () => {
    const h = await harness();
    await targeted(h);
    await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    const fresh = h.session2();
    await fresh.verifyTarget({ accountId: ACCOUNT, zoneId: ZONE, hostnames: [PROD_HOST] });
    const residual = await fresh.residual();
    assert.equal(residual.length, 1);
    assert.equal(residual[0].name, `codexia-${REPO_ID}-${ZONE.slice(0, 8)}-observation`);
    assert.equal((await h.calls('accounts tokens delete')).length, 0);
  });

  it('[TEST-OPS-001-003] close revokes every issued token, logs out, removes the isolated profile and is idempotent', async () => {
    const h = await harness();
    await targeted(h);
    await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    await h.session.issue({ role: 'publication', accountId: ACCOUNT, zoneId: ZONE });
    const result = await h.session.close();
    assert.equal(result.revoked.length, 2);
    assert.deepEqual(result.unknown, []);
    assert.ok((await h.state()).tokens.every(t => t.status === 'deleted'));
    assert.equal((await h.calls('auth logout')).length, 1);
    assert.deepEqual(
      (await readdir(h.dir)).filter(n => n.startsWith('cf-')),
      [],
      'isolated profile must be removed',
    );
    assert.deepEqual(await h.session.close(), result, 'closing again returns the same settled result and repeats nothing');
    assert.equal((await h.calls('auth logout')).length, 1);
    await assert.rejects(h.session.listAccounts(), (/** @type {any} */ e) => e.code === 'SESSION_CLOSED');
  });

  it('reports close-time revocation failures as unknown rather than success', async () => {
    const h = await harness({ deleteFails: true });
    await targeted(h);
    await h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
    const result = await h.session.close();
    assert.deepEqual(result.revoked, []);
    assert.equal(result.unknown.length, 1);
  });
});

describe('revocation evidence and token tracking', () => {
  const issueOne = async (/** @type {any} */ h) => {
    await targeted(h);
    return h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE });
  };
  const closeResult = async (/** @type {any} */ h) => h.session.close();

  it('treats an empty or mismatched verify response as no evidence and falls back to a well-formed listing', async () => {
    for (const scenario of [{ verifyEmpty: true }, { verifyOtherActive: true }]) {
      const h = await harness(scenario);
      await issueOne(h);
      const result = await closeResult(h);
      assert.equal(result.revoked.length, 1, JSON.stringify(scenario));
      assert.ok((await h.calls('accounts tokens list')).length >= 1, 'the authenticated listing supplied the evidence');
    }
  });

  it('reports UNKNOWN when neither the token state nor a well-formed listing proves revocation', async () => {
    const h = await harness({ verifyEmpty: true, listMalformed: true });
    await issueOne(h);
    const result = await closeResult(h);
    assert.deepEqual(result.revoked, []);
    assert.equal(result.unknown.length, 1);
    assert.match(h.notices.join('\n'), /失効を確認できません/);
  });

  it('tracks a token from its receipt: a mismatched receipt with a failed delete is retried at close and never reported as revoked', async () => {
    const h = await harness({ createNameMismatch: true, deleteFails: true });
    await targeted(h);
    await assert.rejects(h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE }), (/** @type {any} */ e) => {
      assert.equal(e.code, 'TOKEN_UNVERIFIED');
      assert.match(e.message, /失効も確認できません/);
      assert.doesNotMatch(e.message, /失効させました/);
      return true;
    });
    const deletesBefore = (await h.calls('accounts tokens delete')).length;
    const result = await closeResult(h);
    assert.equal((await h.calls('accounts tokens delete')).length, deletesBefore + 1, 'close retried the revocation');
    assert.deepEqual(result.revoked, []);
    assert.equal(result.unknown.length, 1);
  });

  it('a mismatched receipt is revoked and confirmed when delete works', async () => {
    const h = await harness({ createNameMismatch: true });
    await targeted(h);
    await assert.rejects(
      h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'TOKEN_UNVERIFIED' && /失効を確認しました/.test(e.message),
    );
    assert.deepEqual((await closeResult(h)).revoked, []);
    assert.ok((await h.state()).tokens.every(t => t.status === 'deleted'));
  });

  it('disambiguates unsuccessful create output, never retries or deletes by name, and checks for residual tokens', async t => {
    const cases = [
      { scenario: { createLost: true }, code: 'ISSUE_FAILED', message: /確認できませんでした/, found: true },
      { scenario: { createRejected: true }, code: 'ISSUE_REJECTED', message: /拒否.*HTTP 403 \/ Cloudflare API code 9701/, found: false },
      { scenario: { createApiFailed: true }, code: 'ISSUE_API_FAILED', message: /サーバーエラー.*HTTP 502/, found: true },
      { scenario: { createNotJson: true }, code: 'ISSUE_RESULT_INVALID', message: /有効な JSON/, found: true },
    ];
    for (const { scenario, code, message, found } of cases) {
      await t.test(code, async () => {
        const h = await harness(scenario);
        await targeted(h);
        await assert.rejects(h.session.issue({ role: 'observation', accountId: ACCOUNT, zoneId: ZONE }), error => {
          const e = /** @type {{ code: string, message: string }} */ (error);
          assert.equal(e.code, code);
          assert.match(e.message, message);
          assert.doesNotMatch(e.message, CREATE_OUTPUT_LEAK);
          return true;
        });
        const result = await closeResult(h);
        assert.equal(result.unknown.length, 1);
        assert.match(result.unknown[0], /id不明/);
        assert.equal((await h.calls('accounts tokens create')).length, 1);
        assert.equal((await h.calls('accounts tokens delete')).length, 0, 'no token is deleted by name');
        const output = h.notices.join('\n');
        assert.doesNotMatch(output, CREATE_OUTPUT_LEAK);
        assert.match(output, found ? /残存している可能性/ : /残存は一覧で見つかりませんでした/);
      });
    }
  });
});

describe('listing', () => {
  it('lists accounts and zones with id validation', async () => {
    const h = await harness();
    await loggedIn(h);
    assert.deepEqual(await h.session.listAccounts(), [{ id: ACCOUNT, name: 'test' }]);
    const zones = await h.session.listZones(ACCOUNT);
    assert.deepEqual(
      zones.map(z => z.id),
      [ZONE],
    );
    await assert.rejects(h.session.listZones('not-an-id'), (/** @type {any} */ e) => e.code === 'CF_ARGUMENT_INVALID');
  });

  it('fails closed before login', async () => {
    const h = await harness();
    await assert.rejects(h.session.listAccounts(), (/** @type {any} */ e) => e.code === 'NOT_AUTHENTICATED');
  });
});

describe('role permission plans against the measured catalog', () => {
  const measured = measuredCatalog();
  const byName = new Map(measured.map(g => [`${g.scopes[0]}:${g.name}`, g]));
  const ACCOUNT_SCOPE = 'com.cloudflare.api.account';
  const ZONE_SCOPE = 'com.cloudflare.api.account.zone';

  it('names only groups of the measured catalog, with the scope the measurement used (no Write for a Read need)', () => {
    for (const [role, plan] of Object.entries(ROLE_PLANS)) {
      for (const [scope, names] of [
        [ACCOUNT_SCOPE, plan.account],
        [ZONE_SCOPE, plan.zone],
      ]) {
        for (const name of names) assert.ok(byName.has(`${scope}:${name}`), `${role}: "${name}" is not a measured ${scope} group`);
        assert.equal(new Set(names).size, names.length, `${role}: duplicate group`);
      }
    }
    assert.ok(
      [...ROLE_PLANS.observation.account, ...ROLE_PLANS.observation.zone].every(name => name.endsWith(' Read')),
      'observation is Read only',
    );
    assert.ok(!JSON.stringify(ROLE_PLANS).includes('Workers Editor'), 'Workers Editor is not a measured group');
  });

  it('gives the infrastructure role Read and Write for every resource family OpenTofu manages and the observer re-reads', () => {
    const families = [
      ['Cloudflare One Connector: cloudflared', 'account'],
      ['Access: Apps and Policies', 'account'],
      ['Access: Tags', 'account'],
      ['Access: Service Tokens', 'account'],
      ['Workers Scripts', 'account'],
      ['DNS', 'zone'],
      ['Workers Routes', 'zone'],
    ];
    for (const [family, kind] of families) {
      const names = ROLE_PLANS.infrastructure[/** @type {'account' | 'zone'} */ (kind)];
      assert.ok(names.includes(`${family} Read`) && names.includes(`${family} Write`), `${family} needs Read and Write`);
    }
    assert.equal(
      ROLE_PLANS.infrastructure.account.length + ROLE_PLANS.infrastructure.zone.length,
      families.length * 2,
      'no group beyond the resource families',
    );
  });

  for (const role of /** @type {const} */ (['observation', 'infrastructure', 'publication'])) {
    it(`issues the ${role} role as exactly its planned groups, split by Account and Zone resource`, async () => {
      const h = await harness({}, { catalog: defaultCatalog() });
      await targeted(h);
      const handle = await h.session.issue({ role, accountId: ACCOUNT, zoneId: ZONE });
      const token = (await h.state()).tokens.find((/** @type {any} */ t) => t.id === handle.id);
      const ids = (/** @type {string} */ scope, /** @type {readonly string[]} */ names) =>
        names.map(n => byName.get(`${scope}:${n}`)?.id).sort();
      const observed = Object.fromEntries(
        token.policies.map((/** @type {any} */ p) => [
          Object.keys(p.resources)[0],
          p.permission_groups.map((/** @type {any} */ g) => g.id).sort(),
        ]),
      );
      const plan = ROLE_PLANS[role];
      /** @type {Record<string, unknown>} */
      const want = {};
      if (plan.account.length) want[`${ACCOUNT_SCOPE}.${ACCOUNT}`] = ids(ACCOUNT_SCOPE, plan.account);
      if (plan.zone.length) want[`${ZONE_SCOPE}.${ZONE}`] = ids(ZONE_SCOPE, plan.zone);
      assert.deepEqual(observed, want);
    });
  }

  it('does not fall back to a decoy of the earlier plan when a measured group is missing', async () => {
    const catalog = defaultCatalog().filter(g => g.name !== 'Cloudflare One Connector: cloudflared Write');
    const h = await harness({}, { catalog });
    await targeted(h);
    await assert.rejects(
      h.session.issue({ role: 'infrastructure', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'PERMISSION_UNRESOLVED' && /cloudflared Write/u.test(e.message),
    );
    assert.equal((await h.calls('accounts tokens create')).length, 0);
  });

  it('stops when a group exists only for the other scope', async () => {
    const catalog = defaultCatalog().map(g => (g.name === 'DNS Write' ? { ...g, scopes: [ACCOUNT_SCOPE] } : g));
    const h = await harness({}, { catalog });
    await targeted(h);
    await assert.rejects(
      h.session.issue({ role: 'infrastructure', accountId: ACCOUNT, zoneId: ZONE }),
      (/** @type {any} */ e) => e.code === 'PERMISSION_UNRESOLVED',
    );
    assert.equal((await h.calls('accounts tokens create')).length, 0);
  });
});

/** @param {unknown} value */
function require_inspect(value) {
  const inspect = /** @type {any} */ (value)[Symbol.for('nodejs.util.inspect.custom')];
  return typeof inspect === 'function' ? String(inspect()) : '';
}
