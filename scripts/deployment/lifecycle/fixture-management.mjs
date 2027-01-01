import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAquaBootstrap } from '../../shared/aqua.mjs';
import { createFixtureProcess, must } from './fixture-process.mjs';

const connector = 'codexia-cloudflared.service';
const overrideDir = `/run/systemd/system/${connector}.d`;
const override = `${overrideDir}/fixture.conf`;
const management = '/run/codexia-fixture-management.py';
const gate = '/usr/local/sbin/codexia-api-gate';
const sudoers = '/etc/sudoers.d/codexia-api-gate';
const connectorCache = '/var/lib/codexia-aqua';
const bootstrapPackage = '/usr/lib/codexia-bootstrap';
const appSocket = 'codexia-api.socket';
const appGate = 'codexia-api-gate.service';
const paths = [
  '/usr/bin/cloudflared',
  connectorCache,
  bootstrapPackage,
  `/etc/systemd/system/${connector}`,
  `/etc/systemd/system/multi-user.target.wants/${connector}`,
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
    assert.ok(['base-integration', 'push-app-lifecycle'].includes(env.CODEXIA_DISPOSABLE_HOST));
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
    // Exercise the same root-owned, fixed aqua path as the signed Bootstrap package. Acquire it once per fixture.
    const aqua = await prepareAquaBootstrap(join(tmp, 'aqua'));
    await writeFile(ownership, '{}\n', { flag: 'wx', mode: 0o600 });
    await sudo(['install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', bootstrapPackage, join(bootstrapPackage, 'bin')]);
    await sudo(['install', '-o', 'root', '-g', 'root', '-m', '0755', aqua, join(bootstrapPackage, 'bin/aqua')]);
    await sudo(['groupadd', '--system', '--force', 'codexia-ingress']);
    await sudo(['install', '-m', '0644', join(sources, 'management-ready.py'), management]);
    await sudo(['install', '-d', '-m', '0755', overrideDir]);
    await sudo(['tee', override], { input: `[Service]\nLoadCredential=\nExecStart=\nExecStart=/usr/bin/python3 ${management}\n` });
    const installed = await sudo(
      [
        process.execPath,
        '--input-type=module',
        '-e',
        `import { installConnector } from ${JSON.stringify(join(repoRoot, 'scripts/deployment/host/configure.mjs'))}; const parts=[];for await(const part of process.stdin)parts.push(part); await installConnector(JSON.parse(Buffer.concat(parts)));`,
      ],
      {
        input: JSON.stringify({ token: randomUUID() }),
        allowFailure: true,
      },
    );
    if (installed.code !== 0 || installed.signal || installed.error) {
      const detail = installed.stderr.trim().split(/\r?\n/u).slice(-12).join('\n');
      process.stderr.write(`${detail || installed.signal || installed.error?.code || installed.code}\n`);
    }
    must(installed, 'native connector installation');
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
    await sudo(['python3', join(sources, 'verify-publication-gate.py'), serviceUser], { timeoutMs: 35_000 });
    await sudo(['systemctl', 'daemon-reload']);
    const masked = await sudo(['systemctl', 'start', appSocket], { allowFailure: true });
    assert.ok(Number.isInteger(masked.code) && masked.code !== 0, 'Closed socket started after systemd reload');
    assert.equal((await sudo(['-u', serviceUser, 'sudo', '-n', gate, 'status'])).stdout.trim(), 'closed');
    await assertContinues();
  }
  async function removeFixtureAqua() {
    await assertRunner();
    await access(ownership, constants.F_OK);
    const binaryDirectory = join(bootstrapPackage, 'bin');
    const binary = join(binaryDirectory, 'aqua');
    const directories = [];
    for (const directory of [bootstrapPackage, binaryDirectory]) {
      const info = await lstat(directory).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!info) break;
      assert.ok(info.isDirectory() && info.uid === 0 && info.gid === 0 && (info.mode & 0o022) === 0);
      directories.push(directory);
    }
    if (directories.length === 2) {
      const metadata = await lstat(binary).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (metadata) {
        assert.ok(metadata.isFile() && metadata.uid === 0 && metadata.gid === 0 && (metadata.mode & 0o777) === 0o755);
        await sudo(['rm', '--', binary]);
      }
    }
    for (const directory of directories.reverse()) await sudo(['rmdir', '--', directory]);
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
    await removeFixtureAqua();
    const results = [];
    for (const args of [
      ['rm', '-f', '--', ...paths.filter(file => file !== overrideDir && file !== connectorCache && file !== bootstrapPackage), override],
      ['rm', '-rf', '--', connectorCache],
      ['rmdir', overrideDir],
      ['systemctl', 'daemon-reload'],
    ]) {
      results.push(await sudo(args, { allowFailure: true }));
    }
    for (const result of results) must(result, 'Publication fixture cleanup');
  }
  return { start, assertContinues, verify, cleanup, removeFixtureAqua };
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
