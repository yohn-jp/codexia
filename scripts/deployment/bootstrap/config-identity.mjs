// Pure deployment configuration identity. No environment reads or side effects: CI imports it.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

const validHost = value =>
  typeof value === 'string' &&
  value.length <= 253 &&
  value.includes('.') &&
  isIP(value) === 0 &&
  value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));

export function deploymentConfigIdentity({ repositoryId, ownerId }, publicOrigin, managementHostname) {
  if (
    ![repositoryId, ownerId].every(id => Number.isSafeInteger(id) && id > 0) ||
    typeof publicOrigin !== 'string' ||
    !publicOrigin.startsWith('https://') ||
    !validHost(publicOrigin.slice(8)) ||
    !validHost(managementHostname) ||
    publicOrigin.slice(8) === managementHostname
  )
    throw new Error('Invalid repository deployment configuration');
  return createHash('sha256')
    .update(
      JSON.stringify({
        schemaVersion: 1,
        repositoryId,
        ownerId,
        publicOrigin,
        managementHostname,
      }),
    )
    .digest('hex');
}
