import * as generated from '../generated/http/client';
import type * as wire from '../generated/http/schemas';

export type DriveConnection = wire.DriveSyncConnectionResponse;
export type DriveAuthorization = wire.DriveSyncAuthorizationResponse;
export type DriveWork = wire.DriveSyncWorkResponse;
export type DriveLink = NonNullable<DriveWork['link']>;
export type DriveFileView = DriveLink['files'][number];
export type DriveFileState = DriveFileView['state'];
export type DriveEventView = DriveLink['events'][number];
export type DriveWorkSummary = wire.DriveSyncWorkListResponse['works'][number];
export type DriveCandidate = wire.DriveSyncCandidateResponse;

const TIMEOUT_MS = 20_000;

const request = (signal?: AbortSignal) => ({
  signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
});
const noContent = () => ({ ...request(), responseMode: 'no-content' as const });

/** Owner-only Google Drive Markdown sync operations, generated from the TypeSpec HTTP contract. */
export const driveSyncApi = {
  connection: (signal?: AbortSignal) => generated.driveSyncConnectionGet(request(signal)),
  startAuthorization: (body: wire.DriveSyncAuthorizationRequest) => generated.driveSyncDevicePost(body, request()),
  pollAuthorization: (flowId: string, signal?: AbortSignal) => generated.driveSyncDevicePollPost(flowId, request(signal)),
  cancelAuthorization: (flowId: string) => generated.driveSyncDeviceDelete(flowId, noContent()),
  disconnect: () => generated.driveSyncConnectionDelete(noContent()),
  works: (signal?: AbortSignal) => generated.driveSyncWorksGet(request(signal)),
  work: (projectId: string, signal?: AbortSignal) => generated.driveSyncWorkGet(projectId, request(signal)),
  link: (projectId: string, autoApply: boolean) => generated.driveSyncWorkPost(projectId, { autoApply }, request()),
  update: (projectId: string, body: wire.DriveSyncSettingsRequest) => generated.driveSyncWorkPatch(projectId, body, request()),
  unlink: (projectId: string) => generated.driveSyncWorkDelete(projectId, noContent()),
  run: (projectId: string) => generated.driveSyncRunPost(projectId, request()),
  candidate: (projectId: string, candidateId: string, signal?: AbortSignal) =>
    generated.driveSyncCandidateGet(projectId, candidateId, request(signal)),
  apply: (projectId: string, candidateId: string, body: wire.DriveSyncApplyRequest) =>
    generated.driveSyncCandidateApplyPost(projectId, candidateId, body, request()),
  resolveFile: (projectId: string, documentId: string, body: wire.DriveSyncFileResolveRequest) =>
    generated.driveSyncFileResolvePost(projectId, documentId, body, request()),
  resolveIncoming: (projectId: string, fileId: string, body: wire.DriveSyncIncomingResolveRequest) =>
    generated.driveSyncIncomingResolvePost(projectId, fileId, body, request()),
  reject: (projectId: string, candidateId: string) => generated.driveSyncCandidateRejectPost(projectId, candidateId, request()),
};
