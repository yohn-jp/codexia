import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownerRecipientError, verifyOwnerRecipient } from './owner-recipient.mjs';

// A well-formed synthetic X25519 recipient (valid Bech32 checksum), generated once with age-keygen and discarded.
const VALID = 'age1a3kggccy94s0ae4u5v6yu4jr8c76f5p3lzc4kv8u95qdyajjpcksaf9dk3';

test('a well-formed age public key passes the offline checks', () => {
  assert.equal(ownerRecipientError(VALID), undefined);
  assert.equal(ownerRecipientError(`  ${VALID}\n`), undefined);
});

test('a mistyped, truncated or malformed key is refused with a reason', () => {
  assert.match(ownerRecipientError(VALID.slice(0, -1) + 'q'), /チェックサム/u);
  assert.match(ownerRecipientError(VALID.slice(0, 40)), /長さ/u);
  assert.match(ownerRecipientError('age1abc'), /長さ/u);
  assert.match(ownerRecipientError('ssh-ed25519 AAAA'), /空白|age1/u);
  assert.match(ownerRecipientError(VALID.toUpperCase()), /大文字/u);
  assert.match(ownerRecipientError(''), /入力/u);
});

test('an age secret key is refused without echoing it', () => {
  const secret = 'AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
  const message = ownerRecipientError(secret);
  assert.match(message, /秘密鍵/u);
  assert.ok(!message.includes(secret.slice(15)));
});

test('encryptability is checked through the age executable when present and skipped when it is absent', async () => {
  assert.equal(await verifyOwnerRecipient('age1bad'), ownerRecipientError('age1bad'));
  const absent = () => { throw Object.assign(new Error('no age'), { code: 'ENOENT' }); };
  assert.equal(await verifyOwnerRecipient(VALID, { spawnFn: absent }), undefined);
});
