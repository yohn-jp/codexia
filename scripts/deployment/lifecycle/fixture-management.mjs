import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureProcess, must } from './fixture-process.mjs';

const connector = 'codexia-cloudflared.service';
const overrideDir = `/run/systemd/system/${connector}.d`;
const override = `${overrideDir}/fixture.conf`;
const management = '/run/codexia-fixture-management.py';
const gate = '/usr/local/sbin/codexia-api-gate';
const sudoers = '/etc/sudoers.d/codexia-api-gate';
const appSocket = 'codexia-api.socket';
const appGate = 'codexia-api-gate.service';
const paths = [
  '/usr/bin/cloudflared',
  `/etc/systemd/system/${connector}`,
  overrideDir,
  management,
  `/usr/local/lib/systemd/system/${appSocket}`,
  `/usr/local/lib/systemd/system/${appGate}`,
  `/etc/systemd/system/${appSocket}`,
  `/etc/systemd/system/${appGate}`,
  `/etc/systemd/system/sockets.target.wants/${appSocket}`,
  gate,
  sudoers,
];
const connectorReady = 'http://127.0.0.1:2000/ready';
const sources = dirname(fileURLToPath(import.meta.url));

export function createManagementFixture({ run, env, repoRoot, tmp }) {
  const ownership = join(tmp, 'management-fixture.json');
  const sudo = (args, opts) => run('sudo', args, opts);
  const systemctl = (args, opts) => run('systemctl', args, opts);
  const mainPid = async () => Number((await systemctl(['show', '--property=MainPID', '--value', connector])).stdout.trim());
  const socketCheck = (extra = [], options) =>
    run('curl', ['--noproxy', '*', '--fail', '--silent', '--show-error', ...extra, '--max-time', '3', connectorReady], options);
  async function assertRunner() {
    assert.equal(env.GITHUB_ACTIONS, 'true');
    assert.equal((await run('lsb_release', ['-rs'])).stdout.trim(), '26.04');
  }
  async function start() {
    await assertRunner();
    for (const path of paths) {
      // This directory is unreadable to the runner. The root lookup detects
      // even dangling symlinks and does not turn a read failure into absence.
      const exists =
        path === sudoers
          ? Boolean(
              (
                await sudo([
                  '-n',
                  '/usr/bin/find',
                  dirname(path),
                  '-mindepth',
                  '1',
                  '-maxdepth',
                  '1',
                  '-name',
                  basename(path),
                  '-print',
                  '-quit',
                ])
              ).stdout,
            )
          : await lstat(path).then(
              () => true,
              error => {
                if (error.code === 'ENOENT') return false;
                throw error;
              },
            );
      assert.ok(!exists, `Refusing to replace pre-existing publication fixture input: ${path}`);
    }
    const download = join(tmp, 'cloudflared-download');
    await mkdir(download, { mode: 0o700 });
    await run('bash', [join(repoRoot, 'scripts/deployment/ssh/install-cloudflared.sh')], { env: { RUNNER_TEMP: download } });
    await writeFile(ownership, '{}\n', { flag: 'wx', mode: 0o600 });
    await sudo(['groupadd', '--system', '--force', 'codexia-ingress']);
    await sudo(['install', '-m', '0755', join(download, 'cloudflared'), '/usr/bin/cloudflared']);
    await sudo(['install', '-m', '0644', join(repoRoot, 'deploy/systemd', connector), '/etc/systemd/system/']);
    await sudo(['install', '-m', '0644', join(sources, 'management-ready.py'), management]);
    await sudo(['install', '-d', '-m', '0755', overrideDir]);
    await sudo(['tee', override], { input: `[Service]\nLoadCredential=\nExecStart=\nExecStart=/usr/bin/python3 ${management}\n` });
    await sudo(['systemctl', 'daemon-reload']);
    await sudo(['systemctl', 'start', connector]);
    const ready = await socketCheck(['--retry', '10', '--retry-connrefused', '--retry-delay', '1', '--retry-max-time', '15'], {
      allowFailure: true,
    });
    if (ready.code !== 0) {
      const diagnostic = await sudo(['journalctl', '-u', connector, '-n', '30', '--no-pager'], { allowFailure: true });
      process.stderr.write(diagnostic.stdout);
      must(ready, 'Disposable management listener readiness');
    }
    const pid = await mainPid();
    assert.ok(pid > 1);
    await writeFile(ownership, `${JSON.stringify({ pid })}\n`, { mode: 0o600 });
  }
  async function assertContinues() {
    const { pid } = JSON.parse(await readFile(ownership, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    await systemctl(['is-active', '--quiet', connector]);
    assert.equal(await mainPid(), pid, 'Management listener was restarted');
    await socketCheck();
  }
  async function verify(serviceUser) {
    await assertRunner();
    await assertContinues();
    assert.match(serviceUser, /^codexia(?:-[a-z0-9-]+)?$/u);
    const base = await systemctl(['show', '--property=Requires', '--property=After', '--value', connector]);
    assert.doesNotMatch(base.stdout, /codexia-(?:api|db)/u);
    const forbidden = await sudo(['-u', serviceUser, 'sudo', '-n', '/usr/bin/systemctl', 'show', connector], { allowFailure: true });
    assert.ok(Number.isInteger(forbidden.code) && forbidden.code !== 0, 'The runtime account gained unrestricted systemctl access');
    // TEMPORARY diagnostic: reveal which fixture sudo call exits 1.
    const gateRun = await sudo(['python3', join(sources, 'verify-publication-gate.py'), serviceUser], {
      timeoutMs: 35_000,
      allowFailure: true,
    });
    if (gateRun.code !== 0) {
      process.stderr.write(`DIAG gate exit=${gateRun.code}\nstderr:${gateRun.stderr}\n`);
      for (const [file, args] of [
        ['journalctl', ['-u', appGate, '-u', appSocket, '-n', '60', '--no-pager']],
        ['getfacl', ['-p', '/var/lib/codexia-origin']],
        ['systemctl', ['show', '-p', 'User,Group,SupplementaryGroups,DynamicUser,ActiveState,Result', appGate]],
      ])
        process.stderr.write(`DIAG ${file}\n${(await sudo([file, ...args], { allowFailure: true })).stdout}\n`);
    }
    process.stderr.write(`DIAG gate exit=${gateRun.code} signal=${gateRun.signal}\nstdout:${gateRun.stdout}\nstderr:${gateRun.stderr}\n`);
    must(gateRun, 'verify-publication-gate');
    await sudo(['systemctl', 'daemon-reload']);
    const masked = await sudo(['systemctl', 'start', appSocket], { allowFailure: true });
    assert.ok(Number.isInteger(masked.code) && masked.code !== 0, 'Closed socket started after systemd reload');
    assert.equal((await sudo(['-u', serviceUser, 'sudo', '-n', gate, 'status'])).stdout.trim(), 'closed');
    await assertContinues();
  }
  async function cleanup() {
    const owned = await access(ownership, constants.F_OK).then(
      () => true,
      error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (!owned) return;
    await assertRunner();
    await sudo(['systemctl', 'stop', appSocket, appGate, connector], { allowFailure: true });
    const results = [];
    for (const args of [
      ['rm', '-f', '--', ...paths.filter(file => file !== overrideDir), override],
      ['rmdir', overrideDir],
      ['systemctl', 'daemon-reload'],
    ]) {
      results.push(await sudo(args, { allowFailure: true }));
    }
    for (const result of results) must(result, 'Publication fixture cleanup');
  }
  return { start, assertContinues, verify, cleanup };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, repoRoot, tmp, serviceUser] = process.argv.slice(2);
  assert.ok(['start', 'assertContinues', 'verify', 'cleanup'].includes(action) && repoRoot && tmp, 'Invalid management fixture command');
  const env = process.env;
  const fixture = createManagementFixture({ ...createFixtureProcess(env), env, repoRoot, tmp });
  try {
    await fixture[action](serviceUser);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
