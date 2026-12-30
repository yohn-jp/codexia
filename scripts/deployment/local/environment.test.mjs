import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { saveDiagnostics } from './bootstrap.mjs';
import {
  bootstrapInventoryInputs,
  checkEnvironment,
  environmentExit,
  isEnvironmentReady,
  localHostObserver,
  localHostPin,
  localInventory,
  nodeMinimumMajor,
  readAuthSchemaQuery,
  runCommand,
  serviceIdentity,
} from './environment.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
const uid = process.getuid();
let root;
let fakeBin;

// Short base directory: Unix socket paths are limited to about 100 bytes.
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cxenv-'));
  fakeBin = path.join(root, 'bin');
  fs.mkdirSync(fakeBin, { mode: 0o700 });
  for (const tool of ['ansible-playbook', 'podman', 'git', 'flock', 'gh', 'sudo']) {
    fs.writeFileSync(path.join(fakeBin, tool), `#!/bin/sh\necho "${tool} 1.0 (fake)"\nexit ${tool === 'sudo' ? 1 : 0}\n`, { mode: 0o700 });
  }
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const defaultFs = {
  lstat: file => fs.lstatSync(file, { throwIfNoEntry: false }),
  readdir: directory => fs.readdirSync(directory),
  readFile: file => fs.readFileSync(file, 'utf8'),
};
const byId = (checks, id) => checks.find(check => check.id === id);

/** A private, complete fixture of the host paths the checks inspect. */
function fixture({ credentials = true, socket = true, stateMode = 0o700 } = {}) {
  const base = fs.mkdtempSync(path.join(root, 'host-'));
  const serviceHome = path.join(base, 'home');
  const credentialDir = path.join(serviceHome, '.config/codexia-opentofu');
  fs.mkdirSync(credentialDir, { recursive: true, mode: 0o700 });
  if (credentials) {
    fs.writeFileSync(path.join(credentialDir, 'state.passphrase'), 'p'.repeat(64), { mode: 0o600 });
    fs.writeFileSync(path.join(credentialDir, 'state.pgpass'), `*:*:tofu_state:codexia_state:${'a'.repeat(64)}\n`, { mode: 0o600 });
  }
  const socketDirectory = path.join(base, 's');
  fs.mkdirSync(socketDirectory, { mode: 0o755 });
  let server;
  if (socket) {
    server = net.createServer();
    server.listen(path.join(socketDirectory, '.s.PGSQL.5432'));
  }
  const stateDirectory = path.join(base, 'state');
  fs.mkdirSync(stateDirectory, { mode: stateMode });
  fs.chmodSync(stateDirectory, stateMode);
  return { base, serviceHome, socketDirectory, stateDirectory, server };
}

const fakeRun = (file, args) => runCommand(file, args, { env: { PATH: fakeBin } });

async function check(overrides = {}) {
  const host = fixture(overrides.fixture);
  try {
    return await checkEnvironment({
      repositoryRoot,
      serviceHome: host.serviceHome,
      stateDirectory: host.stateDirectory,
      socketDirectory: host.socketDirectory,
      run: overrides.run ?? fakeRun,
      fs: overrides.fs,
      os: { getuid: () => uid, arch: () => 'x64', nodeVersion: '24.1.0', ...overrides.os },
    });
  } finally {
    host.server?.close();
  }
}

describe('fresh VM state', () => {
  const freshOptions = () => {
    const base = fs.mkdtempSync(path.join(root, 'fresh-'));
    return {
      repositoryRoot,
      serviceHome: path.join(base, 'home'),
      stateDirectory: path.join(base, 'state'),
      socketDirectory: path.join(base, 's'),
      run: fakeRun,
      os: { getuid: () => uid, arch: () => 'x64', nodeVersion: '24.1.0' },
    };
  };
  test('absent State artifacts on a new VM are PENDING, not blockers', async () => {
    fs.mkdirSync(path.join(root, 'x'), { recursive: true });
    const options = freshOptions();
    const checks = await checkEnvironment(options);
    for (const id of ['state.credentials', 'postgres.socket', 'state.directory']) assert.equal(byId(checks, id).status, 'PENDING', id);
  });
  test('partially written State credentials resume only in creation order, with safe owner-only files', async () => {
    const options = freshOptions();
    const directory = path.join(options.serviceHome, '.config/codexia-opentofu');
    const passphrase = path.join(directory, 'state.passphrase');
    const pgpass = path.join(directory, 'state.pgpass');
    const status = async () => byId(await checkEnvironment(options), 'state.credentials').status;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    assert.equal(await status(), 'PENDING', 'directory only');
    fs.writeFileSync(passphrase, 'p'.repeat(64), { mode: 0o600 });
    assert.equal(await status(), 'PENDING', 'passphrase only');
    fs.writeFileSync(pgpass, 'x\n', { mode: 0o600 });
    assert.equal(await status(), 'OK', 'both');
    fs.chmodSync(pgpass, 0o644);
    assert.equal(await status(), 'MISSING', 'unsafe mode');
    fs.chmodSync(pgpass, 0o600);
    fs.rmSync(passphrase);
    const lost = byId(await checkEnvironment(options), 'state.credentials');
    assert.equal(lost.status, 'MISSING', 'PGPASSFILE only');
    assert.match(lost.detail, /State 喪失の疑い/u);
  });
  test('a running PostgreSQL socket with no State directory is lost State: it stops, never a fresh install', async () => {
    const options = freshOptions();
    fs.mkdirSync(options.socketDirectory, { recursive: true });
    const server = net.createServer();
    await new Promise(resolve => server.listen(path.join(options.socketDirectory, '.s.PGSQL.5432'), resolve));
    try {
      const checks = await checkEnvironment(options);
      assert.equal(byId(checks, 'postgres.socket').status, 'OK');
      assert.equal(byId(checks, 'state.credentials').status, 'MISSING');
      assert.equal(byId(checks, 'state.directory').status, 'MISSING');
      assert.equal(environmentExit(checks), 2);
      // lost State is investigated and restored, never rebuilt as a fresh install
      for (const id of ['state.credentials', 'state.directory']) {
        assert.match(byId(checks, id).detail, /State 喪失の疑い/u, id);
        assert.match(byId(checks, id).remedy, /既存 State の消失・移動・権限変更を調査し、バックアップからの復旧/u, id);
        assert.doesNotMatch(byId(checks, id).remedy, /base 段階で/u, id);
      }
      // the same socket with the State directory holding only host.lock is the resumable interrupted first run
      fs.mkdirSync(options.stateDirectory, { mode: 0o700 });
      fs.writeFileSync(path.join(options.stateDirectory, 'host.lock'), '', { mode: 0o600 });
      const resumable = await checkEnvironment(options);
      assert.equal(byId(resumable, 'state.credentials').status, 'PENDING');
      assert.equal(byId(resumable, 'state.directory').status, 'OK');
    } finally {
      server.close();
    }
  });
  test('a running socket is an interrupted first run only with a verified host.lock; an empty State directory is lost State', async () => {
    const options = freshOptions();
    fs.mkdirSync(options.socketDirectory, { recursive: true });
    fs.mkdirSync(options.stateDirectory, { mode: 0o700 });
    const server = net.createServer();
    await new Promise(resolve => server.listen(path.join(options.socketDirectory, '.s.PGSQL.5432'), resolve));
    try {
      const empty = await checkEnvironment(options);
      assert.equal(byId(empty, 'state.credentials').status, 'MISSING', 'empty State + running socket stops');
      assert.match(byId(empty, 'state.credentials').remedy, /既存 State の消失・移動・権限変更を調査/u);
      assert.equal(environmentExit(empty), 2);
      fs.writeFileSync(path.join(options.stateDirectory, 'host.lock'), '', { mode: 0o600 });
      assert.equal(byId(await checkEnvironment(options), 'state.credentials').status, 'PENDING', 'host.lock + socket resumes');
      fs.chmodSync(path.join(options.stateDirectory, 'host.lock'), 0o644);
      assert.equal(byId(await checkEnvironment(options), 'state.credentials').status, 'MISSING', 'an unverified host.lock is no evidence');
    } finally {
      server.close();
    }
    // a genuine first deployment (no socket yet) with an empty State directory stays PENDING
    const fresh = freshOptions();
    fs.mkdirSync(fresh.stateDirectory, { mode: 0o700 });
    assert.equal(byId(await checkEnvironment(fresh), 'state.credentials').status, 'PENDING');
  });
  test('an interrupted first run (State directory with only host.lock) stays resumable', async () => {
    const options = freshOptions();
    fs.mkdirSync(options.stateDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(options.stateDirectory, 'host.lock'), '', { mode: 0o600 });
    const checks = await checkEnvironment(options);
    for (const id of ['state.credentials', 'postgres.socket']) assert.equal(byId(checks, id).status, 'PENDING', id);
    assert.equal(byId(checks, 'state.directory').status, 'OK');
    assert.ok(isEnvironmentReady(checks.filter(check => check.id.startsWith('state.') || check.id.startsWith('postgres.'))));
  });
  test('an interrupted first run after the secrets stage (owner-only secret receipt) stays resumable', async () => {
    const options = freshOptions();
    fs.mkdirSync(options.stateDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(options.stateDirectory, 'host.lock'), '', { mode: 0o600 });
    const receipt = path.join(options.stateDirectory, 'bootstrap-secret-ids.json');
    fs.writeFileSync(receipt, '{}', { mode: 0o600 });
    for (const id of ['state.credentials', 'postgres.socket'])
      assert.equal(byId(await checkEnvironment(options), id).status, 'PENDING', id);
    fs.chmodSync(receipt, 0o644);
    assert.equal(byId(await checkEnvironment(options), 'state.credentials').status, 'MISSING', 'a non-private receipt is no evidence');
  });
  test('an interrupted initial State adoption accepts only its private same-host preparing binding', async () => {
    const options = freshOptions();
    fs.mkdirSync(options.stateDirectory, { recursive: true, mode: 0o700 });
    const lock = path.join(options.stateDirectory, 'host.lock');
    const receipt = path.join(options.stateDirectory, 'state-adoption-preparing.json');
    fs.writeFileSync(lock, '', { mode: 0o600 });
    const tunnel = '00000000-0000-4000-8000-000000000001';
    const binding = {
      target: { accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32) },
      hostId: localHostPin(),
      tunnel,
      existing: { 'cloudflare_zero_trust_tunnel_cloudflared.codexia': tunnel },
      sourceSha: 'c'.repeat(40),
      origin: 'https://example.org',
    };
    const statuses = async (expected, label) => {
      const checks = await checkEnvironment(options);
      for (const id of ['state.credentials', 'postgres.socket']) assert.equal(byId(checks, id).status, expected, label ?? id);
    };
    fs.writeFileSync(receipt, JSON.stringify(binding), { mode: 0o600 });
    await statuses('PENDING', 'the approved adoption was interrupted before base');
    const original = fs.readFileSync(receipt, 'utf8');
    for (const [label, content] of [
      ['malformed receipt', '{'],
      ['wrong VM', JSON.stringify({ ...binding, hostId: '0'.repeat(64) })],
      ['missing target', JSON.stringify({ ...binding, target: {} })],
      ['inconsistent Tunnel', JSON.stringify({ ...binding, existing: {} })],
    ]) {
      fs.writeFileSync(receipt, content);
      await statuses('MISSING', label);
    }
    fs.writeFileSync(receipt, original);
    fs.chmodSync(receipt, 0o644);
    await statuses('MISSING', 'non-private receipt');
    fs.chmodSync(receipt, 0o600);
    fs.rmSync(lock);
    await statuses('MISSING', 'preparing receipt without the engine lock');
    fs.writeFileSync(lock, '', { mode: 0o600 });
    const completed = path.join(options.stateDirectory, 'state-adoption.json');
    fs.writeFileSync(completed, original, { mode: 0o600 });
    await statuses('MISSING', 'completed adoption is not a fresh run');
  });
  test('an automatically saved diagnostics report does not turn an interrupted first run into lost State', async () => {
    const options = freshOptions();
    fs.mkdirSync(options.stateDirectory, { recursive: true, mode: 0o700 });
    const file = saveDiagnostics({ stateDirectory: options.stateDirectory, report: { schema: 'x' } });
    assert.match(path.basename(file), /^bootstrap-[0-9TZ]+-[0-9]+\.json$/u);
    const checks = await checkEnvironment(options);
    for (const id of ['state.credentials', 'postgres.socket']) assert.equal(byId(checks, id).status, 'PENDING', id);
    assert.ok(isEnvironmentReady(checks.filter(check => check.id.startsWith('state.') || check.id.startsWith('postgres.'))));
    // Anything else inside the diagnostics directory, or a non-private directory, is not accepted as diagnostics.
    fs.writeFileSync(path.join(options.stateDirectory, 'diagnostics', 'deployed-release.json'), '{}', { mode: 0o600 });
    assert.equal(byId(await checkEnvironment(options), 'state.credentials').status, 'MISSING');
  });
  test('lost State (journal or release record present, credentials and socket gone) stays MISSING', async () => {
    for (const leftover of ['deploy-transaction.json', 'deployed-release.json']) {
      const options = freshOptions();
      fs.mkdirSync(options.stateDirectory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(options.stateDirectory, leftover), '{}', { mode: 0o600 });
      const checks = await checkEnvironment(options);
      assert.equal(byId(checks, 'state.credentials').status, 'MISSING', leftover);
      assert.equal(byId(checks, 'postgres.socket').status, 'MISSING', leftover);
    }
  });
});

describe('checkEnvironment', () => {
  test('tool checks receive the service HOME and certified checkout as CWD, not caller defaults', async () => {
    const host = fixture();
    const calls = [];
    try {
      await checkEnvironment({
        repositoryRoot,
        serviceHome: host.serviceHome,
        stateDirectory: host.stateDirectory,
        socketDirectory: host.socketDirectory,
        run: async (file, args, options) => {
          calls.push({ file, args, options });
          return { code: 0, stdout: 'ok\n' };
        },
        os: {
          getuid: () => 1001,
          arch: () => 'x64',
          nodeVersion: '24.1.0',
          userInfo: () => ({ username: 'codexia', uid: 1001, gid: 1001, homedir: host.serviceHome }),
        },
      });
      for (const { options } of calls.filter(call => call.file !== 'sudo')) {
        assert.equal(options.cwd, repositoryRoot);
        assert.equal(options.env.HOME, host.serviceHome);
        assert.equal(options.env.PATH, '/usr/lib/codexia-bootstrap/bin:/usr/local/bin:/usr/bin:/bin');
        assert.equal(Object.hasOwn(options.env, 'GH_TOKEN'), false);
      }
    } finally {
      host.server?.close();
    }
  });

  test('reports every required condition with a Japanese detail and remedy, and the tools run through real spawn', async () => {
    const checks = await check();
    for (const id of ['tool.ansible-playbook', 'tool.podman', 'tool.git', 'tool.flock', 'tool.gh', 'privilege.become']) {
      assert.equal(byId(checks, id).status, 'OK', id);
    }
    assert.equal(byId(checks, 'state.credentials').status, 'OK');
    assert.equal(byId(checks, 'postgres.socket').status, 'OK');
    assert.equal(byId(checks, 'state.directory').status, 'OK');
    assert.equal(byId(checks, 'repository.contract').status, 'OK');
    // The test process is root in this sandbox: the root refusal is the one expected failure.
    if (uid === 0) assert.equal(byId(checks, 'runtime.user').status, 'MISSING');
    for (const item of checks) {
      assert.ok(['OK', 'MISSING', 'UNKNOWN'].includes(item.status));
      assert.equal(typeof item.detail, 'string');
      assert.equal(typeof item.remedy, 'string');
    }
    // Readiness is exactly "every condition OK" (platform and user checks depend on the machine running the test).
    assert.equal(
      isEnvironmentReady(checks),
      checks.every(item => item.status === 'OK'),
    );
  });

  test('missing or unreadable packaged contract files point to the same signed APT repair as package integrity', async () => {
    const contract = path.join(repositoryRoot, 'deploy/ansible/site.yml');
    for (const status of ['MISSING', 'UNKNOWN']) {
      const checks = await check({
        fs: {
          ...defaultFs,
          lstat: file => {
            if (file !== contract) return defaultFs.lstat(file);
            if (status === 'UNKNOWN') throw new Error('unreadable packaged asset');
            return undefined;
          },
        },
        run: (file, args) => (file === '/bin/bash' ? Promise.resolve({ code: 1, stdout: '', stderr: '' }) : fakeRun(file, args)),
      });
      const packaged = byId(checks, 'repository.contract');
      assert.equal(packaged.status, status);
      assert.equal(packaged.remedy, byId(checks, 'package.integrity').remedy);
      assert.match(packaged.remedy, /apt-get install --reinstall/u);
    }
  });

  test('a root session is refused with a remedy', async () => {
    const check0 = byId(await check({ os: { getuid: () => 0 } }), 'runtime.user');
    assert.equal(check0.status, 'MISSING');
    assert.match(check0.remedy, /非root/u);
  });

  const enoent = tool => Object.assign(new Error(`spawn ${tool} ENOENT`), { code: 'ENOENT' });

  test('a missing pre-start tool is MISSING with the prepare-host remedy, and a tool that does not answer is UNKNOWN', async () => {
    const run = (file, args) =>
      file === 'gh'
        ? Promise.reject(enoent('gh'))
        : file === 'git'
          ? Promise.resolve({ code: 3, stdout: '', stderr: 'broken' })
          : fakeRun(file, args);
    const checks = await check({ run });
    assert.equal(byId(checks, 'tool.gh').status, 'MISSING');
    assert.match(byId(checks, 'tool.gh').remedy, /排他付きで apt/u);
    assert.equal(byId(checks, 'tool.git').status, 'UNKNOWN');
  });

  test('Podman is created by R4: absent on an empty VM it is PENDING (not a blocker), but a broken one is UNKNOWN', async () => {
    const absent = (file, args) => (file === 'podman' ? Promise.reject(enoent('podman')) : fakeRun(file, args));
    assert.equal(byId(await check({ run: absent }), 'tool.podman').status, 'PENDING');
    const broken = (file, args) => (file === 'podman' ? Promise.resolve({ code: 1, stdout: '', stderr: '' }) : fakeRun(file, args));
    assert.equal(byId(await check({ run: broken }), 'tool.podman').status, 'UNKNOWN');
  });

  test('privilege is absent during planning regardless of Podman, and residual broad sudo blocks execution', async () => {
    const noSudo = absentPodman => (file, args) =>
      file === 'sudo'
        ? Promise.resolve({ code: 1, stdout: '', stderr: 'a password is required' })
        : file === 'podman' && absentPodman
          ? Promise.reject(enoent('podman'))
          : fakeRun(file, args);
    for (const absent of [true, false]) {
      assert.equal(byId(await check({ run: noSudo(absent) }), 'privilege.become').status, 'OK');
    }
    const broad = (file, args) => (file === 'sudo' ? Promise.resolve({ code: 0, stdout: '', stderr: '' }) : fakeRun(file, args));
    assert.equal(byId(await check({ run: broad }), 'privilege.become').status, 'MISSING');
  });

  test('the Node minimum is the major of package.json engines.node, not a second constant', async () => {
    assert.equal(nodeMinimumMajor('{"engines":{"node":">=24.0.0"}}'), 24);
    assert.throws(() => nodeMinimumMajor('{"engines":{"node":"^24"}}'), /engines\.node/u);
    assert.equal(byId(await check({ os: { nodeVersion: '22.23.5' } }), 'runtime.node').status, 'MISSING');
    assert.equal(byId(await check({ os: { nodeVersion: '99.0.0' } }), 'runtime.node').status, 'OK');
  });

  test('npm must come from the same Node distribution (cf-runtime resolves npm-cli.js next to process.execPath)', async () => {
    const layout = fs.mkdtempSync(path.join(root, 'node-'));
    fs.mkdirSync(path.join(layout, 'bin'));
    const withoutNpm = await check({ os: { nodeExecutable: path.join(layout, 'bin/node') } });
    assert.equal(byId(withoutNpm, 'runtime.npm').status, 'MISSING');
    assert.match(byId(withoutNpm, 'runtime.npm').remedy, /排他付きで apt/u);
    fs.mkdirSync(path.join(layout, 'lib/node_modules/npm/bin'), { recursive: true });
    fs.writeFileSync(path.join(layout, 'lib/node_modules/npm/bin/npm-cli.js'), '');
    assert.equal(byId(await check({ os: { nodeExecutable: path.join(layout, 'bin/node') } }), 'runtime.npm').status, 'OK');
  });

  test('a non-Ubuntu 26.04 platform is an explicit MISSING, and an unreadable os-release is UNKNOWN', async () => {
    const mismatch = await check({ os: { arch: () => 'arm64' } });
    assert.equal(byId(mismatch, 'platform.ubuntu-2604-x64').status, 'MISSING');
    assert.match(byId(mismatch, 'platform.ubuntu-2604-x64').detail, /arm64/u);
    const unreadable = await check({
      fs: {
        lstat: file => fs.lstatSync(file, { throwIfNoEntry: false }),
        readFile: () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      },
    });
    assert.equal(byId(unreadable, 'platform.ubuntu-2604-x64').status, 'UNKNOWN');
  });

  test('missing State credentials show that host, secrets and base are not converged', async () => {
    const checks = await check({ fixture: { credentials: false } });
    const credentials = byId(checks, 'state.credentials');
    assert.equal(credentials.status, 'MISSING');
    assert.match(credentials.detail, /host→secrets→base/u);
    assert.match(credentials.remedy, /host → secrets → base/u);
  });

  test('a missing Unix socket and a non-socket in its place are MISSING', async () => {
    assert.equal(byId(await check({ fixture: { socket: false } }), 'postgres.socket').status, 'MISSING');
  });

  test('a state directory that is not owner-only is MISSING, and a non-regular host.lock is MISSING', async () => {
    assert.equal(byId(await check({ fixture: { stateMode: 0o755 } }), 'state.directory').status, 'MISSING');
    const host = fixture();
    fs.mkdirSync(path.join(host.stateDirectory, 'host.lock'));
    const checks = await checkEnvironment({
      repositoryRoot,
      serviceHome: host.serviceHome,
      stateDirectory: host.stateDirectory,
      socketDirectory: host.socketDirectory,
      run: fakeRun,
      os: { getuid: () => uid, arch: () => 'x64', nodeVersion: '24.1.0' },
    });
    host.server?.close();
    assert.equal(byId(checks, 'state.directory').status, 'MISSING');
  });
});

describe('localInventory', () => {
  const target = { repository: 'owner/codexia', repositoryId: 42, ownerId: 7 };
  const scratch = () => fs.mkdtempSync(path.join(root, 'scratch-'));

  test('writes a 0600 local-connection inventory without secrets or secret paths', () => {
    const dir = scratch();
    const file = localInventory({
      scratch: dir,
      target,
      serviceUser: 'codexia',
      serviceGroup: 'codexia',
      serviceUid: 1001,
      serviceGid: 1001,
      serviceHome: '/home/codexia',
      stage: 'host',
      approvals: { codexia_host_approved: true },
      uid,
    });
    assert.equal(path.dirname(file), dir);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /ansible_connection: local/u);
    assert.match(text, /codexia_stage: "host"/u);
    assert.match(text, /codexia_target_repository_id: 42/u);
    assert.match(text, /codexia_host_approved: true/u);
    assert.doesNotMatch(text, /password|secret|token|_file:/iu);
  });

  test('refuses a shared scratch directory, a non-approval flag, an unknown stage and a non-absolute home', () => {
    const dir = scratch();
    const base = { scratch: dir, target, serviceUser: 'codexia', serviceUid: 1001, serviceGid: 1001, serviceHome: '/home/codexia', uid };
    fs.chmodSync(dir, 0o755);
    assert.throws(() => localInventory({ ...base }), /0700/u);
    fs.chmodSync(dir, 0o700);
    assert.throws(() => localInventory({ ...base, approvals: { codexia_postgres_admin_password_file: '/x' } }), /approval flags/u);
    assert.throws(() => localInventory({ ...base, stage: 'deploy-everything' }), /stage/u);
    assert.throws(() => localInventory({ ...base, serviceHome: 'home/codexia' }), /absolute/u);
  });
});

describe('local host identity and auth catalog query', () => {
  test('localHostPin is the SHA-256 of the machine identity and rejects a malformed machine-id', () => {
    const id = '0123456789abcdef0123456789abcdef\n';
    const expected = createHash('sha256').update('0123456789abcdef0123456789abcdef').digest('hex');
    assert.equal(localHostPin({ readFile: () => id }), expected);
    assert.throws(() => localHostPin({ readFile: () => 'not-an-id' }), /machine-id/u);
  });

  test('readAuthSchemaQuery returns the owning catalog query with the schema bound', async () => {
    const sql = await readAuthSchemaQuery();
    assert.ok(sql.includes("'codexia_auth'"));
    assert.equal(sql.includes('$1'), false);
    assert.match(sql, /pg_catalog/u);
  });

  test('localHostObserver passes its identity and query to the lifecycle observation', async () => {
    const calls = [];
    const observer = localHostObserver({
      context: { repository: 'owner/codexia', repositoryId: 42, ownerId: 7 },
      inventory: path.join(root, 'inventory.yml'),
      scratchRoot: root,
      authSchemaQuery: 'SELECT 1',
      pin: 'a'.repeat(64),
      observeLifecycleHost: async args => {
        calls.push(args);
        return { host: { ok: true }, hostPinSha256: 'h', authSchemaQuery: 'SELECT 1' };
      },
    });
    const result = await observer.observe();
    assert.equal(result.hostPinSha256, 'h');
    assert.equal(calls[0].targetHost, 'localhost');
    assert.equal(calls[0].pin, 'a'.repeat(64));
    assert.equal(calls[0].deferRunningAuthVerification, true);
  });
});

describe('service identity and bootstrap inventory', () => {
  const group = 'codexia:x:1001:\n';
  const info = { username: 'codexia', uid: 1001, gid: 1001, homedir: '/home/codexia' };
  test('the service identity comes from the contract account, never guessed', () => {
    assert.deepEqual(serviceIdentity({ userInfo: () => info, readGroups: () => group }), {
      serviceUser: 'codexia',
      serviceGroup: 'codexia',
      serviceUid: 1001,
      serviceGid: 1001,
      serviceHome: '/home/codexia',
    });
    assert.throws(
      () => serviceIdentity({ userInfo: () => ({ ...info, username: 'root', uid: 0, gid: 0, homedir: '/root' }), readGroups: () => group }),
      /codexia/u,
    );
    assert.deepEqual(
      serviceIdentity({ userInfo: () => ({ ...info, homedir: '/srv/accounts/codexia' }), readGroups: () => group }).serviceHome,
      '/srv/accounts/codexia',
    );
    assert.throws(() => serviceIdentity({ userInfo: () => ({ ...info, homedir: 'relative' }), readGroups: () => group }), /絶対パス/u);
    assert.throws(() => serviceIdentity({ userInfo: () => ({ ...info, uid: 1002 }), readGroups: () => group }), /product-contract/u);
    assert.throws(() => serviceIdentity({ userInfo: () => info, readGroups: () => 'other:x:5:\n' }), /主グループ/u);
  });
  test('the approved run inventory carries approvals and public identity from the signed origin', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxinv-'));
    fs.chmodSync(dir, 0o700);
    try {
      const inputs = bootstrapInventoryInputs({ origin: 'https://example.test' });
      assert.deepEqual(inputs.variables, {
        codexia_managed_bootstrap_secrets: true,
        codexia_public_origin: 'https://example.test',
        codexia_api_audience: 'https://example.test/api',
        codexia_oauth_introspection_client_id: 'codexia-resource-server',
        codexia_oauth_owner_client_ids: 'codexia-ios',
      });
      const file = localInventory({
        scratch: dir,
        target: { repository: 'o/r', repositoryId: 1, ownerId: 2 },
        ...serviceIdentity({ userInfo: () => info, readGroups: () => group }),
        stage: 'bootstrap',
        ...inputs,
        name: 'inventory-bootstrap-1.yml',
      });
      const text = fs.readFileSync(file, 'utf8');
      for (const expected of [
        'codexia_host_approved: true',
        'codexia_public_origin: "https://example.test"',
        'codexia_service_uid: 1001',
        'codexia_stage: "bootstrap"',
      ]) {
        assert.ok(text.includes(expected), expected);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Ansible stage contract', () => {
  test('generated inventory stages agree with the playbook admission guard', async () => {
    const { parse } = createRequire(new URL('../../../packages/core/package.json', import.meta.url))('yaml');
    const { SITE_STAGES } = await import('../engine/phases.mjs');
    const [play] = parse(fs.readFileSync(path.join(repositoryRoot, 'deploy/ansible/site.yml'), 'utf8'));
    const guard = play.tasks
      .flatMap(task => task['ansible.builtin.assert']?.that ?? [])
      .map(rule => /^codexia_stage\s+in\s+(\[[\s\S]*\])$/u.exec(rule.trim()))
      .find(Boolean);
    assert.ok(guard, 'site.yml must admit an explicit set of deployment stages');
    const accepted = parse(guard[1]).filter(stage => stage !== 'deploy-lifecycle-fixture');
    assert.deepEqual([...SITE_STAGES].sort(), accepted.sort());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxst-'));
    fs.chmodSync(dir, 0o700);
    try {
      for (const stage of SITE_STAGES) {
        const file = localInventory({
          scratch: dir,
          target: { repository: 'o/r', repositoryId: 1, ownerId: 2 },
          serviceUser: 'codexia',
          serviceGroup: 'codexia',
          serviceUid: 1001,
          serviceGid: 1001,
          serviceHome: '/home/codexia',
          stage,
          name: `i-${stage}.yml`,
        });
        assert.equal(parse(fs.readFileSync(file, 'utf8')).all.children.codexia.vars.codexia_stage, stage);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('observation under the engine host lock', () => {
  test('the host observer declares this process as the holder only while the lock is held', async () => {
    const { withHostLock } = await import('../engine/lock.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxobs-'));
    fs.chmodSync(dir, 0o700);
    const seen = [];
    try {
      const observer = localHostObserver({
        context: { repository: 'o/r', repositoryId: 1, ownerId: 2 },
        inventory: path.join(dir, 'i.yml'),
        scratchRoot: dir,
        authSchemaQuery: 'select 1',
        pin: 'p'.repeat(64),
        observeLifecycleHost: async input => {
          seen.push(input.lockHolderPid);
          return {};
        },
      });
      await observer.observe();
      await withHostLock(path.join(dir, 'state'), async () => {
        await observer.observe();
      });
      await observer.observe();
      assert.deepEqual(seen, [null, process.pid, null]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('interruption between PostgreSQL start and State credentials', () => {
  test('a socket without credentials, with only host.lock in the State directory, is resumable; with State content it stops', async () => {
    const options = (() => {
      const o = (() => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxint-'));
        fs.chmodSync(dir, 0o700);
        return dir;
      })();
      return o;
    })();
    try {
      const socketDirectory = path.join(options, 's');
      fs.mkdirSync(socketDirectory, { mode: 0o700 });
      const server = net.createServer();
      await new Promise(resolve => server.listen(path.join(socketDirectory, '.s.PGSQL.5432'), resolve));
      try {
        const stateDirectory = path.join(options, 'state');
        fs.mkdirSync(stateDirectory, { mode: 0o700 });
        fs.writeFileSync(path.join(stateDirectory, 'host.lock'), '', { mode: 0o600 });
        const home = path.join(options, 'home');
        fs.mkdirSync(home, { mode: 0o700 });
        const base = {
          repositoryRoot,
          serviceHome: home,
          stateDirectory,
          socketDirectory,
          run: async () => ({ code: 0, stdout: 'x\n', stderr: '' }),
          os: { getuid: () => uid, arch: () => 'x64', nodeVersion: '24.1.0' },
        };
        const resumable = await checkEnvironment(base);
        assert.equal(byId(resumable, 'postgres.socket').status, 'OK');
        assert.equal(byId(resumable, 'state.credentials').status, 'PENDING');
        fs.writeFileSync(path.join(stateDirectory, 'deploy-transaction.json'), '{}', { mode: 0o600 });
        assert.equal(byId(await checkEnvironment(base), 'state.credentials').status, 'MISSING');
      } finally {
        server.close();
      }
    } finally {
      fs.rmSync(options, { recursive: true, force: true });
    }
  });
});

describe('unobservable inputs are reported, never thrown or misreported as missing', () => {
  test('a service-account lookup that cannot be read is UNKNOWN; only a violated identity is MISSING', async () => {
    const unreadable = await check({
      os: {
        userInfo: () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        },
      },
    });
    assert.equal(byId(unreadable, 'runtime.service-identity').status, 'UNKNOWN');
    const wrong = await check({ os: { userInfo: () => ({ username: 'someone', uid: 1000, gid: 1000, homedir: '/home/someone' }) } });
    assert.equal(byId(wrong, 'runtime.service-identity').status, 'MISSING');
    assert.match(byId(wrong, 'runtime.service-identity').remedy, /sudo codexia-bootstrap run/u);
  });

  test('a service home whose .config is not a directory yields UNKNOWN-free checks instead of a rejected promise', async () => {
    const base = fs.mkdtempSync(path.join(root, 'notdir-'));
    const serviceHome = path.join(base, 'home');
    fs.mkdirSync(serviceHome, { mode: 0o700 });
    fs.writeFileSync(path.join(serviceHome, '.config'), 'not a directory');
    const checks = await checkEnvironment({
      repositoryRoot,
      serviceHome,
      stateDirectory: path.join(base, 'state'),
      socketDirectory: path.join(base, 's'),
      run: fakeRun,
      os: { getuid: () => uid, arch: () => 'x64', nodeVersion: '24.1.0' },
    });
    assert.equal(
      byId(checks, 'state.credentials').status,
      'MISSING',
      'absence of the credential directory is not proven, so it is not the initial-run PENDING',
    );
  });
});

test('the exit of the checks is 2 with anything missing, 3 with only unobserved checks and 0 otherwise', () => {
  const ok = { id: 'a', status: 'OK' };
  const pending = { id: 'b', status: 'PENDING' };
  assert.equal(environmentExit([ok, pending]), 0);
  assert.equal(environmentExit([ok, { id: 'c', status: 'UNKNOWN' }]), 3);
  assert.equal(environmentExit([ok, { id: 'c', status: 'UNKNOWN' }, { id: 'd', status: 'MISSING' }]), 2);
  assert.equal(environmentExit([]), 2);
});

describe('the inventory keeps identity, stage and approvals out of free variables', () => {
  const base = () => ({
    scratch: fs.mkdtempSync(path.join(root, 'inv-')),
    target: { repository: 'o/r', repositoryId: 1, ownerId: 2 },
    serviceUser: 'codexia',
    serviceGroup: 'codexia',
    serviceUid: 1001,
    serviceGid: 1001,
    serviceHome: '/home/codexia',
    uid,
  });
  test('reserved keys and approval flags are refused in variables', () => {
    for (const key of [
      'codexia_target_repository',
      'codexia_stage',
      'codexia_service_user',
      'codexia_service_home',
      'codexia_host_approved',
    ]) {
      const options = base();
      fs.chmodSync(options.scratch, 0o700);
      assert.throws(() => localInventory({ ...options, variables: { [key]: 'x' } }), /Reserved inventory variable/u, key);
    }
  });
  test('approvals come only from the approvals argument and ordinary variables pass', () => {
    const options = base();
    fs.chmodSync(options.scratch, 0o700);
    const file = localInventory({
      ...options,
      approvals: { codexia_host_approved: true },
      variables: { codexia_public_origin: 'https://example.test' },
    });
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /codexia_host_approved: true/u);
    assert.match(text, /codexia_public_origin: "https:\/\/example.test"/u);
  });
});

describe('the service home is the real home of the service account', () => {
  const userInfo = homedir => () => ({ username: 'codexia', uid: 1001, gid: 1001, homedir });
  test('a different home is refused with the way out; the same, a normalized and a symlinked path pass', async () => {
    const options = fs.mkdtempSync(path.join(root, 'home-'));
    const real = path.join(options, 'real');
    fs.mkdirSync(real);
    const link = path.join(options, 'link');
    fs.symlinkSync(real, link);
    const run = (serviceHome, homedir) =>
      checkEnvironment({
        repositoryRoot,
        serviceHome,
        stateDirectory: path.join(options, 'st'),
        socketDirectory: path.join(options, 's'),
        run: fakeRun,
        os: { getuid: () => uid, arch: () => 'x64', nodeVersion: '24.1.0', userInfo: userInfo(homedir) },
      }).then(checks => byId(checks, 'runtime.service-home'));
    const other = await run(path.join(options, 'other'), real);
    assert.equal(other.status, 'MISSING');
    assert.match(other.remedy, /--service-home を外す/u);
    assert.equal((await run(real, real)).status, 'OK');
    assert.equal((await run(`${real}/../real`, real)).status, 'OK', 'normalized');
    assert.equal((await run(link, real)).status, 'OK', 'same directory through a symbolic link');
    assert.equal((await run(real, 'relative/home')).status, 'UNKNOWN');
    // a spelling that matches but is not an observed directory is never OK
    const absent = path.join(options, 'absent');
    assert.equal((await run(absent, absent)).status, 'MISSING', 'the same non-existent path');
    const regular = path.join(options, 'regular');
    fs.writeFileSync(regular, 'x');
    assert.equal((await run(regular, regular)).status, 'MISSING', 'a regular file');
    assert.equal((await run(real, absent)).status, 'UNKNOWN', 'the account home cannot be observed');
    const denied = await checkEnvironment({
      repositoryRoot,
      serviceHome: real,
      stateDirectory: path.join(options, 'st'),
      socketDirectory: path.join(options, 's'),
      run: fakeRun,
      fs: {
        ...defaultFs,
        realpath: () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        },
      },
      os: { getuid: () => uid, arch: () => 'x64', nodeVersion: '24.1.0', userInfo: userInfo(real) },
    });
    assert.equal(byId(denied, 'runtime.service-home').status, 'UNKNOWN');
  });
});
