import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fingerprintSshHostKey, readDraft } from './backup-destination';

function ed25519HostKey() {
  const algorithm = Buffer.from('ssh-ed25519');
  const key = Buffer.alloc(32, 7);
  const blob = Buffer.concat([Buffer.from([0, 0, 0, algorithm.length]), algorithm, Buffer.from([0, 0, 0, key.length]), key]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}

function sftpForm() {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    provider: 'sftp',
    offVmPolicy: 'required',
    schedule: 'disabled',
    host: 'backup.example.test',
    port: '22',
    username: 'codexia',
    hostKey: `ssh-ed25519 ${'A'.repeat(43)}=`,
    sftpPrivateKey: 'private key is a fixture',
    prefix: 'codexia',
    resticPassword: 'R'.repeat(32),
  }))
    form.set(key, value);
  return form;
}

test('SFTP draft requires external host-key verification and off-VM recovery-password confirmation', () => {
  const form = sftpForm();
  assert.equal(readDraft(form), null);

  form.set('hostKeyConfirmed', 'on');
  assert.equal(readDraft(form), null);

  form.set('resticPasswordStoredExternally', 'on');
  const draft = readDraft(form);
  assert.equal(draft?.provider, 'sftp');
  if (draft?.provider !== 'sftp') throw new Error('Expected SFTP draft');
  assert.equal(draft.hostKeyConfirmed, true);
  assert.equal(draft.resticPasswordStoredExternally, true);
});

test('SFTP input shows only a valid host-key fingerprint and verifies its key type', async () => {
  const hostKey = ed25519HostKey();
  const encoded = hostKey.split(' ')[1] ?? '';
  const expected = `SHA256:${createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64').replace(/=+$/u, '')}`;
  assert.equal(await fingerprintSshHostKey(hostKey), expected);
  assert.equal(await fingerprintSshHostKey(`ssh-rsa ${encoded}`), null);
  assert.equal(await fingerprintSshHostKey('ssh-ed25519 not-base64!'), null);
});
