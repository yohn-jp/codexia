import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fixture, fixtureOperatorApprover, flags } from './bootstrap.fixture.mjs';
import { main } from './bootstrap.mjs';
import { catalogWithDecoys } from './cf-catalog.fixture.mjs';
import { CF_PINNED_VERSION, loadCfApproval, prepareCfRuntime } from './cf-runtime.mjs';
import { createCloudflareSession } from './cloudflare-session.mjs';
import { scriptedHost } from './credential-store.fixture.mjs';
import { CREDENTIAL_PARENT, createCredentialStore } from './credential-store.mjs';

// Rig for tests that drive the real `main` with a scripted cf: real session, real cf runtime and real credential store. Only the external boundaries are
// replaced: the cf and npm executables (scripted, gate files let the test hold a command at a chosen point), the terminal
// approver, and the deployment transaction's process (a real child process held by the test).
const ACCOUNT = 'a'.repeat(32);
const ZONE = 'b'.repeat(32);
export const catalog = catalogWithDecoys;

const fakeCf = ctl => `#!/usr/bin/env node
const fs = require('node:fs');
const CONTROL = ${JSON.stringify(ctl)};
const args = process.argv.slice(2);
const has = (...p) => p.every((v, i) => args[i] === v);
fs.mkdirSync(CONTROL + '/pids', { recursive: true });
fs.writeFileSync(CONTROL + '/pids/' + process.pid, args.join(' '));
const ev = text => fs.appendFileSync(CONTROL + '/events.log', text + '\\n');
const exists = file => fs.existsSync(CONTROL + '/' + file);
const gate = async name => { fs.writeFileSync(CONTROL + '/' + name + '-started', String(process.pid)); while (!exists(name + '-release')) await new Promise(r => setTimeout(r, 10)); };
const finish = (code, out, err) => { if (out) process.stdout.write(out); if (err) process.stderr.write(err); fs.rmSync(CONTROL + '/pids/' + process.pid, { force: true }); process.exit(code); };
const alive = () => fs.readdirSync(CONTROL + '/pids').filter(p => Number(p) !== process.pid).filter(p => { try { process.kill(Number(p), 0); return true; } catch { return false; } }).length;
const tokens = () => (exists('tokens.json') ? JSON.parse(fs.readFileSync(CONTROL + '/tokens.json', 'utf8')) : []);
const save = value => fs.writeFileSync(CONTROL + '/tokens.json', JSON.stringify(value));
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const plain = t => ({ id: t.id, name: t.name, status: t.status, expires_on: t.expires_on, not_before: t.not_before, policies: t.policies });
(async () => {
  if (has('--version')) return finish(0, '${CF_PINNED_VERSION}');
  const profile = { name: 'default', source: 'default', overridden: false };
  if (has('auth', 'whoami')) {
    if (!exists('authed')) return finish(0, JSON.stringify({ authenticated: false, profile }));
    return finish(0, JSON.stringify({ authenticated: true, authSource: 'OAuth token from default', tokenValid: true, scopes: [...JSON.parse(fs.readFileSync(CONTROL + '/authed', 'utf8')), 'openid', 'offline_access'], profile }));
  }
  if (has('auth', 'login')) {
    ev('login-start'); await gate('login');
    fs.writeFileSync(CONTROL + '/authed', JSON.stringify(args.slice(args.indexOf('--scopes') + 1)));
    ev('login-done'); return finish(0, '');
  }
  if (has('auth', 'logout')) { ev('logout alive=' + alive()); fs.rmSync(CONTROL + '/authed', { force: true }); return finish(0, ''); }
  if (!exists('authed')) return finish(1, '', 'HTTP 401 unauthorized');
  if (has('accounts', 'list')) return finish(0, JSON.stringify([{ id: ${JSON.stringify(ACCOUNT)}, name: 'acct' }]));
  if (has('zones', 'list')) return finish(0, JSON.stringify([{ id: ${JSON.stringify(ZONE)}, name: 'example.test', account: { id: ${JSON.stringify(ACCOUNT)} } }]));
  if (has('zero-trust', 'organization', 'get')) return finish(0, JSON.stringify({ auth_domain: 'team.cloudflareaccess.com' }));
  if (has('zero-trust', 'access', 'policies', 'list')) return finish(0, JSON.stringify([{ id: '11111111-1111-4111-8111-111111111111',
    name: 'Shared author policy', decision: 'allow', app_count: 1, include: [{ email_domain: { domain: 'example.test' } }],
    require: [{ login_method: { id: 'fixture-idp' } }], exclude: [] }]));
  if (has('zero-trust', 'access', 'policies', 'get')) return finish(0, JSON.stringify({ id: args[4], name: 'Shared author policy',
    decision: 'allow', app_count: 1, include: [{ email_domain: { domain: 'example.test' } }],
    require: [{ login_method: { id: 'fixture-idp' } }], exclude: [] }));
  if (has('accounts', 'tokens', 'permission-groups', 'list')) return finish(0, ${JSON.stringify(JSON.stringify(catalog()))});
  if (has('accounts', 'tokens', 'list')) return finish(0, JSON.stringify(tokens().filter(t => t.status !== 'deleted').map(plain)));
  if (has('accounts', 'tokens', 'create')) {
    ev('create-start ' + flag('--name'));
    if (exists('hold-create')) await gate('create');
    const id = require('node:crypto').randomBytes(16).toString('hex');
    const token = { id, name: flag('--name'), value: 'cfut_' + id, status: 'active', expires_on: flag('--expires-on'), not_before: new Date().toISOString(), policies: JSON.parse(flag('--policies')) };
    save([...tokens(), token]); ev('create-done ' + id);
    // The token exists upstream but the response is lost: its id is unknown to the caller.
    if (exists('lose-create')) return finish(1, '', 'HTTP 502 bad gateway');
    return finish(0, JSON.stringify({ ...plain(token), value: token.value }));
  }
  if (has('accounts', 'tokens', 'verify')) {
    const t = tokens().find(x => x.value === process.env.CLOUDFLARE_API_TOKEN && x.status === 'active');
    if (t && exists('hold-verify')) await gate('verify');
    if (!t) return finish(1, '', 'HTTP 401 unauthorized');
    return finish(0, JSON.stringify({ id: t.id, status: 'active', expires_on: t.expires_on, not_before: t.not_before }));
  }
  if (args[1] === 'tokens' && args[2] === 'get') { const t = tokens().find(x => x.id === args[3]); return t && t.status !== 'deleted' ? finish(0, JSON.stringify(plain(t))) : finish(1, '', 'HTTP 404'); }
  if (args[1] === 'tokens' && args[2] === 'delete') {
    ev('delete ' + args[3]); const all = tokens(); const t = all.find(x => x.id === args[3]); if (t) t.status = 'deleted'; save(all); return finish(0, '');
  }
  return finish(2, '', 'unknown command');
})();
`;

const fakeNpm = ctl => `
import { chmodSync, mkdirSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const cmd = process.argv[2];
if (cmd === 'ci') {
  appendFileSync(${JSON.stringify(ctl)} + '/events.log', 'npm-ci-start\\n');
  writeFileSync(${JSON.stringify(ctl)} + '/ci-pid', String(process.pid));
  if (existsSync(${JSON.stringify(ctl)} + '/hold-ci')) { writeFileSync(${JSON.stringify(ctl)} + '/ci-started', 'x'); await new Promise(() => setInterval(() => {}, 1000)); }
  const dir = join(process.cwd(), 'node_modules', 'cf');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'cf', version: ${JSON.stringify(CF_PINNED_VERSION)} }));
  writeFileSync(join(dir, 'bin', 'cf'), ${JSON.stringify(fakeCf(ctl))});
  chmodSync(join(dir, 'bin', 'cf'), 0o755);
}
`;

const dirs = [];
export const cleanupRigs = () => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
};
const scratches = () =>
  fs
    .readdirSync(os.tmpdir())
    .filter(name => name.startsWith('codexia-local-'))
    .sort();
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
export const waitFor = async (file, ms = 20_000, diagnose = () => '') => {
  const deadline = Date.now() + ms;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${file}: ${diagnose()}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

export function rig({ holds = [], command = 'plan', approver, seamOverrides = () => ({}) } = {}) {
  const f = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'interrupt-'));
  dirs.push(root);
  // The scratch directory of this run lives under its own TMPDIR, so concurrent test files cannot disturb the leak check.
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  const ctl = path.join(root, 'ctl');
  fs.mkdirSync(ctl);
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { mode: 0o700 });
  const npmCli = path.join(root, 'fake-npm.mjs');
  fs.writeFileSync(npmCli, fakeNpm(ctl));
  for (const hold of holds) fs.writeFileSync(path.join(ctl, `hold-${hold}`), '');
  const approvals = [];
  const children = [];
  const terminal =
    approver ??
    (async request => {
      approvals.push(request.id);
      return true;
    });
  const seams = {
    ...f.seams,
    operator: { ...f.seams.operator, authorize: fixtureOperatorApprover(terminal) },
    loadCfApproval: loadCfApproval,
    createCredentialStore: options =>
      createCredentialStore({ env: { XDG_RUNTIME_DIR: xdg }, fs: scriptedHost(xdg), notice: options.notice }),
    prepareCfRuntime: input => prepareCfRuntime({ ...input, npmCli }),
    createCloudflareSession: options => createCloudflareSession({ ...options, canDisplayDeviceCode: true }),
    createTerminalApprover: () => async request => {
      approvals.push(request.id);
      return terminal(request);
    },
    createTerminalSelector: () => async request => {
      approvals.push(request.id);
      return request.candidates[0] ?? null;
    },
    // The deployment transaction's process boundary: a real child the test holds until it releases it.
    runDeployment: async () => {
      const holder =
        "const fs=require('fs');const [started,release]=process.argv.slice(1);fs.writeFileSync(started,String(process.pid));const t=setInterval(()=>{if(fs.existsSync(release)){clearInterval(t);process.exit(0)}},10)";
      const child = spawn(process.execPath, ['-e', holder, path.join(ctl, 'deploy-started'), path.join(ctl, 'deploy-release')], {
        stdio: 'ignore',
      });
      children.push(child);
      await new Promise(resolve => child.on('close', resolve));
      fs.appendFileSync(path.join(ctl, 'events.log'), 'deployment-finished\n');
      return { verdict: 'VERIFIED', phases: { 'host-config': 'VERIFIED' }, errors: {} };
    },
    ...seamOverrides({ ctl }),
  };
  const baseFlags = flags.filter(flag => flag !== '--non-interactive');
  const lines = [];
  const events = () =>
    fs.existsSync(path.join(ctl, 'events.log')) ? fs.readFileSync(path.join(ctl, 'events.log'), 'utf8').split('\n').filter(Boolean) : [];
  const baseline = {
    scratch: scratches(),
    term: process.listenerCount('SIGTERM'),
    int: process.listenerCount('SIGINT'),
    hup: process.listenerCount('SIGHUP'),
  };
  const start = () => main([command, ...baseFlags, '--service-home', f.home], { stdout: { write: line => lines.push(line) } }, seams);
  const liveChildren = () => {
    const pidDir = path.join(ctl, 'pids');
    const cf = fs.existsSync(pidDir) ? fs.readdirSync(pidDir).filter(pid => alive(Number(pid))) : [];
    const npm = fs.existsSync(path.join(ctl, 'ci-pid')) && alive(Number(fs.readFileSync(path.join(ctl, 'ci-pid'), 'utf8'))) ? ['npm'] : [];
    return [...cf, ...npm, ...children.filter(child => child.exitCode === null && child.signalCode === null).map(() => 'deploy')];
  };
  const assertShutdown = status => {
    assert.equal(status, 130, lines.join('\n'));
    assert.deepEqual(liveChildren(), [], 'no child process survives the shutdown');
    assert.equal(fs.existsSync(path.join(ctl, 'authed')), false, 'cf credentials are gone (logout)');
    const parent = path.join(xdg, CREDENTIAL_PARENT);
    assert.deepEqual(fs.existsSync(parent) ? fs.readdirSync(parent) : [], [], 'the tmpfs credential store is removed');
    assert.deepEqual(scratches(), baseline.scratch, 'the scratch directory is removed');
    assert.equal(process.listenerCount('SIGTERM'), baseline.term, 'signal handlers are removed');
    assert.equal(process.listenerCount('SIGINT'), baseline.int);
    assert.equal(process.listenerCount('SIGHUP'), baseline.hup);
    const tokens = fs.existsSync(path.join(ctl, 'tokens.json')) ? JSON.parse(fs.readFileSync(path.join(ctl, 'tokens.json'), 'utf8')) : [];
    assert.ok(
      tokens.every(token => token.status === 'deleted'),
      'every issued token is revoked',
    );
  };
  return {
    f,
    ctl,
    xdg,
    events,
    lines,
    approvals,
    start,
    assertShutdown,
    ctlFile: name => path.join(ctl, name),
    release: name => fs.writeFileSync(path.join(ctl, `${name}-release`), ''),
    cleanup: () => {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      f.cleanup();
    },
  };
}
export const index = (events, pattern) => events.findIndex(event => pattern.test(event));
