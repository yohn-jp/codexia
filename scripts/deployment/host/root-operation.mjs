import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deploymentTarget } from '../engine/target.mjs';

const record = (value, keys) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const targetOf = value => {
  assert.ok(record(value, ['repository', 'repositoryId', 'ownerId']));
  return deploymentTarget(value);
};
const baseFields = [
  'target',
  'baseRuntimeApproved',
  'databaseInitializationApproved',
  'authRuntimeApproved',
  'ownerSetupInstallIntent',
  'connectorDeferred',
  'expectedAbsentDatabase',
];

/** Only the request members consumed by each existing fixed root operation are admitted. */
export function rootOperation(operation, request) {
  if (operation === 'configure-host') {
    assert.ok(record(request, ['deployPublicKey']));
    if (request.deployPublicKey === undefined) return { operation, request: {} };
    assert.equal(typeof request.deployPublicKey, 'string');
    // The OpenSSH comment is not an identity; transport only the single Ed25519 key.
    const key = /^ssh-ed25519 ([A-Za-z0-9+/]{68}={0,2})(?: [^\r\n]*)?$/u.exec(request.deployPublicKey)?.[1];
    assert.ok(key);
    return { operation, request: { deployPublicKey: `ssh-ed25519 ${key}` } };
  }
  if (operation === 'base-runtime') {
    assert.ok(record(request, baseFields) && Object.keys(request).length === baseFields.length);
    const target = targetOf(request.target);
    assert.equal(request.baseRuntimeApproved, true);
    for (const name of baseFields.slice(2, -1)) assert.equal(typeof request[name], 'boolean');
    const expected = request.expectedAbsentDatabase;
    assert.ok(expected === null || (typeof expected === 'string' && /^(?:absent|[1-9][0-9]{0,19})$/u.test(expected)));
    if (expected !== null)
      assert.ok(request.databaseInitializationApproved && request.authRuntimeApproved && request.ownerSetupInstallIntent);
    return { operation, request: { ...request, target } };
  }
  if (operation === 'connector') {
    assert.ok(record(request, ['token']) && typeof request.token === 'string' && /^[\x21-\x7e]{1,4096}$/u.test(request.token));
    return { operation, request: { token: request.token } };
  }
  assert.fail('Unexpected root operation');
}

export function checkedInode(fd, file, uid) {
  const info = fs.fstatSync(fd, { bigint: true });
  const named = fs.lstatSync(file, { bigint: true });
  assert.ok(info.isFile() && named.isFile() && info.uid === BigInt(uid) && (info.mode & 0o777n) === 0o600n);
  assert.ok(info.dev === named.dev && info.ino === named.ino);
  return info;
}

/** Check the exact inherited OFD; a successful fresh flock attempt is not evidence of a previously held lock. */
export function assertHeldSlot(fd, file, uid) {
  const info = checkedInode(fd, file, uid);
  const lines = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8').split('\n');
  assert.ok(
    lines.some(
      line => /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/u.exec(line)?.[1] === String(info.ino),
    ),
  );
}

export const isRootOperation = operation => ['configure-host', 'base-runtime', 'connector'].includes(operation);
