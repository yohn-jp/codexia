#!/usr/bin/env node
// OpenTofu `external` key provider: serves a 32-byte AES key from an owner-only file.
// Protocol (observed on OpenTofu 1.10.6): OpenTofu sends one JSON metadata line on stdin
// (`{"external_data":null}` when encrypting, the stored metadata when decrypting); this program answers
// with the protocol header line followed by one JSON line of keys.
// The key is never placed in HCL, environment or argv; only the key file path is.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

export const KEY_BYTES = 32;
export const HEADER = Object.freeze({ magic: 'OpenTofu-External-Key-Provider', version: 1 });

export function loadKey(path, { uid = process.getuid?.() } = {}) {
  // Check and read through one descriptor so the file cannot change between the two steps.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('key path is not a regular file');
    if ((info.mode & 0o077) !== 0) throw new Error('key file must not be accessible to group or others');
    if (uid !== undefined && info.uid !== uid) throw new Error('key file must be owned by the running user');
    const text = readFileSync(fd, 'utf8').trim();
    if (!/^[0-9a-f]+$/i.test(text) || text.length !== KEY_BYTES * 2) throw new Error('key file must hold exactly 64 hex characters');
    return Buffer.from(text, 'hex');
  } finally {
    closeSync(fd);
  }
}

export function answer(key) {
  const encoded = key.toString('base64');
  return `${JSON.stringify(HEADER)}\n${JSON.stringify({ keys: { encryption_key: encoded, decryption_key: encoded }, meta: {} })}\n`;
}

async function main() {
  const [path] = process.argv.slice(2);
  if (!path) throw new Error('usage: tofu-external-key-provider.mjs <key-file>');
  const key = loadKey(path);
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) { JSON.parse(line); break; } // metadata line is not needed: the key is static
  process.stdout.write(answer(key));
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exit(1); });
}
