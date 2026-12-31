import { z } from 'zod';
import { ApiError } from '../api-error';
import {
  backupConsoleConfigActivatePost,
  backupConsoleConfigDisablePost,
  backupConsoleConfigDraftPut,
  backupConsoleConfigGet,
  backupConsoleConfigProbeGet,
  backupConsoleConfigProbesPost,
  backupConsoleGoogleDeviceCancelPost,
  backupConsoleGoogleDevicePollPost,
  backupConsoleGoogleDevicePost,
  backupConsoleRecoveryGet,
  backupConsoleRunGet,
  backupConsoleRunsGet,
  backupConsoleRunsPost,
  backupConsoleStatusGet,
} from '../generated/http/client';
import { BackupConsoleRunsPostHeaders } from '../generated/http/schemas/backupConsoleRunsPostHeaders.zod';

/** Write admission header name and value come from the generated TypeSpec contract. */
const [[CSRF_HEADER, CSRF_FIELD]] = Object.entries(BackupConsoleRunsPostHeaders.shape).filter(
  ([, field]) => field instanceof z.ZodEnum,
) as [[string, z.ZodEnum<{ 1: '1' }>]];
const CSRF_VALUE = CSRF_FIELD.options[0];

export const backupId = z.uuid();
const observedAt = z.iso.datetime({ offset: true });
const digest = z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/u);
const sourceSha = z.string().regex(/^[0-9a-f]{40}$/u);

const operation = z.object({
  operationId: backupId,
  requestId: z.string(),
  revision: z.number().int().positive(),
  status: z.enum(['QUEUED', 'RUNNING', 'PASSED', 'FAILED', 'BLOCKED', 'APPLIED']),
  phase: z.enum(['probe', 'activate', 'disable']),
  reasonCode: z.string().nullable(),
  evidence: z
    .object({
      bucketVersioning: z.enum(['enabled', 'disabled', 'suspended', 'unknown']).optional(),
      objectLock: z.enum(['enabled', 'disabled', 'unknown']).optional(),
      defaultRetentionDays: z.number().int().nonnegative().nullable().optional(),
      retentionPolicyDryRun: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  observedAt,
});

const verifiedPoint = z.object({
  runId: backupId,
  manifestSha256: digest,
  observedAt,
});

const run = z
  .object({
    runId: backupId,
    requestId: z.string(),
    revision: z.number().int().positive().nullable(),
    status: z.enum(['QUEUED', 'RUNNING', 'UNKNOWN', 'FAILED', 'BLOCKED', 'REMOTE_VERIFIED']),
    phase: z.string(),
    reasonCode: z.string().nullable(),
    sourceSha: sourceSha.nullable(),
    imageDigest: digest.nullable(),
    manifestSha256: digest.nullable(),
    offVmConfirmation: z
      .object({
        offVmMethod: z.enum(['restic', 's3', 'independent_mount']),
        repositoryId: digest.optional(),
        snapshotId: digest.optional(),
        databaseFingerprint: digest.optional(),
        dumpSha256: digest.optional(),
        verifiedAt: observedAt.optional(),
        receiptSha256: digest.optional(),
        markerSha256: digest.optional(),
        independentArtifactSha256: digest.optional(),
      })
      .nullable()
      .optional(),
    observedAt,
    createdAt: observedAt,
  })
  .refine(
    value =>
      value.status !== 'REMOTE_VERIFIED' ||
      Boolean(
        value.manifestSha256 &&
          ((value.offVmConfirmation?.offVmMethod === 'restic' &&
            value.offVmConfirmation.repositoryId &&
            value.offVmConfirmation.snapshotId &&
            value.offVmConfirmation.databaseFingerprint &&
            value.offVmConfirmation.dumpSha256 === value.manifestSha256) ||
            (value.offVmConfirmation?.offVmMethod === 's3' &&
              value.offVmConfirmation.receiptSha256 &&
              value.offVmConfirmation.markerSha256)),
      ),
  );
export type BackupRun = z.infer<typeof run>;

const drill = verifiedPoint.extend({
  status: z.enum(['DRILL_PASSED', 'partial']),
  sourceSha,
  receiptSha256: digest,
});
const recovery = z.object({
  status: z.enum(['DRILL_PASSED', 'partial', 'stale', 'unknown']),
  restoreDrill: z.union([drill, z.literal('unknown')]),
  lastVerifiedOffVmBackup: z.union([verifiedPoint, z.literal('unknown')]),
  missingConditions: z.array(z.string()),
});

const status = z.object({
  activeRevision: z.number().int().positive().nullable(),
  enabled: z.boolean(),
  status: z.enum(['DISABLED', 'ACTIVE']),
  degraded: z.boolean(),
  staging: z.literal('unknown'),
  lastVerifiedOffVmBackup: z.union([run, z.literal('unknown')]),
  restoreDrill: z.union([verifiedPoint, z.literal('unknown')]),
  operation: operation.optional(),
  run: run.optional(),
});

const runPage = z.object({ runs: z.array(run), nextCursor: backupId.nullable() });
const googleDevice = z.object({
  flowId: backupId,
  verificationUrl: z.literal('https://www.google.com/device'),
  userCode: z.string().regex(/^[A-Za-z0-9-]{4,32}$/u),
  expiresAt: observedAt,
  intervalSeconds: z.number().int().min(1).max(60),
});
const googleDevicePoll = z.object({
  state: z.enum(['pending', 'authorized', 'denied', 'failed', 'expired']),
  retryAfterSeconds: z.number().int().min(1).max(60).optional(),
  folderName: z.string().optional(),
  folderId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{10,256}$/u)
    .optional(),
});

export type BackupDraftInput = Parameters<typeof backupConsoleConfigDraftPut>[0];
export type BackupConfiguration = Awaited<ReturnType<typeof backupConsoleConfigGet>>;
export type BackupOperation = z.infer<typeof operation>;

function displayData<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiError('Invalid backup control response', 502, 'INVALID_RESPONSE');
  return result.data;
}

export function createBackupConsoleClient(fetcher: typeof fetch = fetch) {
  const readOptions = {
    cache: 'no-store',
    redirect: 'error',
    transport: { auth: 'same-origin' },
    fetcher,
  } as const;
  const options = (signal?: AbortSignal) => ({
    ...readOptions,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
  });
  const write = (headers: Record<string, string>) => ({
    ...options(),
    headers: { [CSRF_HEADER]: CSRF_VALUE, ...headers },
  });
  const idempotent = (requestId: string) => write({ 'Idempotency-Key': requestId });
  return {
    async status(requestId?: string, signal?: AbortSignal) {
      return displayData(status, await backupConsoleStatusGet(requestId === undefined ? undefined : { requestId }, options(signal)));
    },
    config: (signal?: AbortSignal) => backupConsoleConfigGet(options(signal)),
    saveDraft: (body: BackupDraftInput, revision: number) => backupConsoleConfigDraftPut(body, write({ 'If-Match': `"${revision}"` })),
    async startGoogleDevice(revision: number, credentials?: { clientId: string; clientSecret: string }) {
      return displayData(googleDevice, await backupConsoleGoogleDevicePost({ revision, ...credentials }, write({})));
    },
    async pollGoogleDevice(flowId: string, revision: number) {
      return displayData(googleDevicePoll, await backupConsoleGoogleDevicePollPost(flowId, { revision }, write({})));
    },
    cancelGoogleDevice: (flowId: string, revision: number) => backupConsoleGoogleDeviceCancelPost(flowId, { revision }, write({})),
    probeRequest: (revision: number, requestId: string) => backupConsoleConfigProbesPost({ revision }, idempotent(requestId)),
    async probe(probeId: string, signal?: AbortSignal) {
      return displayData(operation, await backupConsoleConfigProbeGet(probeId, options(signal)));
    },
    activate: (revision: number, probeId: string, requestId: string) =>
      backupConsoleConfigActivatePost({ revision, probeId, confirmed: true }, idempotent(requestId)),
    disable: (revision: number, requestId: string) => backupConsoleConfigDisablePost({ revision, confirmed: true }, idempotent(requestId)),
    runRequest: (maintenanceWindowId: string, requestId: string) =>
      backupConsoleRunsPost({ maintenanceWindowId, confirmed: true }, idempotent(requestId)),
    async runs(cursor?: string, signal?: AbortSignal) {
      return displayData(runPage, await backupConsoleRunsGet(cursor ? { cursor } : undefined, options(signal)));
    },
    async run(runId: string, signal?: AbortSignal) {
      return displayData(run, await backupConsoleRunGet(runId, options(signal)));
    },
    async recovery(signal?: AbortSignal) {
      return displayData(recovery, await backupConsoleRecoveryGet(options(signal)));
    },
  };
}

export const backupConsoleClient = createBackupConsoleClient();
