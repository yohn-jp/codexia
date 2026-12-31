import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { sshHostKeyFingerprint } from './backup-console-store.js';

test('SFTP host key display is the OpenSSH SHA256 fingerprint of the pinned public-key blob', () => {
  const algorithm = Buffer.from('ssh-ed25519');
  const key = Buffer.alloc(32, 7);
  const blob = Buffer.concat([Buffer.from([0, 0, 0, algorithm.length]), algorithm, Buffer.from([0, 0, 0, key.length]), key]);
  const expected = `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '')}`;
  assert.equal(sshHostKeyFingerprint(`ssh-ed25519 ${blob.toString('base64')}`), expected);
});

test('SFTP host key fingerprint rejects malformed base64 and a mismatched algorithm', () => {
  assert.throws(() => sshHostKeyFingerprint('ssh-ed25519 not-base64!'));
  const algorithm = Buffer.from('ssh-ed25519');
  const key = Buffer.alloc(32, 7);
  const blob = Buffer.concat([Buffer.from([0, 0, 0, algorithm.length]), algorithm, Buffer.from([0, 0, 0, key.length]), key]);
  assert.throws(() => sshHostKeyFingerprint(`ssh-rsa ${blob.toString('base64')}`));
});
