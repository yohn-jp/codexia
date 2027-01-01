import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { serviceInvocation } from '../host/base-runtime.mjs';
import { HostFailure } from '../host/common.mjs';
import { observeHost } from '../host/observe.mjs';
import { HOST_PROGRAM_FILES, HostProgramFailure, remoteCommand, runHostProgram } from './host-program.mjs';

test('rootless host commands preserve only their fixed service environment and keep credentials out of argv', () => {
  const password = 'a'.repeat(64);
  const invocation = serviceInvocation(
    { name: 'codexia', home: '/home/codexia', uid: 901, gid: 901 },
    '/usr/bin/psql',
    ['-U', 'codexia_admin'],
    {
      PGPASSWORD: password,
      PG_STATE_PASSWORD: 'b'.repeat(64),
    },
  );
  assert.equal(invocation.file, '/usr/bin/setpriv');
  assert.deepEqual(invocation.args.slice(0, 4), ['--reuid=901', '--regid=901', '--init-groups', '--']);
  assert.ok(!invocation.args.some(value => value.includes(password)));
  assert.equal(invocation.env.PGPASSWORD, password);
  assert.equal(invocation.env.HOME, '/home/codexia');
  assert.throws(
    () => serviceInvocation({ name: 'codexia', home: '/home/codexia', uid: 901 }, 'psql', [], { CLOUDFLARE_API_TOKEN: 'secret' }),
    HostFailure,
  );
});

test('the staged files alone run the target program and report only its authored failure', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-program-files-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of HOST_PROGRAM_FILES) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    copyFileSync(new URL(`../../../${file}`, import.meta.url), path.join(directory, file));
  }
  const result = spawnSync(process.execPath, [path.join(directory, 'scripts/deployment/host/main.mjs'), 'unknown'], {
    input: '{}',
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, 'CODEXIA_FAILURE {"message":"Unknown host operation"}\n');
  assert.equal(result.stdout, '');
});

test('a refused local deployment surfaces the fixed message of the target program', async () => {
  await assert.rejects(runHostProgram({ operation: 'deploy', request: { variables: {} } }), error => {
    assert.ok(error instanceof HostProgramFailure);
    assert.equal(error.code, 'HOST_OPERATION_FAILED');
    assert.equal(error.diagnostic.changed, 'UNKNOWN');
    return /Host stage deploy failed: (Deployment requires|The disposable)/u.test(error.message);
  });
});

test('remote connections run only the fixed entry, with no request data on the command line', async t => {
  const ssh = await remoteCommand({ connection: { kind: 'ssh', config: '/pinned', host: 'codexia-target' }, operation: 'observe' });
  assert.deepEqual(ssh.args.slice(0, 3), ['-F', '/pinned', 'codexia-target']);
  assert.match(ssh.args[3], /host\/main\.mjs" observe < "\$d\/request\.json"/u);
  assert.match(ssh.args[3], /umask 077/u);
  assert.doesNotMatch(ssh.args[3], /chmod 0755/u);
  await assert.rejects(remoteCommand({ connection: { kind: 'telnet' }, operation: 'observe' }), /Unknown host connection/u);
  for (const operation of ['configure-host', 'base-runtime', 'connector'])
    await assert.rejects(remoteCommand({ connection: { kind: 'ssh', config: '/pinned', host: 'codexia-target' }, operation }));
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-host-diagnostic-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'ssh');
  const invoke = async reason => {
    writeFileSync(
      executable,
      `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' 'CODEXIA_FAILURE ${JSON.stringify({ message: 'Pinned Aqua unavailable', reason })}' >&2\nexit 1\n`,
      { mode: 0o700 },
    );
    await assert.rejects(
      runHostProgram({
        operation: 'backup-runtime',
        request: {},
        connection: { kind: 'ssh', config: '/pinned', host: 'codexia-target' },
        env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
      }),
      error => {
        assert.equal(error.code, 'HOST_OPERATION_FAILED');
        assert.equal(error.diagnostic.hostReason, reason === 'VERSION_EXECUTION_FAILED' ? reason : undefined);
        return true;
      },
    );
  };
  await invoke('VERSION_EXECUTION_FAILED');
  await invoke('UNRECOGNIZED_REASON');
});

test('the whole host observation holds one read lease without downgrading a caller or creating a missing lock', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'codexia-observe-lease-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, '.local/state/codexia-deploy');
  const file = path.join(state, 'host.lock');
  const uid = process.getuid();
  const request = { target: { repository: 'yohn-jp/codexia', repositoryId: 401, ownerId: 502 }, authSchemaQuery: 'SELECT 1' };
  const probes = [];
  const exclusive = () => spawnSync('flock', ['--exclusive', '--nonblock', '-E', '75', file, 'true']).status;
  let expected = 75;
  let createDuringObservation = false;
  const probe = () => {
    if (expected === null) {
      assert.equal(existsSync(file), false);
    } else {
      probes.push(exclusive());
    }
  };
  const system = {
    user: { username: 'codexia', uid, homedir: home },
    arch: 'x64',
    osRelease: async () => 'ID=ubuntu\nVERSION_ID=26.04',
    exists: async () => true,
    stat: async () => {
      probe();
      return { isDirectory: () => true };
    },
    onPath: async () => true,
    environment: { PATH: process.env.PATH },
    verifyDatabase() {
      probe();
    },
    async execute(command, args) {
      if (command === 'getent') return { code: 0, stdout: `codexia:x:${uid}:${uid}::${home}:/bin/bash` };
      if (command === '/usr/bin/python3' && args[0] === '-I') {
        const result = spawnSync(command, args);
        assert.equal(result.status, 0);
        return { code: 0, stdout: '' };
      }
      probe();
      if (command === 'loginctl') return { code: 0, stdout: 'yes' };
      if (args[0] === 'info') return { code: 0, stdout: 'true' };
      if (args[1] === 'exists') return { code: 0, stdout: '' };
      if (args[1] === 'inspect') return { code: 0, stdout: home };
      if (args[0] === 'unshare') return { code: 0, stdout: '{"state":"initialized"}' };
      if (command === '/bin/bash') return { code: 0, stdout: '{}' };
      if (command === '/usr/bin/python3') {
        if (createDuringObservation) writeFileSync(file, '', { mode: 0o600 });
        return { code: 0, stdout: '{"H":"ready"}' };
      }
      assert.fail('Unexpected observer command');
    },
  };
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(file, '', { mode: 0o600 });
  assert.deepEqual(await observeHost(request, system), { H: 'ready' });
  assert.ok(probes.length >= 8 && probes.every(code => code === expected));
  assert.equal(exclusive(), 0);

  // The existing exclusive holder must stay exclusive; the shared read lease cannot downgrade it.
  const fd = openSync(file, 'r+');
  try {
    assert.equal(
      spawnSync('flock', ['--exclusive', '--nonblock', '9'], {
        stdio: ['ignore', 'ignore', 'pipe', ...Array(6).fill('ignore'), fd],
      }).status,
      0,
    );
    probes.length = 0;
    await observeHost({ ...request, lockHolderPid: process.pid }, system);
    assert.ok(probes.length >= 8 && probes.every(code => code === expected));
    assert.equal(spawnSync('flock', ['--shared', '--nonblock', '-E', '75', file, 'true']).status, 75);
  } finally {
    closeSync(fd);
  }

  rmSync(file);
  expected = null;
  await observeHost(request, system);
  assert.equal(existsSync(file), false);
  createDuringObservation = true;
  await assert.rejects(observeHost(request, system));
  assert.equal(existsSync(file), true);
});
