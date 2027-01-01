import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { serviceInvocation } from '../host/base-runtime.mjs';
import { HostFailure } from '../host/common.mjs';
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
  assert.equal(invocation.file, '/usr/bin/sudo');
  assert.deepEqual(invocation.args.slice(0, 4), [
    '-n',
    '-H',
    '--preserve-env=XDG_CONFIG_HOME,XDG_DATA_HOME,XDG_STATE_HOME,XDG_RUNTIME_DIR,DBUS_SESSION_BUS_ADDRESS,PGPASSWORD,PG_STATE_PASSWORD',
    '-u',
  ]);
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
