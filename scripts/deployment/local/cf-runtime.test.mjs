// @ts-check
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertCfApproved, CF_PINNED_VERSION, CfNotApproved, installCfPackage, loadCfApproval, prepareCfRuntime } from './cf-runtime.mjs';
import { scriptedHost } from './credential-store.fixture.mjs';
import { createCredentialStore } from './credential-store.mjs';

const SUPPLY = fileURLToPath(new URL('../../../deploy/opentofu/supply', import.meta.url));
const SHIPPED_APPROVAL = fileURLToPath(new URL('../../../deploy/opentofu/supply/cf-approval.json', import.meta.url));

/** @returns {any} */
function approvedRecord(overrides = {}) {
  return {
    format: 'codexia-cf-approval/v2',
    releaseCandidate: {
      approved: true,
      version: CF_PINNED_VERSION,
      approvedBy: 'test-operator',
      reference: 'TEST-RC',
      ...overrides.releaseCandidate,
    },
    oauthPlaintextStorage: {
      approved: true,
      scope: 'tmpfs-only',
      approvedBy: 'test-operator',
      reference: 'TEST-OAUTH',
      ...overrides.oauthPlaintextStorage,
    },
  };
}

/** A tmpfs-only credential store over a scripted tmpfs (see credential-store.fixture.mjs). @param {string} dir */
async function storeFor(dir) {
  const runtimeDirectory = join(dir, 'xdg-runtime');
  await mkdir(runtimeDirectory, { mode: 0o700, recursive: true });
  return createCredentialStore({ env: { XDG_RUNTIME_DIR: runtimeDirectory }, fs: scriptedHost(runtimeDirectory) });
}

/** @type {string[]} */
const cleanupDirs = [];
afterEach(async () => {
  while (cleanupDirs.length) await rm(/** @type {string} */ (cleanupDirs.pop()), { recursive: true, force: true });
});

/** @param {string} prefix */
async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/**
 * Writes a fake npm-cli.js. `ci` installs a fake cf; `audit` exits with auditExit.
 * @param {string} dir
 * @param {{ cfSource?: string, cfVersion?: string, auditExit?: number, ciExit?: number }} [options]
 */
async function writeFakeNpm(dir, { cfSource = FAKE_CF, cfVersion = CF_PINNED_VERSION, auditExit = 0, ciExit = 0 } = {}) {
  const npmPath = join(dir, 'fake-npm-cli.mjs');
  const script = `
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
const cmd = process.argv[2];
if (cmd === 'ci') {
  if (${ciExit} !== 0) process.exit(${ciExit});
  const dir = join(process.cwd(), 'node_modules', 'cf');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'cf', version: ${JSON.stringify(cfVersion)} }));
  writeFileSync(join(dir, 'bin', 'cf'), ${JSON.stringify(cfSource)});
  chmodSync(join(dir, 'bin', 'cf'), 0o755);
  process.exit(0);
}
if (cmd === 'audit') process.exit(${auditExit});
process.exit(2);
`;
  await writeFile(npmPath, script);
  return npmPath;
}

/** Fake cf: a real Node script run through the real spawn path. */
const FAKE_CF = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('${CF_PINNED_VERSION}'); process.exit(0); }
if (args[0] === 'env') {
  process.stdout.write(JSON.stringify({
    token: process.env.CLOUDFLARE_API_TOKEN ?? null,
    account: process.env.CLOUDFLARE_ACCOUNT_ID ?? null,
    keys: Object.keys(process.env).sort(),
  }));
  process.exit(0);
}
if (args[0] === 'paths') {
  const e = process.env;
  process.stdout.write(JSON.stringify({ HOME: e.HOME, XDG_CONFIG_HOME: e.XDG_CONFIG_HOME, XDG_CACHE_HOME: e.XDG_CACHE_HOME, XDG_DATA_HOME: e.XDG_DATA_HOME, XDG_STATE_HOME: e.XDG_STATE_HOME, TMPDIR: e.TMPDIR }));
  process.exit(0);
}
if (args[0] === 'save') {
  const fs = require('node:fs'); const dir = process.env.XDG_CONFIG_HOME + '/cf/profiles';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/credentials.json', '{"oauth_token":"t"}', { mode: 0o600 });
  process.exit(0);
}
if (args[0] === 'leak') { process.stderr.write('SECRET-XYZ internal detail'); process.exit(1); }
if (args[0] === 'reject') { process.stderr.write('HTTP 401 SECRET-XYZ'); process.exit(1); }
if (args[0] === 'hang') { setInterval(() => {}, 1000); }
else if (args[0] === 'big') { process.stdout.write('x'.repeat(17 * 1024 * 1024)); }
else { process.exit(3); }
`;

/** @returns {{ spawn: Function, calls: Array<{ command: string, args: string[] }> }} */
function recordingSpawn() {
  /** @type {Array<{ command: string, args: string[] }>} */
  const calls = [];
  const spawn = (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ options) => {
    calls.push({ command, args: [...args] });
    return nodeSpawn(command, args, options);
  };
  return { spawn, calls };
}

describe('approval gate', () => {
  /** Asserts that prepareCfRuntime refuses before any child process or npm marker is touched. */
  async function assertNotStarted(approval, pinned) {
    const dir = await tempDir('cfrt-gate-');
    const marker = join(dir, 'npm-was-run');
    const npm = join(dir, 'marker-npm.mjs');
    await writeFile(npm, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    const spawnCalls = [];
    await assert.rejects(
      prepareCfRuntime({
        approval,
        credentialStore: await storeFor(dir),
        directory: dir,
        supplyDirectory: SUPPLY,
        npmCli: npm,
        spawn: (/** @type {string} */ ...rest) => {
          spawnCalls.push(rest);
          throw new Error('spawn must not be called');
        },
        pinnedVersion: pinned,
      }),
      (/** @type {any} */ error) => error instanceof CfNotApproved && error.code === 'CF_NOT_APPROVED',
    );
    assert.equal(spawnCalls.length, 0);
    await assert.rejects(readFile(marker), /ENOENT/);
  }

  it('refuses a plaintext approval that is not scoped to tmpfs-only', () =>
    assertNotStarted(approvedRecord({ oauthPlaintextStorage: { scope: 'any' } })));

  it('refuses when the approval record is missing', () => assertNotStarted(undefined));

  it('refuses when release-candidate approval is false', () => assertNotStarted(approvedRecord({ releaseCandidate: { approved: false } })));

  it('refuses when OAuth plaintext storage approval is false', () =>
    assertNotStarted(approvedRecord({ oauthPlaintextStorage: { approved: false } })));

  it('refuses when the approved version differs from the pinned version', () =>
    assertNotStarted(approvedRecord({ releaseCandidate: { version: '1.0.0-rc.6' } })));

  it('refuses when approvedBy is empty', () => assertNotStarted(approvedRecord({ releaseCandidate: { approvedBy: '  ' } })));

  it('refuses when the reference is empty', () => assertNotStarted(approvedRecord({ oauthPlaintextStorage: { reference: '' } })));

  it('refuses when a required field is missing', () => {
    const record = approvedRecord();
    delete record.oauthPlaintextStorage.reference;
    assert.throws(() => assertCfApproved(record), CfNotApproved);
  });

  it('ships the operator decision: rc.7 and plaintext OAuth scoped to tmpfs-only, bound to the decision comment', async () => {
    const approval = await loadCfApproval({ file: SHIPPED_APPROVAL });
    assert.equal(approval.releaseCandidate.approved, true);
    assert.equal(approval.releaseCandidate.version, '1.0.0-rc.7');
    assert.equal(approval.oauthPlaintextStorage.approved, true);
    assert.equal(approval.oauthPlaintextStorage.scope, 'tmpfs-only');
    assert.match(approval.oauthPlaintextStorage.reference, /pull\/1145#issuecomment-7376982729$/);
    assert.equal(assertCfApproved(approval), true);
    // The generic approval never widens: flipping the scope away from tmpfs-only is refused.
    assert.throws(
      () => assertCfApproved({ ...approval, oauthPlaintextStorage: { ...approval.oauthPlaintextStorage, scope: 'disk' } }),
      CfNotApproved,
    );
  });

  it('loadCfApproval reports a missing file as not approved and malformed records as invalid', async () => {
    const dir = await tempDir('cfrt-load-');
    await assert.rejects(loadCfApproval({ file: join(dir, 'absent.json') }), (/** @type {any} */ e) => e.code === 'CF_NOT_APPROVED');
    const bad = join(dir, 'bad.json');
    await writeFile(bad, JSON.stringify({ ...approvedRecord(), extra: true }));
    await assert.rejects(loadCfApproval({ file: bad }), (/** @type {any} */ e) => e.code === 'CF_APPROVAL_INVALID');
    await writeFile(bad, '{not json');
    await assert.rejects(loadCfApproval({ file: bad }), (/** @type {any} */ e) => e.code === 'CF_APPROVAL_INVALID');
  });
});

describe('supply assets', () => {
  it('rejects a tampered lock before installing anything', async () => {
    const dir = await tempDir('cfrt-tamper-');
    const supply = join(dir, 'supply');
    await cp(SUPPLY, supply, { recursive: true });
    const lock = join(supply, 'cf-runtime', 'package-lock.json');
    await writeFile(lock, (await readFile(lock, 'utf8')).replace('"version": "1.0.0-rc.7"', '"version": "1.0.0-rc.7", "x": 1'));
    const npm = await writeFakeNpm(dir);
    const { spawn, calls } = recordingSpawn();
    await assert.rejects(
      prepareCfRuntime({
        approval: approvedRecord(),
        credentialStore: await storeFor(dir),
        directory: dir,
        supplyDirectory: supply,
        npmCli: npm,
        spawn,
      }),
      (/** @type {any} */ e) => e.code === 'CF_ASSET_INVALID',
    );
    assert.equal(calls.length, 0);
  });

  it('fails closed when the npm entry point is absent', async () => {
    const dir = await tempDir('cfrt-npm-');
    await assert.rejects(
      prepareCfRuntime({
        approval: approvedRecord(),
        credentialStore: await storeFor(dir),
        directory: dir,
        supplyDirectory: SUPPLY,
        npmCli: join(dir, 'missing.mjs'),
      }),
      (/** @type {any} */ e) => e.code === 'CF_NPM_UNAVAILABLE',
    );
  });
});

it('uses the packaged closure without npm and refuses a missing package instead of fetching it', async () => {
  const dir = await tempDir('cfrt-bundled-');
  const { workDir } = await installCfPackage({ root: dir, supplyDirectory: SUPPLY, npmCli: await writeFakeNpm(dir) });
  const options = { approval: approvedRecord(), directory: dir, supplyDirectory: SUPPLY, npmCli: join(dir, 'missing.mjs') };
  const runtime = await prepareCfRuntime({ ...options, credentialStore: await storeFor(dir), bundledDirectory: workDir });
  assert.equal((await runtime.run(['--version'])).stdout, CF_PINNED_VERSION);
  await runtime.cleanup();
  await assert.rejects(prepareCfRuntime({ ...options, credentialStore: await storeFor(dir), bundledDirectory: join(dir, 'missing') }), {
    code: 'CF_VERSION_MISMATCH',
  });
});

describe('tmpfs-only credential paths', () => {
  it('puts every cf HOME/XDG/TMP path in the tmpfs store, never in the disk scratch, and removes them on cleanup', async () => {
    const dir = await tempDir('cfrt-cred-');
    const store = await storeFor(dir);
    const runtime = await prepareCfRuntime({
      approval: approvedRecord(),
      credentialStore: store,
      directory: dir,
      supplyDirectory: SUPPLY,
      npmCli: await writeFakeNpm(dir),
    });
    const paths = JSON.parse((await runtime.run(['paths'])).stdout);
    for (const value of Object.values(paths))
      assert.ok(String(value).startsWith(`${store.directory}/`), `${value} must be inside the tmpfs store`);
    await runtime.run(['save']);
    assert.equal((await readFile(join(store.directory, 'config/cf/profiles/credentials.json'), 'utf8')).includes('oauth_token'), true);
    assert.deepEqual((await readdir(dir)).filter(n => n.startsWith('cf-')).length, 1);
    for (const name of await readdir(join(dir, (await readdir(dir)).find(n => n.startsWith('cf-')) ?? ''), { recursive: true })) {
      assert.ok(!String(name).includes('credentials.json'), 'no credential file on the disk scratch');
    }
    await runtime.run(['paths']); // owner-only dirs created by cf (077 umask) still pass the pre-run inspection
    await runtime.cleanup();
    await assert.rejects(readdir(store.directory), /ENOENT/);
  });

  it('refuses to start cf when the store is tampered with, without spawning', async () => {
    const dir = await tempDir('cfrt-tamper-');
    const store = await storeFor(dir);
    const { spawn, calls } = recordingSpawn();
    const runtime = await prepareCfRuntime({
      approval: approvedRecord(),
      credentialStore: store,
      directory: dir,
      supplyDirectory: SUPPLY,
      npmCli: await writeFakeNpm(dir),
      spawn,
    });
    try {
      await runtime.run(['save']);
      const credential = join(store.directory, 'config/cf/profiles/credentials.json');
      await chmod(credential, 0o644);
      const before = calls.length;
      await assert.rejects(runtime.run(['paths']), (/** @type {any} */ e) => e.code === 'CRED_PERMISSIONS');
      assert.equal(calls.length, before, 'cf is not started when the inspection fails');
    } finally {
      await runtime.cleanup();
    }
  });

  it('refuses a missing credential store before any child process', async () => {
    const dir = await tempDir('cfrt-nostore-');
    await assert.rejects(
      prepareCfRuntime({
        approval: approvedRecord(),
        directory: dir,
        supplyDirectory: SUPPLY,
        npmCli: join(dir, 'x'),
        spawn: () => {
          throw new Error('no spawn');
        },
      }),
      (/** @type {any} */ e) => e instanceof CfNotApproved,
    );
  });
});

describe('isolated runtime with a real spawn of a fake cf', () => {
  it('installs through the spawn path, verifies the version and isolates the environment', async () => {
    const dir = await tempDir('cfrt-ok-');
    const npm = await writeFakeNpm(dir);
    const { spawn, calls } = recordingSpawn();
    const ambientKeys = { CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN, PGPASSWORD: process.env.PGPASSWORD };
    process.env.CLOUDFLARE_API_TOKEN = 'ambient-token-must-not-leak';
    process.env.PGPASSWORD = 'ambient-pg-must-not-leak';
    try {
      const runtime = await prepareCfRuntime({
        approval: approvedRecord(),
        credentialStore: await storeFor(dir),
        directory: dir,
        supplyDirectory: SUPPLY,
        npmCli: npm,
        spawn,
      });
      assert.equal(runtime.version, CF_PINNED_VERSION);
      assert.ok(calls.some(c => c.args.includes('ci') && c.args.includes('--ignore-scripts')));
      assert.ok(calls.some(c => c.args.includes('audit') && c.args.includes('signatures')));

      const plain = JSON.parse((await runtime.run(['env'])).stdout);
      assert.equal(plain.token, null, 'ambient CLOUDFLARE_API_TOKEN must not be inherited');
      assert.equal(plain.account, null);
      assert.ok(!plain.keys.includes('PGPASSWORD'), 'ambient PG variables must not be inherited');

      const withToken = JSON.parse(
        (await runtime.run(['env'], { token: 'per-call-token', accountId: '0123456789abcdef0123456789abcdef' })).stdout,
      );
      assert.equal(withToken.token, 'per-call-token');
      assert.equal(withToken.account, '0123456789abcdef0123456789abcdef');

      const afterwards = JSON.parse((await runtime.run(['env'])).stdout);
      assert.equal(afterwards.token, null, 'token must be confined to its single call');

      const runArgs = calls.map(c => c.args.join(' ')).join('\n');
      assert.ok(!runArgs.includes('per-call-token'), 'token must never appear in argv');

      await runtime.cleanup();
      await runtime.cleanup();
      await assert.rejects(runtime.run(['env']), (/** @type {any} */ e) => e.code === 'CF_RUNTIME_CLOSED');
      assert.deepEqual(
        (await readdir(dir)).filter(n => n.startsWith('cf-')),
        [],
      );
    } finally {
      restoreEnv('CLOUDFLARE_API_TOKEN', ambientKeys.CLOUDFLARE_API_TOKEN);
      restoreEnv('PGPASSWORD', ambientKeys.PGPASSWORD);
    }
  });

  it('removes the isolated directory when provenance cannot be verified', async () => {
    const dir = await tempDir('cfrt-prov-');
    const npm = await writeFakeNpm(dir, { auditExit: 1 });
    await assert.rejects(
      prepareCfRuntime({
        approval: approvedRecord(),
        credentialStore: await storeFor(dir),
        directory: dir,
        supplyDirectory: SUPPLY,
        npmCli: npm,
      }),
      (/** @type {any} */ e) => e.code === 'CF_PROVENANCE_UNVERIFIED',
    );
    assert.deepEqual(
      (await readdir(dir)).filter(n => n.startsWith('cf-')),
      [],
    );
  });

  it('rejects an installed version that differs from the pin', async () => {
    const dir = await tempDir('cfrt-ver-');
    const npm = await writeFakeNpm(dir, { cfVersion: '1.0.0-rc.5', cfSource: FAKE_CF.replace(CF_PINNED_VERSION, '1.0.0-rc.5') });
    await assert.rejects(
      prepareCfRuntime({
        approval: approvedRecord(),
        credentialStore: await storeFor(dir),
        directory: dir,
        supplyDirectory: SUPPLY,
        npmCli: npm,
      }),
      (/** @type {any} */ e) => e.code === 'CF_VERSION_MISMATCH',
    );
    assert.deepEqual(
      (await readdir(dir)).filter(n => n.startsWith('cf-')),
      [],
    );
  });

  it('never returns raw stderr and classifies rejections by code only', async () => {
    const dir = await tempDir('cfrt-err-');
    const runtime = await prepareCfRuntime({
      approval: approvedRecord(),
      credentialStore: await storeFor(dir),
      directory: dir,
      supplyDirectory: SUPPLY,
      npmCli: await writeFakeNpm(dir),
    });
    try {
      await assert.rejects(runtime.run(['leak']), (/** @type {any} */ e) => {
        assert.equal(e.code, 'CF_COMMAND_FAILED');
        assert.ok(!String(e.message).includes('SECRET-XYZ'));
        return true;
      });
      await assert.rejects(runtime.run(['reject']), (/** @type {any} */ e) => {
        assert.equal(e.code, 'CF_REJECTED');
        assert.ok(!String(e.message).includes('SECRET-XYZ'));
        return true;
      });
    } finally {
      await runtime.cleanup();
    }
  });

  it('enforces the call timeout by killing the child', async () => {
    const dir = await tempDir('cfrt-timeout-');
    const runtime = await prepareCfRuntime({
      approval: approvedRecord(),
      credentialStore: await storeFor(dir),
      directory: dir,
      supplyDirectory: SUPPLY,
      npmCli: await writeFakeNpm(dir),
    });
    try {
      const started = Date.now();
      await assert.rejects(runtime.run(['hang'], { timeoutMs: 300 }), (/** @type {any} */ e) => e.code === 'CF_TIMEOUT');
      assert.ok(Date.now() - started < 10_000);
    } finally {
      await runtime.cleanup();
    }
  });

  it('bounds command output', async () => {
    const dir = await tempDir('cfrt-big-');
    const runtime = await prepareCfRuntime({
      approval: approvedRecord(),
      credentialStore: await storeFor(dir),
      directory: dir,
      supplyDirectory: SUPPLY,
      npmCli: await writeFakeNpm(dir),
    });
    try {
      await assert.rejects(runtime.run(['big']), (/** @type {any} */ e) => e.code === 'CF_OUTPUT_LIMIT');
    } finally {
      await runtime.cleanup();
    }
  });

  it('rejects non-string arguments', async () => {
    const dir = await tempDir('cfrt-args-');
    const runtime = await prepareCfRuntime({
      approval: approvedRecord(),
      credentialStore: await storeFor(dir),
      directory: dir,
      supplyDirectory: SUPPLY,
      npmCli: await writeFakeNpm(dir),
    });
    try {
      await assert.rejects(runtime.run(/** @type {any} */ (['env', 1])), (/** @type {any} */ e) => e.code === 'CF_ARGUMENT_INVALID');
    } finally {
      await runtime.cleanup();
    }
  });
});

/**
 * @param {string} name
 * @param {string | undefined} value
 */
function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

it('only validated official cf Device Flow fields cross the presentation boundary', async () => {
  const { parseDeviceFlowNotice } = await import('./cf-runtime.mjs');
  const text =
    'To authorize cf, please visit:\n\n  https://dash.cloudflare.com/oauth2/device\n\nand enter the code:\n\n  ABCD-EFGH\n\nYou have 4 minutes and 20 seconds to approve this request.\naccess_token=fixture-secret';
  assert.deepEqual(parseDeviceFlowNotice(text), {
    url: 'https://dash.cloudflare.com/oauth2/device',
    code: 'ABCD-EFGH',
    expires: '4 minutes and 20 seconds',
  });
  assert.equal(parseDeviceFlowNotice(text.replace('dash.cloudflare.com', 'dash.cloudflare.com.example.test')), null);
  assert.equal(parseDeviceFlowNotice(text.replace('/device', '/device?user_code=ABCD-EFGH')), null);
  assert.equal(parseDeviceFlowNotice(text.replace('ABCD-EFGH', 'ABCD\x1b[2JEFGH')), null);
});

describe('Device Flow notice that never arrives', () => {
  /** A child that writes the given chunks to stderr and then waits until it is killed. */
  const fakeSpawn = chunks => () => {
    const events = new EventEmitter();
    const child = Object.assign(events, {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => queueMicrotask(() => events.emit('close', null)),
    });
    queueMicrotask(() => {
      for (const chunk of chunks) child.stderr.emit('data', Buffer.from(chunk));
    });
    return child;
  };
  /** @param {import('node:test').TestContext} context @param {string[]} chunks */
  const stalls = async (context, chunks) => {
    const { runChild } = await import('./cf-runtime.mjs');
    const seen = [];
    const controller = new AbortController();
    const result = runChild({
      spawn: fakeSpawn(chunks),
      command: 'cf',
      args: [],
      cwd: '/',
      env: {},
      timeoutMs: 5000,
      signal: controller.signal,
      onDeviceCode: () => seen.push('device'),
      deviceWaitMs: 20,
      onDeviceStall: diagnosis => {
        seen.push(diagnosis);
        controller.abort();
      },
    });
    await Promise.resolve(); // fakeSpawn delivers all stderr chunks in its queued microtask.
    context.mock.timers.tick(19);
    assert.deepEqual(seen, []);
    context.mock.timers.tick(1);
    await result;
    return seen;
  };
  it('tells the operator when cf printed nothing, without waiting silently', async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    assert.deepEqual(await stalls(context, []), [{ kind: 'NO_OUTPUT', bytes: 0 }]);
  });
  it('distinguishes a rejected URL (host only; code and path are never reported)', async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const [diagnosis] = await stalls(context, [
      'To authorize cf, please visit:\n\n  https://login.example.test/device/secret-path\n\nand enter the code:\n\n  WXYZ-1234\n\nYou have 5 minutes to approve this request.\n',
    ]);
    assert.deepEqual(diagnosis, { kind: 'URL_REJECTED', bytes: diagnosis.bytes, host: 'login.example.test' });
    assert.doesNotMatch(JSON.stringify(diagnosis), /WXYZ|secret-path/u);
  });
  it('reports output without a notice and an unrecognized format, and stays silent once the notice is shown', async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal((await stalls(context, ['Starting OAuth login flow...\n']))[0].kind, 'NO_NOTICE');
    assert.equal(
      (
        await stalls(context, ['To authorize cf, please visit:\n\n  https://dash.cloudflare.com/oauth2/device\n\nenter code ABCD-EFGH\n'])
      )[0].kind,
      'TEXT_MISMATCH',
    );
    const { runChild } = await import('./cf-runtime.mjs');
    const seen = [];
    const controller = new AbortController();
    const done = runChild({
      spawn: fakeSpawn([
        'To authorize cf, please visit:\n\n  https://dash.cloudflare.com/oauth2/device\n\nand enter the code:\n\n  ABCD-EFGH\n\nYou have 5 minutes to approve this request.\n',
      ]),
      command: 'cf',
      args: [],
      cwd: '/',
      env: {},
      timeoutMs: 5000,
      signal: controller.signal,
      onDeviceCode: () => seen.push('device'),
      deviceWaitMs: 20,
      onDeviceStall: () => seen.push('stall'),
    });
    await Promise.resolve();
    assert.deepEqual(seen, ['device']);
    context.mock.timers.tick(80);
    controller.abort();
    await done;
    assert.deepEqual(seen, ['device']);
  });
});

describe('Device Flow field validation against the real cf output', () => {
  // Captured by running the pinned cf (1.0.0-rc.7) `auth login --device --no-browser` against a local authorization server
  // (WRANGLER_AUTH_DOMAIN) that returned the given user_code; the host was then replaced by the official one. cf prints the
  // code verbatim, including control characters, and writes the whole notice to stderr.
  const realCf = (code, expires = '5 minutes') =>
    `\u2022  Starting OAuth login flow...\nAttempting to login via OAuth Device Authorization Grant...\nTo authorize cf, please visit:\n\n  https://dash.cloudflare.com/oauth2/device\n\nand enter the code:\n\n  ${code}\n\nYou have ${expires} to approve this request.\n`;
  it('accepts every code cf printed in the captures, whatever the server alphabet', async () => {
    const { parseDeviceFlowNotice } = await import('./cf-runtime.mjs');
    for (const code of ['ABCD-EFGH', 'abcd-efgh', 'a1B2c3D4', 'ABCD EFGH', 'AB!CD#12']) {
      assert.deepEqual(
        parseDeviceFlowNotice(realCf(code)),
        { url: 'https://dash.cloudflare.com/oauth2/device', code, expires: '5 minutes' },
        code,
      );
    }
  });
  it('refuses a code that is not safe to print on a terminal (cf passes control characters through)', async () => {
    const { parseDeviceFlowNotice } = await import('./cf-runtime.mjs');
    for (const code of ['AB\x1b[2JCD', 'AB\x07CD', 'AB\u202eCD', 'A'.repeat(65), '\u00e9\u00e9\u00e9\u00e9'])
      assert.equal(parseDeviceFlowNotice(realCf(code)), null, JSON.stringify(code));
  });
  it('names the field that failed without reporting the code', async () => {
    const { diagnoseDeviceFlowOutput } = await import('./cf-runtime.mjs');
    const rejected = diagnoseDeviceFlowOutput(realCf('AB\x1b[2JCD'));
    assert.equal(rejected.kind, 'CODE_REJECTED');
    assert.match(rejected.detail, /制御文字/u);
    assert.doesNotMatch(JSON.stringify(rejected), /AB.*CD/u);
    assert.equal(diagnoseDeviceFlowOutput(realCf('ABCD-EFGH', '5 mins')).kind, 'EXPIRY_REJECTED');
    assert.equal(
      diagnoseDeviceFlowOutput('To authorize cf, please visit:\n\n  https://dash.cloudflare.com/oauth2/device\n').kind,
      'TEXT_MISMATCH',
    );
    assert.equal(diagnoseDeviceFlowOutput(realCf('ABCD-EFGH')).kind, 'FORMAT_UNRECOGNIZED');
  });
});
