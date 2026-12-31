import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { backupCredentialBinding, backupCredentialKeyId, sealBackupCredential } from './backup-credential-envelope.js';
import { openBackupCredential, openBackupCredentialWithKeyring } from './backup-credential-worker.js';

function hostKey(fill: number) {
  const algorithm = Buffer.from('ssh-ed25519');
  const key = Buffer.alloc(32, fill);
  return `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, algorithm.length]), algorithm, Buffer.from([0, 0, 0, key.length]), key]).toString('base64')}`;
}

test('sealed backup credentials round trip and bind to a key ID', () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const credential = { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret', sessionToken: 'fixture-session' };
  const envelope = sealBackupCredential(publicPem, credential, 'fixture-destination-one');
  assert.equal(envelope.keyId, backupCredentialKeyId(publicPem));
  assert.notEqual(envelope.ciphertext.includes('fixture-secret'), true);
  assert.deepEqual(openBackupCredential(privatePem, envelope, 'fixture-destination-one'), credential);
  assert.deepEqual(
    openBackupCredentialWithKeyring(new Map([[envelope.keyId, privatePem]]), envelope, 'fixture-destination-one'),
    credential,
  );
  assert.throws(() => openBackupCredential(privatePem, envelope, 'fixture-destination-two'));
});

test('credential envelope rejects a tampered key ID and supports rotation by public key', () => {
  const first = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const second = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const firstPublic = first.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const secondPublic = second.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const envelope = sealBackupCredential(secondPublic, { accessKeyId: 'a', secretAccessKey: 'b' });
  assert.notEqual(backupCredentialKeyId(firstPublic), envelope.keyId);
  const firstPrivate = first.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const secondPrivate = second.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.deepEqual(
    openBackupCredentialWithKeyring(
      new Map([
        [backupCredentialKeyId(firstPublic), firstPrivate],
        [envelope.keyId, secondPrivate],
      ]),
      envelope,
    ),
    { accessKeyId: 'a', secretAccessKey: 'b' },
  );
  assert.throws(() => openBackupCredential(first.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), envelope));
  envelope.keyId = backupCredentialKeyId(firstPublic);
  assert.throws(() => openBackupCredential(second.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), envelope));
});

test('the executor retains the write-only Restic recovery password with a revision secret', () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const password = 'A'.repeat(43);
  const envelope = sealBackupCredential(publicPem, { resticPassword: password }, 'restic-revision-7');
  assert.deepEqual(openBackupCredential(privatePem, envelope, 'restic-revision-7'), { resticPassword: password });
  assert.throws(() => sealBackupCredential(publicPem, { resticPassword: 'short' }, 'restic-revision-7'));
});

test('SFTP credentials bind the private key and passphrase to the pinned server identity', () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const destination = {
    provider: 'sftp',
    host: 'backup.example.test',
    port: 2222,
    username: 'codexia',
    hostKey: hostKey(7),
    prefix: 'codexia/restic',
  };
  const binding = backupCredentialBinding(destination);
  const credential = {
    sftpPrivateKey: privatePem,
    sftpKeyPassphrase: 'fixture-passphrase',
    resticPassword: 'R'.repeat(43),
  };
  const envelope = sealBackupCredential(publicPem, credential, binding);
  assert.deepEqual(openBackupCredential(privatePem, envelope, binding), credential);
  assert.throws(() => openBackupCredential(privatePem, envelope, backupCredentialBinding({ ...destination, hostKey: hostKey(8) })));
});

test('Google Drive refresh credentials are sealed and bound to the dedicated folder revision', () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const destination = {
    provider: 'google-drive',
    folderId: 'aBcdEF_ghIJklMNopQRsTU',
    folderName: 'codexia-01234567-89ab-cdef-0123-456789abcdef',
    prefix: 'restic',
  };
  const binding = backupCredentialBinding(destination);
  const credential = {
    googleClientId: 'fixture-google-client.apps.googleusercontent.com',
    googleClientSecret: 'fixture-google-client-secret',
    googleAccessToken: 'google-access-token-fixture',
    googleRefreshToken: 'google-refresh-token-fixture',
    googleTokenExpiry: '2026-12-30T01:00:00.000Z',
    resticPassword: 'R'.repeat(43),
  };
  const envelope = sealBackupCredential(publicPem, credential, binding);
  assert.equal(envelope.ciphertext.includes(credential.googleRefreshToken), false);
  assert.deepEqual(openBackupCredential(privatePem, envelope, binding), credential);
  assert.throws(() => openBackupCredential(privatePem, envelope, backupCredentialBinding({ ...destination, prefix: 'other' })));
  assert.throws(() =>
    openBackupCredential(privatePem, envelope, backupCredentialBinding({ ...destination, folderId: 'anotherDriveFolderId' })),
  );
});
