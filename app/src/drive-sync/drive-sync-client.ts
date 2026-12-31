import * as generated from '../generated/http/client';
import type * as wire from '../generated/http/schemas';

export type DriveConnection = wire.DriveSyncConnectionResponse;
export type DriveWork = wire.DriveSyncWorkResponse;
export type DriveLink = NonNullable<DriveWork['link']>;
export type DriveFileView = DriveLink['files'][number];
export type DriveFileState = DriveFileView['state'];
export type DriveWorkSummary = wire.DriveSyncWorkListResponse['works'][number];

const TIMEOUT_MS = 20_000;

const request = (signal?: AbortSignal) => ({
  signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
});
const noContent = () => ({ ...request(), responseMode: 'no-content' as const });

/** Owner-only Google Docs publication operations, generated from the TypeSpec HTTP contract. */
export const driveSyncApi = {
  works: (signal?: AbortSignal) => generated.driveSyncWorksGet(request(signal)),
  work: (projectId: string, signal?: AbortSignal) => generated.driveSyncWorkGet(projectId, request(signal)),
  link: (projectId: string) => generated.driveSyncWorkPost(projectId, request()),
  update: (projectId: string, body: wire.DriveSyncSettingsRequest) => generated.driveSyncWorkPatch(projectId, body, request()),
  unlink: (projectId: string) => generated.driveSyncWorkDelete(projectId, noContent()),
  run: (projectId: string) => generated.driveSyncRunPost(projectId, request()),
};
