import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HEADER, answer, loadKey } from './tofu-external-key-provider.mjs';

const provider = fileURLToPath(new URL('./tofu-external-key-provider.mjs', import.meta.url));
const hex = 'ab'.repeat(32);

function keyFile(content, mode) {
  const dir = mkdtempSync(path.join(tmpdir(), 'codexia-key-'));
  const file = path.join(dir, 'state.key');
  writeFileSync(file, content);
  chmodSync(file, mode);
  return { dir, file };
}

test('accepts an owner-only 32-byte hex key and answers the OpenTofu external protocol', () => {
  const { dir, file } = keyFile(`${hex}\n`, 0o600);
  try {
    const run = spawnSync(process.execPath, [provider, file], { input: '{"external_data":null}\n', encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const [header, body] = run.stdout.trim().split('\n');
    assert.deepEqual(JSON.parse(header), HEADER);
    const keys = JSON.parse(body).keys;
    assert.equal(Buffer.from(keys.encryption_key, 'base64').toString('hex'), hex);
    assert.equal(keys.decryption_key, keys.encryption_key);
    assert.equal(run.stdout, answer(loadKey(file)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fails closed on loose permissions, malformed keys and missing files without echoing key material', () => {
  const loose = keyFile(hex, 0o644);
  const short = keyFile('abcd', 0o600);
  try {
    assert.throws(() => loadKey(loose.file), /group or others/);
    assert.throws(() => loadKey(short.file), /64 hex/);
    assert.throws(() => loadKey(path.join(loose.dir, 'missing')));
    const run = spawnSync(process.execPath, [provider, loose.file], { input: '{"external_data":null}\n', encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.equal(run.stdout, '');
    assert.ok(!run.stderr.includes(hex));
  } finally { for (const entry of [loose, short]) rmSync(entry.dir, { recursive: true, force: true }); }
});

test('rejects a non-JSON metadata line', () => {
  const { dir, file } = keyFile(hex, 0o600);
  try {
    const run = spawnSync(process.execPath, [provider, file], { input: 'not json\n', encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.equal(run.stdout, '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
