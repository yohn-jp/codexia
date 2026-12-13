import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function readStrictDocToolchain() {
  const lock = readFileSync(new URL('./requirements.lock.txt', import.meta.url));
  const pins = [...lock.toString('utf8').matchAll(/^strictdoc==([^\s]+)$/gmu)];
  if (pins.length !== 1) throw Error('Expected exactly one StrictDoc version in requirements.lock.txt');
  return { strictdocVersion: pins[0][1], requirementsLockSha256: createHash('sha256').update(lock).digest('hex') };
}
