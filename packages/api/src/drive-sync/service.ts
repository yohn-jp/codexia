import type { Persistence } from '@codexia/persistence-contracts';
import type { Pool } from 'pg';
import { readCodexiaEnvironment } from '../environment.js';
import { createDriveSyncEngine } from './engine.js';
import { createGoogleDriveProvider } from './google/index.js';
import type { DriveSyncService } from './routes.js';
import { createDriveSyncStore } from './store.js';

export function createDriveSyncService(deps: {
  database: Pool;
  persistence: Persistence;
  authSecret: string;
  publicOrigin: string;
}): DriveSyncService {
  const clientId = readCodexiaEnvironment('DRIVE_SYNC_GOOGLE_CLIENT_ID');
  const clientSecret = readCodexiaEnvironment('DRIVE_SYNC_GOOGLE_CLIENT_SECRET');
  const provider = createGoogleDriveProvider({
    secret: deps.authSecret,
    ...(clientId && clientSecret ? { clientId, clientSecret } : {}),
  });
  const store = createDriveSyncStore(deps.database);
  // Off until the update protocol passes acceptance against real Google Drive; set only for that acceptance.
  const overwriteEnabled = readCodexiaEnvironment('DRIVE_SYNC_OVERWRITE_VERIFIED') === '1';
  const engine = createDriveSyncEngine({
    store,
    persistence: deps.persistence,
    provider,
    publicOrigin: deps.publicOrigin,
    overwriteVerified: overwriteEnabled,
  });
  return { store, engine, provider, overwriteEnabled };
}
