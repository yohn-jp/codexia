import assert from 'node:assert/strict';
import { rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  generateBackupSshKey,
  observeSshHostKey,
  registerBackupSshKey,
  resolvePublicSshAddress,
  SftpSetupError,
} from '../src/backup-sftp-setup.js';
import { sshKeyPair, startSshServer } from './fixtures/sshd.js';

const loopback = async () => '127.0.0.1';
const failure = (expected: SftpSetupError['failure']) => (error: unknown) => error instanceof SftpSetupError && error.failure === expected;

test('SFTP setup pins the observed host key, appends the dedicated key and proves it on a new connection', async t => {
  const server = await startSshServer();
  t.after(() => server.stop());
  const target = { host: 'sftp.example.test', port: server.port, username: server.username, prefix: 'codexia/production' };

  const hostKey = await observeSshHostKey(target, loopback);
  assert.equal(hostKey, server.hostKey);
  assert.doesNotMatch(await server.log(), /Accepted|Failed publickey/u, 'observing the host key must not authenticate');

  const initial = { privateKey: server.existing.privateKey };
  const key = generateBackupSshKey();
  await assert.rejects(
    registerBackupSshKey(
      { ...target, hostKey: (await sshKeyPair(server.root, 'other')).publicKey.split(' ', 2).join(' ') },
      initial,
      key,
      loopback,
    ),
    failure('HOST_KEY_MISMATCH'),
  );
  assert.doesNotMatch(await server.log(), /Accepted|Failed publickey/u, 'no credential may reach an unapproved server key');

  const stranger = await sshKeyPair(server.root, 'stranger');
  await assert.rejects(
    registerBackupSshKey({ ...target, hostKey }, { privateKey: stranger.privateKey }, key, loopback),
    failure('AUTH_FAILED'),
  );
  assert.equal(await server.authorizedKeys(), `${server.existing.publicKey}\n`);

  await registerBackupSshKey({ ...target, hostKey }, initial, key, loopback);
  await registerBackupSshKey({ ...target, hostKey }, initial, key, loopback);
  assert.equal(await server.authorizedKeys(), `${server.existing.publicKey}\n${key.publicKey}\n`);
  assert.ok((await stat(join(server.home, 'codexia/production'))).isDirectory());

  // A line without a final newline stays intact.
  await writeFile(join(server.home, '.ssh/authorized_keys'), server.existing.publicKey);
  const next = generateBackupSshKey();
  await registerBackupSshKey({ ...target, hostKey }, initial, next, loopback);
  assert.equal(await server.authorizedKeys(), `${server.existing.publicKey}\n${next.publicKey}\n`);
});

test('SFTP setup leaves an unusual authorized_keys to the Owner', async t => {
  const server = await startSshServer();
  t.after(() => server.stop());
  const real = join(server.home, 'keys');
  await writeFile(real, `${server.existing.publicKey}\n`);
  await rm(join(server.home, '.ssh/authorized_keys'));
  await symlink(real, join(server.home, '.ssh/authorized_keys'));
  await assert.rejects(
    registerBackupSshKey(
      { host: 'sftp.example.test', port: server.port, username: server.username, prefix: 'codexia', hostKey: server.hostKey },
      { privateKey: server.existing.privateKey },
      generateBackupSshKey(),
      loopback,
    ),
    failure('REGISTRATION_UNSUPPORTED'),
  );
  assert.equal(await server.authorizedKeys(), `${server.existing.publicKey}\n`);
});

test('SFTP setup never dials a non-public address', async () => {
  for (const host of ['127.0.0.1', '10.0.0.8', '169.254.169.254', '192.168.1.10', '::1', 'fd00::1'])
    await assert.rejects(resolvePublicSshAddress(host), failure('ADDRESS_NOT_ALLOWED'), host);
});
