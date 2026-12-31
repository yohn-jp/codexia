/// <reference lib="esnext.temporal" />

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { BackupConsoleError, BackupConsoleStore, type BackupDestination } from './backup-console-store.js';
import {
  backupCredentialBinding,
  backupCredentialKeyId,
  type SealedBackupCredential,
  sealBackupCredential,
} from './backup-credential-envelope.js';
import { GoogleDevicePendingError, GoogleDriveDeviceFlow, ownerDeviceBinding } from './backup-google-device-flow.js';
import type { createBetterAuthRuntime } from './better-auth.js';
import { readCodexiaEnvironment } from './environment.js';
import { type ContractAdmission, httpContract, httpContractLiteralHeader } from './http-contract.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    backupReauth?: ContractAdmission['reauth'];
  }
}

const origin = z
  .string()
  .max(300)
  .refine(value => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        url.origin === value &&
        /^[a-z0-9][a-z0-9.-]*\.[a-z0-9]+$/u.test(url.hostname) &&
        !url.hostname.endsWith('.localhost') &&
        !/^[\d.]+$/u.test(url.hostname)
      );
    } catch {
      return false;
    }
  });
const region = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/u);
const bucket = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u)
  .refine(value => !value.includes('..') && !/^\d+(\.\d+){3}$/u.test(value));
const prefix = z
  .string()
  .max(900)
  .refine(value =>
    value
      .split('/')
      .every(part => /^[A-Za-z0-9._-]{1,128}$/u.test(part) && !part.includes('..') && part !== '.' && part !== '.codexia-probes'),
  );
const credentialMode = z.enum(['operator-role', 'sealed-access-key']);
const sftpCredentialMode = z.literal('sealed-sftp-key');
const sftpHost = z
  .string()
  .max(253)
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u);
const sftpHostKey = z.string().regex(/^ssh-(?:ed25519|rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/]{32,}={0,2}$/u);
const s3AllowedDestination = z.strictObject({
  provider: z.literal('s3-compatible'),
  endpoint: origin,
  region,
  bucket,
  prefix,
  credentialModes: z.array(credentialMode).min(1),
});
const sftpAllowedDestination = z.strictObject({
  provider: z.literal('sftp'),
  host: sftpHost,
  port: z.number().int().min(1).max(65535),
  username: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u),
  prefix,
  hostKey: sftpHostKey,
  credentialModes: z.array(sftpCredentialMode).min(1),
});
const googleDriveAllowedDestination = z.strictObject({
  provider: z.literal('google-drive'),
  prefix,
  credentialModes: z.array(z.literal('google-device')).min(1),
});
const allowedDestination = z.discriminatedUnion('provider', [s3AllowedDestination, sftpAllowedDestination, googleDriveAllowedDestination]);
const maintenanceWindow = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
    timeZone: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/u),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
    durationMinutes: z.number().int().min(1).max(360),
  })
  .superRefine((window, context) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: window.timeZone }).format(0);
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid maintenance window timezone' });
    }
  });
export const backupPolicySchema = z
  .strictObject({
    ownerManagedDestinations: z.literal(true).optional(),
    destinations: z.array(allowedDestination),
    maintenanceWindows: z.array(maintenanceWindow).max(16).default([]),
    scheduleWindowId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/u)
      .optional(),
  })
  .superRefine((policy, context) => {
    if (!policy.ownerManagedDestinations && policy.destinations.length === 0)
      context.addIssue({ code: 'custom', message: 'A destination policy is required' });
    const ids = policy.maintenanceWindows.map(window => window.id);
    if (new Set(ids).size !== ids.length) context.addIssue({ code: 'custom', message: 'Maintenance window IDs must be unique' });
    if (policy.scheduleWindowId && !ids.includes(policy.scheduleWindowId))
      context.addIssue({ code: 'custom', message: 'Scheduled backup window must be approved' });
  });
export type BackupPolicy = z.infer<typeof backupPolicySchema>;

export function resolveBackupMaintenanceWindow(
  policy: BackupPolicy,
  id: string | undefined,
  revisionWindow?: BackupDestination['maintenanceWindow'],
) {
  if (policy.ownerManagedDestinations && revisionWindow) {
    const admitted = maintenanceWindow.safeParse(revisionWindow);
    return admitted.success && (id === undefined || admitted.data.id === id) ? admitted.data : undefined;
  }
  return policy.maintenanceWindows.find(candidate => candidate.id === (id ?? policy.scheduleWindowId));
}

export function allowedBackupMaintenanceWindow(
  policy: BackupPolicy,
  id: string,
  at = new Date(),
  revisionWindow?: BackupDestination['maintenanceWindow'],
) {
  const window = resolveBackupMaintenanceWindow(policy, id, revisionWindow);
  if (!window) return false;
  const now = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(window.timeZone);
  // A window lasts at most six hours, so only one that started today or yesterday can still be open.
  return [0, 1].some(daysAgo => {
    const date = now.toPlainDate().subtract({ days: daysAgo });
    if (!window.daysOfWeek.includes(date.dayOfWeek % 7)) return false;
    // Temporal's default disambiguation takes the earlier repeated time and shifts a skipped time forward.
    const start = date.toZonedDateTime({ timeZone: window.timeZone, plainTime: window.start });
    const elapsed = now.epochMilliseconds - start.epochMilliseconds;
    return elapsed >= 0 && elapsed < window.durationMinutes * 60_000;
  });
}

export function allowedBackupDestination(destination: BackupDestination, policy: BackupPolicy) {
  const prefixAllowed = (allowed: string) => allowed === destination.prefix || destination.prefix.startsWith(`${allowed}/`);
  if (destination.schedule !== 'disabled' && !resolveBackupMaintenanceWindow(policy, undefined, destination.maintenanceWindow))
    return false;
  if (
    destination.maintenanceWindow !== undefined &&
    (!policy.ownerManagedDestinations || !maintenanceWindow.safeParse(destination.maintenanceWindow).success)
  )
    return false;
  const ownerManaged = policy.ownerManagedDestinations === true && prefix.safeParse(destination.prefix).success;
  if (destination.provider === 'sftp') {
    if (
      ownerManaged &&
      destination.credentialMode === 'sealed-sftp-key' &&
      sftpHost.safeParse(destination.host).success &&
      sftpHostKey.safeParse(destination.hostKey).success &&
      Number.isInteger(destination.port) &&
      destination.port > 0 &&
      destination.port <= 65535 &&
      /^[A-Za-z0-9._-]{1,64}$/u.test(destination.username)
    )
      return true;
    return policy.destinations.some(
      rule =>
        rule.provider === 'sftp' &&
        rule.host === destination.host &&
        rule.port === destination.port &&
        rule.username === destination.username &&
        rule.hostKey === destination.hostKey &&
        prefixAllowed(rule.prefix) &&
        rule.credentialModes.includes(destination.credentialMode),
    );
  }
  if (destination.provider === 'google-drive') {
    if (
      !/^[A-Za-z0-9_-]{10,256}$/u.test(destination.folderId) ||
      !/^codexia-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(destination.folderName)
    )
      return false;
    return (
      ownerManaged ||
      policy.destinations.some(
        rule => rule.provider === 'google-drive' && prefixAllowed(rule.prefix) && rule.credentialModes.includes(destination.credentialMode),
      )
    );
  }
  if (
    destination.provider !== 's3-compatible' ||
    !origin.safeParse(destination.endpoint).success ||
    new URL(destination.endpoint).hostname.includes('amazonaws')
  )
    return false;
  if (
    ownerManaged &&
    destination.credentialMode === 'sealed-access-key' &&
    bucket.safeParse(destination.bucket).success &&
    region.safeParse(destination.region).success
  )
    return true;
  return policy.destinations.some(
    rule =>
      rule.provider === destination.provider &&
      rule.region === destination.region &&
      rule.bucket === destination.bucket &&
      rule.endpoint === destination.endpoint &&
      prefixAllowed(rule.prefix) &&
      rule.credentialModes.includes(destination.credentialMode),
  );
}

export interface BackupConsoleOptions {
  store: BackupConsoleStore;
  policy: BackupPolicy;
  publicKeyPem?: string;
  googleDeviceFlow?: GoogleDriveDeviceFlow;
  closeStoreOnShutdown?: boolean;
}

export function loadBackupConsole(): BackupConsoleOptions | undefined {
  const databaseUrl = readCodexiaEnvironment('BACKUP_API_DATABASE_URL');
  if (!databaseUrl) return undefined;
  const policyPath = readCodexiaEnvironment('BACKUP_POLICY_FILE');
  if (!policyPath) throw new Error('Backup console requires CODEXIA_BACKUP_POLICY_FILE');
  const keyPath = readCodexiaEnvironment('BACKUP_PUBLIC_KEY_FILE');
  const publicKeyPem = keyPath ? readFileSync(keyPath, 'utf8') : undefined;
  const googleClientId = readCodexiaEnvironment('BACKUP_GOOGLE_CLIENT_ID');
  const googleClientSecret = readCodexiaEnvironment('BACKUP_GOOGLE_CLIENT_SECRET');
  if (Boolean(googleClientId) !== Boolean(googleClientSecret)) throw new Error('Google Drive OAuth client configuration is incomplete');
  if (publicKeyPem) {
    if (!publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Backup console requires an executor public key');
    backupCredentialKeyId(publicKeyPem);
  }
  const policy = backupPolicySchema.parse(JSON.parse(readFileSync(policyPath, 'utf8')));
  const pool = new Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 5_000, statement_timeout: 8_000 });
  pool.on('error', () => undefined);
  return {
    policy,
    store: new BackupConsoleStore(pool),
    ...(publicKeyPem ? { publicKeyPem } : {}),
    ...(policy.ownerManagedDestinations || (googleClientId && googleClientSecret)
      ? { googleDeviceFlow: new GoogleDriveDeviceFlow(googleClientId, googleClientSecret) }
      : {}),
    closeStoreOnShutdown: true,
  };
}

const path = '/api/console/backups';
const CSRF = httpContractLiteralHeader('backup_console_runs_post');
// Wire constraints (provider-specific shape, bucket/prefix/region/endpoint patterns, IDs) are owned by the generated TypeSpec schema.
type DraftCommon = {
  prefix: string;
  offVmPolicy: BackupDestination['offVmPolicy'];
  retentionRequest?: BackupDestination['retentionRequest'];
  schedule?: BackupDestination['schedule'];
  resticPassword: string;
  confirmed?: true;
  maintenanceWindow?: BackupDestination['maintenanceWindow'];
};
type S3DraftBody = DraftCommon & {
  provider: 's3-compatible';
  endpoint?: string;
  region?: string;
  bucket: string;
  credentialMode: 'operator-role' | 'sealed-access-key';
  addressing?: 'path-style' | 'virtual-hosted-style';
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
};
type SftpDraftBody = DraftCommon & {
  provider: 'sftp';
  host: string;
  port: number;
  username: string;
  hostKey?: string;
  credentialMode: 'sealed-sftp-key';
  sftpPrivateKey: string;
  sftpKeyPassphrase?: string;
};
type GoogleDriveDraftBody = DraftCommon & {
  provider: 'google-drive';
  credentialMode: 'google-device';
  googleFlowId: string;
};
type DraftBody = S3DraftBody | SftpDraftBody | GoogleDriveDraftBody;
const reject = (status: number, code: string): never => {
  throw new BackupConsoleError(status, code);
};
const invalid = () => reject(422, 'BACKUP_INPUT_INVALID');

function expectedRevision(request: FastifyRequest): number {
  const value = request.headers['if-match'];
  const match = typeof value === 'string' && /^"(0|[1-9][0-9]{0,9})"$/u.exec(value);
  if (!match || Number(match[1]) >= 2147483647) return reject(412, 'BACKUP_IF_MATCH_REQUIRED');
  return Number(match[1]);
}

export function registerBackupConsole(
  server: FastifyInstance,
  auth: Pick<ReturnType<typeof createBetterAuthRuntime>, 'checkOwnerSession' | 'toHeaders'>,
  options: BackupConsoleOptions | undefined,
  isDraining: () => boolean,
) {
  server.register(async app => {
    const wire = (operationId: string) => {
      const contract = httpContract.routes.find(route => route.operationId === `backup_console_${operationId}`);
      if (contract?.admission.kind !== 'backup' || contract.admission.reauth === undefined) {
        throw new Error('Backup HTTP operation admission is missing');
      }
      return { schema: contract.schema, attachValidation: true, config: { backupReauth: contract.admission.reauth } };
    };
    app.setErrorHandler((error, _request, reply) => {
      const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
      const failure =
        error instanceof BackupConsoleError
          ? error
          : status === 413 || status === 415
            ? new BackupConsoleError(status, 'BACKUP_INPUT_INVALID')
            : status === 400
              ? new BackupConsoleError(422, 'BACKUP_INPUT_INVALID')
              : new BackupConsoleError(503, 'BACKUP_CONTROL_PLANE_UNAVAILABLE');
      void reply.code(failure.status).send({ error: failure.code, code: failure.code });
    });
    app.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const write = request.method !== 'GET';
      const { backupReauth } = request.routeOptions.config;
      if (backupReauth === undefined) reject(503, 'BACKUP_CONTROL_PLANE_UNAVAILABLE');
      const result = await auth.checkOwnerSession(auth.toHeaders(request.raw.headers), { write, fresh: backupReauth === 'fresh' });
      if (result.status !== 200) reject(result.status, 'BACKUP_OWNER_SESSION_REQUIRED');
      if (write && request.headers[CSRF.name] !== CSRF.value) reject(403, 'BACKUP_CSRF_REQUIRED');
      if (write && isDraining()) reject(503, 'SHUTTING_DOWN');
      if (write && request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        reject(415, 'JSON_REQUIRED');
      }
      if (!options) reject(503, 'BACKUP_CONTROL_PLANE_UNAVAILABLE');
    });
    const configuration = () => options ?? reject(503, 'BACKUP_CONTROL_PLANE_UNAVAILABLE');
    const store = () => configuration().store;
    const requireCurrentRevision = async (revision: number) => {
      const current = await store().config();
      if (current.revision !== revision) reject(412, 'BACKUP_REVISION_CHANGED');
      return current;
    };
    app.get<{ Querystring: { requestId?: string } }>(`${path}/status`, wire('status_get'), async request => {
      if (request.validationError) return invalid();
      return store().status(request.query.requestId);
    });
    app.get(`${path}/config`, wire('config_get'), async (_request, reply) => {
      const config = await store().config();
      return reply.header('ETag', `"${config.revision}"`).send({
        ...config,
        scheduleWindowAvailable:
          configuration().policy.ownerManagedDestinations === true || configuration().policy.scheduleWindowId !== undefined,
        googleDriveAvailable: configuration().googleDeviceFlow !== undefined,
        googleClientRegistered: configuration().googleDeviceFlow?.hasRegisteredClient === true,
        ownerManagedDestinations: configuration().policy.ownerManagedDestinations === true,
      });
    });
    app.put<{ Body: DraftBody }>(`${path}/config/draft`, { ...wire('config_draft_put'), bodyLimit: 16_384 }, async (request, reply) => {
      const expected = expectedRevision(request);
      if (request.validationError) return invalid();
      let freshlyAuthorized = false;
      const authorizeCredentialChange = async () => {
        if (freshlyAuthorized) return;
        const { backupReauth } = request.routeOptions.config;
        if (backupReauth !== 'credentials') reject(503, 'BACKUP_CONTROL_PLANE_UNAVAILABLE');
        const freshOwner = await auth.checkOwnerSession(auth.toHeaders(request.raw.headers), { write: true, fresh: true });
        if (freshOwner.status !== 200) reject(freshOwner.status, 'BACKUP_OWNER_SESSION_REQUIRED');
        freshlyAuthorized = true;
      };
      const { confirmed, ...draft } = request.body;
      const ownerManaged = configuration().policy.ownerManagedDestinations === true;
      if (ownerManaged && (confirmed !== true || !maintenanceWindow.safeParse(draft.maintenanceWindow).success)) return invalid();
      if (ownerManaged) await authorizeCredentialChange();
      if (!/^[\x21-\x7e]{32,512}$/u.test(draft.resticPassword)) return reject(422, 'BACKUP_RESTIC_PASSWORD_REQUIRED');
      const publicKey = configuration().publicKeyPem;
      if (!publicKey) return reject(503, 'BACKUP_EXECUTOR_KEY_UNAVAILABLE');
      let destination: BackupDestination;
      let credential: Parameters<typeof sealBackupCredential>[1];
      if (draft.provider === 'sftp') {
        const { provider, resticPassword, schedule, sftpPrivateKey, sftpKeyPassphrase, hostKey, ...fields } = draft;
        const matchingRule = configuration().policy.destinations.find(
          (rule): rule is Extract<BackupPolicy['destinations'][number], { provider: 'sftp' }> =>
            rule.provider === 'sftp' &&
            rule.host === fields.host &&
            rule.port === fields.port &&
            rule.username === fields.username &&
            (rule.prefix === fields.prefix || fields.prefix.startsWith(`${rule.prefix}/`)),
        );
        const approvedKey = ownerManaged ? (hostKey ?? matchingRule?.hostKey) : matchingRule?.hostKey;
        if (!approvedKey || !sftpHostKey.safeParse(approvedKey).success) return reject(422, 'BACKUP_DESTINATION_NOT_ALLOWED');
        destination = {
          ...fields,
          provider,
          hostKey: approvedKey,
          schedule: schedule ?? 'disabled',
        };
        credential = { sftpPrivateKey, ...(sftpKeyPassphrase ? { sftpKeyPassphrase } : {}), resticPassword };
      } else if (draft.provider === 'google-drive') {
        const { provider, resticPassword, schedule, googleFlowId, credentialMode: _credentialMode, ...fields } = draft;
        const flow = configuration().googleDeviceFlow;
        if (!flow) return reject(503, 'BACKUP_GOOGLE_OAUTH_UNAVAILABLE');
        const prefixRule =
          ownerManaged ||
          configuration().policy.destinations.some(
            rule =>
              rule.provider === 'google-drive' &&
              rule.credentialModes.includes('google-device') &&
              (rule.prefix === fields.prefix || fields.prefix.startsWith(`${rule.prefix}/`)),
          );
        if (!prefixRule) return reject(422, 'BACKUP_DESTINATION_NOT_ALLOWED');
        await requireCurrentRevision(expected);
        let googleCredential: ReturnType<typeof flow.consume>;
        try {
          googleCredential = flow.consume(ownerDeviceBinding(request.headers.cookie), expected, googleFlowId);
        } catch {
          return reject(409, 'BACKUP_GOOGLE_AUTHORIZATION_REQUIRED');
        }
        destination = {
          ...fields,
          provider,
          folderId: googleCredential.folderId,
          folderName: googleCredential.folderName,
          credentialMode: 'google-device',
          schedule: schedule ?? 'disabled',
        };
        if (!allowedBackupDestination(destination, configuration().policy)) return reject(422, 'BACKUP_DESTINATION_NOT_ALLOWED');
        credential = {
          googleClientId: googleCredential.clientId,
          googleClientSecret: googleCredential.clientSecret,
          googleAccessToken: googleCredential.accessToken,
          googleRefreshToken: googleCredential.refreshToken,
          googleTokenExpiry: googleCredential.expiry,
          resticPassword,
        };
      } else {
        const { accessKeyId, secretAccessKey, sessionToken, resticPassword, endpoint, region: inputRegion, ...fields } = draft;
        const destinationRegion = inputRegion ?? 'us-east-1';
        destination = {
          ...fields,
          region: destinationRegion,
          endpoint: endpoint ?? invalid(),
          addressing: 'path-style',
          schedule: fields.schedule ?? 'disabled',
        };
        if (fields.credentialMode === 'sealed-access-key' && (!accessKeyId || !secretAccessKey)) return invalid();
        if (fields.credentialMode === 'operator-role' && (accessKeyId || secretAccessKey || sessionToken)) return invalid();
        if (Boolean(accessKeyId) !== Boolean(secretAccessKey) || (sessionToken && fields.credentialMode !== 'sealed-access-key'))
          return invalid();
        credential = {
          ...(accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : {}),
          ...(sessionToken ? { sessionToken } : {}),
          resticPassword,
        };
      }
      if (!allowedBackupDestination(destination, configuration().policy)) return reject(422, 'BACKUP_DESTINATION_NOT_ALLOWED');
      const envelope: SealedBackupCredential = sealBackupCredential(publicKey, credential, backupCredentialBinding(destination));
      const config = await store().saveDraft(expected, destination, authorizeCredentialChange, envelope);
      return reply.header('ETag', `"${config.revision}"`).send({
        ...config,
        scheduleWindowAvailable:
          configuration().policy.ownerManagedDestinations === true || configuration().policy.scheduleWindowId !== undefined,
        googleDriveAvailable: configuration().googleDeviceFlow !== undefined,
        googleClientRegistered: configuration().googleDeviceFlow?.hasRegisteredClient === true,
        ownerManagedDestinations: configuration().policy.ownerManagedDestinations === true,
      });
    });
    app.post<{ Body: { revision: number; clientId?: string; clientSecret?: string } }>(
      `${path}/google/device`,
      { ...wire('google_device_post'), bodyLimit: 4096 },
      async (request, reply) => {
        if (request.validationError) return invalid();
        const flow = configuration().googleDeviceFlow;
        if (!flow) return reject(503, 'BACKUP_GOOGLE_OAUTH_UNAVAILABLE');
        const current = await requireCurrentRevision(request.body.revision);
        const ownerBinding = ownerDeviceBinding(request.headers.cookie);
        const { clientId, clientSecret } = request.body;
        if (Boolean(clientId) !== Boolean(clientSecret) || (clientId && !configuration().policy.ownerManagedDestinations)) return invalid();
        let created: Awaited<ReturnType<typeof flow.start>>;
        try {
          const currentDrive = [current.draft, current.active].find(candidate => candidate?.provider === 'google-drive');
          const folder =
            currentDrive?.provider === 'google-drive'
              ? { folderName: currentDrive.folderName, folderId: currentDrive.folderId }
              : { folderName: `codexia-${randomUUID()}` };
          created = await flow.start(
            ownerBinding,
            request.body.revision,
            folder,
            clientId && clientSecret ? { clientId, clientSecret } : undefined,
          );
        } catch (error) {
          if (error instanceof GoogleDevicePendingError) return reject(409, 'BACKUP_GOOGLE_FLOW_IN_PROGRESS');
          return reject(503, 'BACKUP_GOOGLE_AUTHORIZATION_UNAVAILABLE');
        }
        try {
          await requireCurrentRevision(request.body.revision);
        } catch (error) {
          try {
            flow.cancel(ownerBinding, request.body.revision, created.flowId);
          } catch {
            // A concurrent cancellation already removed the transient flow.
          }
          throw error;
        }
        return reply.code(202).send(created);
      },
    );
    app.post<{ Params: { flowId: string }; Body: { revision: number } }>(
      `${path}/google/device/:flowId/poll`,
      { ...wire('google_device_poll_post'), bodyLimit: 4096 },
      async (request, reply) => {
        if (request.validationError) return invalid();
        const flow = configuration().googleDeviceFlow;
        if (!flow) return reject(503, 'BACKUP_GOOGLE_OAUTH_UNAVAILABLE');
        await requireCurrentRevision(request.body.revision);
        const ownerBinding = ownerDeviceBinding(request.headers.cookie);
        try {
          const result = await flow.poll(ownerBinding, request.body.revision, request.params.flowId, () =>
            requireCurrentRevision(request.body.revision),
          );
          try {
            await requireCurrentRevision(request.body.revision);
          } catch (error) {
            try {
              flow.cancel(ownerBinding, request.body.revision, request.params.flowId);
            } catch {
              // The flow may already be terminal or canceled.
            }
            throw error;
          }
          return reply.send(result);
        } catch (error) {
          if (error instanceof BackupConsoleError) {
            try {
              flow.cancel(ownerBinding, request.body.revision, request.params.flowId);
            } catch {
              // A concurrent cancellation may already have removed the flow.
            }
            throw error;
          }
          return reject(503, 'BACKUP_GOOGLE_AUTHORIZATION_UNAVAILABLE');
        }
      },
    );
    app.post<{ Params: { flowId: string }; Body: { revision: number } }>(
      `${path}/google/device/:flowId/cancel`,
      { ...wire('google_device_cancel_post'), bodyLimit: 4096 },
      async (request, reply) => {
        if (request.validationError) return invalid();
        const flow = configuration().googleDeviceFlow;
        if (!flow) return reject(503, 'BACKUP_GOOGLE_OAUTH_UNAVAILABLE');
        try {
          flow.cancel(ownerDeviceBinding(request.headers.cookie), request.body.revision, request.params.flowId);
          return reply.code(204).send();
        } catch {
          return reject(404, 'BACKUP_GOOGLE_FLOW_NOT_FOUND');
        }
      },
    );
    app.get<{ Params: { probeId: string } }>(`${path}/config/probes/:probeId`, wire('config_probe_get'), async request => {
      if (request.validationError) return reject(404, 'BACKUP_PROBE_NOT_FOUND');
      return store().probe(request.params.probeId);
    });
    for (const kind of ['probe', 'activate', 'disable'] as const) {
      const leaf = kind === 'probe' ? 'probes' : kind;
      app.post<{ Body: { revision: number; probeId?: string } }>(
        `${path}/config/${leaf}`,
        { ...wire(`config_${leaf}_post`), bodyLimit: 4096 },
        async (request, reply) => {
          if (request.validationError) return invalid();
          const id = request.headers['idempotency-key'];
          if (typeof id !== 'string') return invalid();
          const { revision, probeId } = request.body;
          const operation = await store().enqueue(kind, id, revision, kind === 'activate' ? probeId : undefined);
          return reply.code(202).send({
            [kind === 'probe' ? 'probeId' : 'operationId']: operation.id,
            requestId: operation.request_id,
            state: 'queued',
            status: operation.state,
            phase: kind,
            createdAt: operation.created_at.toISOString(),
            observedAt: operation.observed_at.toISOString(),
            reasonCode: operation.reason_code,
          });
        },
      );
    }
    app.post<{ Body: { maintenanceWindowId: string } }>(
      `${path}/runs`,
      { ...wire('runs_post'), bodyLimit: 4096 },
      async (request, reply) => {
        if (request.validationError) return invalid();
        const requestId = request.headers['idempotency-key'];
        if (typeof requestId !== 'string') return invalid();
        const { maintenanceWindowId } = request.body;
        const previous = await store().existingRun(requestId, maintenanceWindowId);
        const current = previous ? null : await store().config();
        if (
          !previous &&
          !allowedBackupMaintenanceWindow(configuration().policy, maintenanceWindowId, new Date(), current?.active?.maintenanceWindow)
        )
          return reject(409, 'BACKUP_MAINTENANCE_WINDOW_CLOSED');
        const run = await store().enqueueRun(requestId, maintenanceWindowId);
        return reply.code(202).send({ runId: run.id, state: 'queued', createdAt: run.created_at.toISOString() });
      },
    );
    app.get<{ Querystring: { cursor?: string; limit?: number } }>(`${path}/runs`, wire('runs_get'), async request => {
      if (request.validationError) return invalid();
      return store().listRuns(request.query.cursor, request.query.limit);
    });
    app.get<{ Params: { runId: string } }>(`${path}/runs/:runId`, wire('run_get'), async request => {
      if (request.validationError) return reject(404, 'BACKUP_RUN_NOT_FOUND');
      return store().run(request.params.runId);
    });
    app.get(`${path}/recovery`, wire('recovery_get'), async () => store().recovery());
  });
}
