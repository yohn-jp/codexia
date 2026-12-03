import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { main } from './bootstrap.mjs';
import { fixture, flags } from './bootstrap.fixture.mjs';
import { CF_PINNED_VERSION, loadCfApproval, prepareCfRuntime } from './cf-runtime.mjs';
import { createCloudflareSession } from './cloudflare-session.mjs';
import { CREDENTIAL_PARENT, createCredentialStore } from './credential-store.mjs';
import { scriptedHost } from './credential-store.fixture.mjs';

// The real `main` signal path, real session, real cf runtime and real credential store. Only the external boundaries are
// replaced: the cf and npm executables (scripted, gate files let the test hold a command at a chosen point), the terminal
// approver, and the deployment transaction's process (a real child process held by the test).
const ACCOUNT = 'a'.repeat(32); const ZONE = 'b'.repeat(32);
const catalog = () => ['Cloudflare Tunnel Write', 'Access: Apps and Policies Write', 'Access: Service Tokens Write', 'Workers Scripts Write', 'DNS Write', 'Workers Routes Write',
  'Workers Scripts Read', 'Workers Routes Read', 'Workers Editor'].map((name, i) => ({ id: (i + 1).toString(16).padStart(32, '0'), name, is_selectable: true,
  scopes: /DNS|Routes/.test(name) ? ['com.cloudflare.api.account.zone'] : ['com.cloudflare.api.account'] }));

const fakeCf = ctl => `#!/usr/bin/env node
const fs = require('node:fs');
const CTL = ${JSON.stringify(ctl)};
const args = process.argv.slice(2);
const has = (...p) => p.every((v, i) => args[i] === v);
fs.mkdirSync(CTL + '/pids', { recursive: true });
fs.writeFileSync(CTL + '/pids/' + process.pid, args.join(' '));
const ev = text => fs.appendFileSync(CTL + '/events.log', text + '\\n');
const exists = file => fs.existsSync(CTL + '/' + file);
const gate = async name => { fs.writeFileSync(CTL + '/' + name + '-started', String(process.pid)); while (!exists(name + '-release')) await new Promise(r => setTimeout(r, 10)); };
const finish = (code, out, err) => { if (out) process.stdout.write(out); if (err) process.stderr.write(err); fs.rmSync(CTL + '/pids/' + process.pid, { force: true }); process.exit(code); };
const alive = () => fs.readdirSync(CTL + '/pids').filter(p => Number(p) !== process.pid).filter(p => { try { process.kill(Number(p), 0); return true; } catch { return false; } }).length;
const tokens = () => (exists('tokens.json') ? JSON.parse(fs.readFileSync(CTL + '/tokens.json', 'utf8')) : []);
const save = value => fs.writeFileSync(CTL + '/tokens.json', JSON.stringify(value));
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const plain = t => ({ id: t.id, name: t.name, status: t.status, expires_on: t.expires_on, not_before: t.not_before, policies: t.policies });
(async () => {
  if (has('--version')) return finish(0, '${CF_PINNED_VERSION}');
  const profile = { name: 'default', source: 'default', overridden: false };
  if (has('auth', 'whoami')) {
    if (!exists('authed')) return finish(0, JSON.stringify({ authenticated: false, profile }));
    return finish(0, JSON.stringify({ authenticated: true, authSource: 'OAuth token from default', tokenValid: true, scopes: [...JSON.parse(fs.readFileSync(CTL + '/authed', 'utf8')), 'openid', 'offline_access'], profile }));
  }
  if (has('auth', 'login')) {
    ev('login-start'); await gate('login');
    fs.writeFileSync(CTL + '/authed', JSON.stringify(args.slice(args.indexOf('--scopes') + 1)));
    ev('login-done'); return finish(0, '');
  }
  if (has('auth', 'logout')) { ev('logout alive=' + alive()); fs.rmSync(CTL + '/authed', { force: true }); return finish(0, ''); }
  if (!exists('authed')) return finish(1, '', 'HTTP 401 unauthorized');
  if (has('accounts', 'list')) return finish(0, JSON.stringify([{ id: ${JSON.stringify(ACCOUNT)}, name: 'acct' }]));
  if (has('zones', 'list')) return finish(0, JSON.stringify([{ id: ${JSON.stringify(ZONE)}, name: 'example.test', account: { id: ${JSON.stringify(ACCOUNT)} } }]));
  if (has('accounts', 'tokens', 'permission-groups', 'list')) return finish(0, ${JSON.stringify(JSON.stringify(catalog()))});
  if (has('accounts', 'tokens', 'list')) return finish(0, JSON.stringify(tokens().filter(t => t.status !== 'deleted').map(plain)));
  if (has('accounts', 'tokens', 'create')) {
    ev('create-start ' + flag('--name'));
    if (exists('hold-create')) await gate('create');
    const id = require('node:crypto').randomBytes(16).toString('hex');
    const token = { id, name: flag('--name'), value: 'cfut_' + id, status: 'active', expires_on: flag('--expires-on'), not_before: new Date().toISOString(), policies: JSON.parse(flag('--policies')) };
    save([...tokens(), token]); ev('create-done ' + id);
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
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });
const scratches = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('codexia-local-')).sort();
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (file, ms = 20_000, diagnose = () => '') => {
  const deadline = Date.now() + ms;
  while (!fs.existsSync(file)) { assert.ok(Date.now() < deadline, `timed out waiting for ${file}: ${diagnose()}`); await new Promise(resolve => setTimeout(resolve, 10)); }
};

function rig({ holds = [], command = 'plan', approver } = {}) {
  const f = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'interrupt-'));
  dirs.push(root);
  const ctl = path.join(root, 'ctl'); fs.mkdirSync(ctl);
  const xdg = path.join(root, 'xdg'); fs.mkdirSync(xdg, { mode: 0o700 });
  const npmCli = path.join(root, 'fake-npm.mjs'); fs.writeFileSync(npmCli, fakeNpm(ctl));
  for (const hold of holds) fs.writeFileSync(path.join(ctl, `hold-${hold}`), '');
  const approvals = [];
  const children = [];
  const terminal = approver ?? (async request => { approvals.push(request.id); return true; });
  const seams = { ...f.seams,
    loadCfApproval: loadCfApproval,
    createCredentialStore: options => createCredentialStore({ env: { XDG_RUNTIME_DIR: xdg }, fs: scriptedHost(xdg), notice: options.notice }),
    prepareCfRuntime: input => prepareCfRuntime({ ...input, npmCli }),
    createCloudflareSession,
    createTerminalApprover: () => async request => { approvals.push(request.id); return terminal(request); },
    // The deployment transaction's process boundary: a real child the test holds until it releases it.
    runDeployment: async () => {
      const child = spawn(process.execPath, ['-e', `const fs=require('fs');fs.writeFileSync(${JSON.stringify(path.join(ctl, 'deploy-started'))},String(process.pid));const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(path.join(ctl, 'deploy-release'))})){clearInterval(t);process.exit(0)}},10)`], { stdio: 'ignore' });
      children.push(child);
      await new Promise(resolve => child.on('close', resolve));
      fs.appendFileSync(path.join(ctl, 'events.log'), 'deployment-finished\n');
      return { verdict: 'VERIFIED', phases: { 'host-config': 'VERIFIED' }, errors: {} };
    } };
  const baseFlags = flags.filter(flag => flag !== '--non-interactive');
  const lines = [];
  const events = () => (fs.existsSync(path.join(ctl, 'events.log')) ? fs.readFileSync(path.join(ctl, 'events.log'), 'utf8').split('\n').filter(Boolean) : []);
  const baseline = { scratch: scratches(), term: process.listenerCount('SIGTERM'), int: process.listenerCount('SIGINT'), hup: process.listenerCount('SIGHUP') };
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
    assert.ok(tokens.every(token => token.status === 'deleted'), 'every issued token is revoked');
  };
  return { f, ctl, xdg, events, lines, approvals, start, assertShutdown, ctlFile: name => path.join(ctl, name), release: name => fs.writeFileSync(path.join(ctl, `${name}-release`), ''),
    cleanup: () => f.cleanup() };
}
const index = (events, pattern) => events.findIndex(event => pattern.test(event));

describe('termination through the real main signal path', () => {
  it('stops cf preparation: the npm child is killed and nothing is left behind', async () => {
    const r = rig({ holds: ['ci'] });
    try {
      const done = r.start();
      await waitFor(r.ctlFile('ci-started'), 8000, () => r.lines.join('|'));
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      assert.equal(r.events().some(event => /^login|^create|^logout/.test(event)), false, 'cf never ran');
    } finally { r.cleanup(); }
  });

  it('ends an approval wait without starting the approved operation', async () => {
    let seen;
    const pending = new Promise(resolve => { seen = resolve; });
    const r = rig({ approver: request => { seen(request.id); return new Promise(() => {}); } });
    try {
      const done = r.start();
      assert.equal(await pending, 'cf-login');
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      assert.equal(r.events().some(event => event.startsWith('login-start')), false, 'Device Flow was never started');
    } finally { r.cleanup(); }
  });

  it('kills the Device Flow child before logout and credential removal, so no credential is recreated', async () => {
    const r = rig({});
    try {
      const done = r.start();
      await waitFor(r.ctlFile('login-started'));
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      const events = r.events();
      assert.ok(index(events, /^login-start/) >= 0);
      assert.equal(index(events, /^login-done/), -1);
      assert.ok(events.includes('logout alive=0'), `logout ran only after the login child exited: ${events.join(' | ')}`);
    } finally { r.cleanup(); }
  });

  it('lets an in-flight token creation finish, then revokes that token before logout', async () => {
    const r = rig({ holds: ['create'] });
    try {
      r.release('login');
      const done = r.start();
      await waitFor(r.ctlFile('create-started'));
      process.emit('SIGTERM');
      r.release('create');
      r.assertShutdown(await done);
      const events = r.events();
      const created = index(events, /^create-done/);
      const deleted = index(events, /^delete /);
      const logout = index(events, /^logout/);
      assert.ok(created >= 0 && deleted > created && logout > deleted, `create → delete → logout: ${events.join(' | ')}`);
      assert.match(events[deleted], new RegExp(events[created].split(' ')[1]), 'the token created during shutdown is the one revoked');
    } finally { r.cleanup(); }
  });

  it('aborts a pending verify, revokes the just-created token and then logs out', async () => {
    const r = rig({ holds: ['verify'] });
    try {
      r.release('login');
      const done = r.start();
      await waitFor(r.ctlFile('verify-started'));
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      const events = r.events();
      assert.ok(index(events, /^create-done/) >= 0 && index(events, /^delete /) > index(events, /^create-done/));
      assert.ok(index(events, /^logout/) > index(events, /^delete /));
    } finally { r.cleanup(); }
  });

  it('does not revoke, log out or clean up under a running deployment, and starts nothing after it', async () => {
    const r = rig({ command: 'run' });
    try {
      r.release('login');
      const done = r.start();
      await waitFor(r.ctlFile('deploy-started'));
      process.emit('SIGTERM');
      // Everything the deployment needs (tokens, credentials, lock) must still be in place while it runs.
      fs.appendFileSync(r.ctlFile('events.log'), 'MARK before-release\n');
      assert.equal(fs.existsSync(r.ctlFile('authed')), true);
      r.release('deploy');
      r.assertShutdown(await done);
      const events = r.events();
      const mark = index(events, /^MARK/);
      assert.ok(mark >= 0 && index(events, /^deployment-finished/) > mark);
      const firstCleanup = Math.min(...['delete ', 'logout'].map(prefix => index(events, new RegExp(`^${prefix}`))).filter(position => position >= 0));
      assert.ok(firstCleanup > index(events, /^deployment-finished/), `cleanup began only after the deployment finished: ${events.join(' | ')}`);
      assert.equal(events.some(event => /^create-start .*-infrastructure$/.test(event)), false, 'Cloudflare convergence never started after the stop request');
      assert.match(r.lines.join('\n'), /中断/);
    } finally { r.cleanup(); }
  });
});
