import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sshd = '/usr/sbin/sshd';

export async function sshKeyPair(directory: string, name: string) {
  const path = join(directory, name);
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path]);
  return { privateKey: await readFile(path, 'utf8'), publicKey: (await readFile(`${path}.pub`, 'utf8')).trim() };
}

async function freePort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise(resolve => server.close(resolve));
  if (!address || typeof address === 'string') throw new Error('No loopback port is available');
  return address.port;
}

const listening = (port: number) =>
  new Promise<boolean>(resolve => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => resolve(true));
    socket.once('error', () => resolve(false));
    socket.once('connect', () => socket.destroy());
  });

/** A real OpenSSH server on loopback for the current user, with its own host key, home and authorized_keys. */
export async function startSshServer() {
  const root = await mkdtemp(join(tmpdir(), 'codexia-sshd-'));
  const home = join(root, 'home');
  await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  const host = await sshKeyPair(root, 'host');
  const existing = await sshKeyPair(root, 'existing');
  const authorizedKeys = join(home, '.ssh', 'authorized_keys');
  await writeFile(authorizedKeys, `${existing.publicKey}\n`, { mode: 0o600 });
  await chmod(join(root, 'host'), 0o600);
  const port = await freePort();
  const log = join(root, 'sshd.log');
  await writeFile(
    join(root, 'sshd_config'),
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${join(root, 'host')}`,
      `AuthorizedKeysFile ${authorizedKeys}`,
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PermitRootLogin prohibit-password',
      'StrictModes no',
      'UsePAM no',
      `PidFile ${join(root, 'sshd.pid')}`,
      `Subsystem sftp internal-sftp -d ${home}`,
      '',
    ].join('\n'),
  );
  if (process.getuid?.() === 0) await mkdir('/run/sshd', { recursive: true, mode: 0o755 });
  const server: ChildProcess = spawn(sshd, ['-D', '-f', join(root, 'sshd_config'), '-E', log], { stdio: 'ignore' });
  let failed = false;
  server.once('error', () => {
    failed = true;
  });
  for (let attempt = 0; !(await listening(port)); attempt += 1) {
    if (failed || server.exitCode !== null || attempt > 100) throw new Error(`${sshd} did not start; OpenSSH server is required`);
    await setTimeout(50);
  }
  return {
    port,
    root,
    home,
    username: userInfo().username,
    hostKey: host.publicKey.split(' ', 2).join(' '),
    existing,
    authorizedKeys: () => readFile(authorizedKeys, 'utf8'),
    log: () => readFile(log, 'utf8'),
    async stop() {
      server.kill();
      await rm(root, { recursive: true, force: true });
    },
  };
}
