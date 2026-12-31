/** Connecting a Google account reuses the backup device flow; drive sync adds no second authorization. */
import { randomUUID } from 'node:crypto';
import type { GoogleDeviceCredential } from '../../backup-google-device-flow.js';
import type { GoogleDriveCredential } from './credential-vault.js';

export { GoogleDriveDeviceFlow, googleDriveFileScope, ownerDeviceBinding } from '../../backup-google-device-flow.js';

/** The device flow creates this folder as the root of the connection. */
export const newDriveSyncFolderName = () => `codexia-${randomUUID()}`;

export function fromDeviceCredential(granted: GoogleDeviceCredential): {
  credential: GoogleDriveCredential;
  folderId: string;
  folderName: string;
} {
  const { folderId, folderName, ...credential } = granted;
  return { credential, folderId, folderName };
}
