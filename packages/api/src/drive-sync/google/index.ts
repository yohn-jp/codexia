import type { DriveProvider } from '../drive-client.js';
import { GoogleDriveCredentialVault } from './credential-vault.js';
import { GoogleDriveProvider } from './provider.js';

export function createGoogleDriveProvider(options: {
  secret: string;
  clientId?: string;
  clientSecret?: string;
  fetch?: typeof fetch;
  now?: () => number;
}): DriveProvider {
  const { secret, fetch: fetchImpl, ...rest } = options;
  return new GoogleDriveProvider({ ...rest, ...(fetchImpl ? { fetchImpl } : {}), vault: GoogleDriveCredentialVault.fromSecret(secret) });
}
