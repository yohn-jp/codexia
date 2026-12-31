import * as generated from '../generated/http/client';
import type * as wire from '../generated/http/schemas';

export type DriveConnection = wire.DriveSyncConnectionResponse;
export type DriveAuthorization = wire.DriveSyncAuthorizationResponse;
const TIMEOUT_MS = 20_000;

const request = (signal?: AbortSignal) => ({
  signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
});
const noContent = () => ({ ...request(), responseMode: 'no-content' as const });

export const driveConnectionApi = {
  connection: (signal?: AbortSignal) => generated.driveSyncConnectionGet(request(signal)),
  startAuthorization: (body: wire.DriveSyncAuthorizationRequest) => generated.driveSyncDevicePost(body, request()),
  pollAuthorization: (flowId: string, signal?: AbortSignal) => generated.driveSyncDevicePollPost(flowId, request(signal)),
  cancelAuthorization: (flowId: string) => generated.driveSyncDeviceDelete(flowId, noContent()),
  disconnect: () => generated.driveSyncConnectionDelete(noContent()),
};

export const CONNECTION_STATE_LABELS: Record<DriveConnection['state'], string> = {
  disconnected: '未接続',
  active: '接続中',
  reauth_required: '再認可が必要',
};
