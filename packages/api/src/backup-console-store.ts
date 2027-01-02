import { createHash, randomUUID } from 'node:crypto';
import { runClientTransaction } from '@codexia/persistence-postgres';
import type { Pool, PoolClient } from 'pg';

import { readQueryAsset } from './query-assets.js';

const SQL_BACKUP_TRANSACTION_SELECT_STATEMENT = readQueryAsset('backup-console-store/backup-transaction-select-statement');
const SQL_ENQUEUE_RUN_SELECT_OPERATIONS = readQueryAsset('backup-console/has-pending-operations');
const SQL_ENQUEUE_RUN_SELECT_RUNS = readQueryAsset('backup-console/has-pending-runs');
const SQL_ENQUEUE_RUN_INSERT_RUNS = readQueryAsset('backup-console-store/enqueue-run-insert-runs');
const SQL_EXISTING_RUN_SELECT_RUNS = readQueryAsset('backup-console-store/existing-run-select-runs');
const SQL_LIST_RUNS_SELECT_RUNS = readQueryAsset('backup-console-store/list-runs-select-runs');
const SQL_LIST_RUNS_PAGE_AFTER_CURSOR = readQueryAsset('backup-console-store/list-runs-page-after-cursor');
const SQL_RUN_SELECT_RUNS = readQueryAsset('backup-console-store/run-select-runs');
const SQL_RECOVERY_SELECT_RESTORE_DRILLS = readQueryAsset('backup-console-store/recovery-select-restore-drills');
const SQL_RECOVERY_SELECT_RUNS = readQueryAsset('backup-console-store/recovery-select-runs');
const SQL_READ_STATE = readQueryAsset('backup-console-store/read-state');
const SQL_READ_REVISION = readQueryAsset('backup-console-store/read-revision');
const SQL_READ_OPERATION = readQueryAsset('backup-console-store/read-operation');
const SQL_READ_CURRENT_PROBE = readQueryAsset('backup-console-store/read-current-probe');
const SQL_STATUS = readQueryAsset('backup-console-store/status');
const SQL_SAVE_CREDENTIAL = readQueryAsset('backup-console-store/save-credential');
const SQL_SAVE_REVISION = readQueryAsset('backup-console-store/save-revision');
const SQL_UPDATE_DRAFT_REVISION = readQueryAsset('backup-console-store/update-draft-revision');
const SQL_INSERT_OPERATION = readQueryAsset('backup-console-store/insert-operation');
const SQL_FIND_OPERATION_BY_REQUEST = readQueryAsset('backup-console-store/find-operation-by-request');

export interface BackupMaintenanceWindow {
  id: string;
  timeZone: string;
  daysOfWeek: number[];
  start: string;
  durationMinutes: number;
}

interface BackupDestinationBase {
  prefix: string;
  offVmPolicy: 'required' | 'secondary';
  retentionRequest?: { generations?: number; days?: number };
  schedule: 'disabled' | 'maintenance-window';
  maintenanceWindow?: BackupMaintenanceWindow;
  /** User assertion only; never evidence that a restore succeeded. */
  resticPasswordStoredExternally?: true;
}

export interface S3BackupDestination extends BackupDestinationBase {
  provider: 's3-compatible';
  endpoint: string;
  region: string;
  bucket: string;
  addressing: 'path-style' | 'virtual-hosted-style';
  credentialMode: 'operator-role' | 'sealed-access-key';
}

export interface SftpBackupDestination extends BackupDestinationBase {
  provider: 'sftp';
  host: string;
  port: number;
  username: string;
  hostKey: string;
  /** Present when Codexia generated the dedicated key; the private half is only in the sealed credential. */
  publicKey?: string;
  credentialMode: 'sealed-sftp-key';
}

export interface GoogleDriveBackupDestination extends BackupDestinationBase {
  provider: 'google-drive';
  folderId: string;
  folderName: string;
  credentialMode: 'google-device';
}

export type BackupDestination = S3BackupDestination | SftpBackupDestination | GoogleDriveBackupDestination;

export const driveSetupDisabled = 'BACKUP_GOOGLE_DRIVE_SETUP_DISABLED';

export function isBackupDriveActivationDisabled(provider: BackupDestination['provider'], current: boolean): boolean {
  return provider === 'google-drive' && !current;
}

type Kind = 'probe' | 'activate' | 'disable';
type Phase = 'QUEUED' | 'RUNNING' | 'PASSED' | 'FAILED' | 'BLOCKED' | 'APPLIED';
export interface BackupOperation {
  id: string;
  request_id: string;
  revision: number;
  kind: Kind;
  probe_id: string | null;
  state: Phase;
  reason_code: string | null;
  evidence: Record<string, unknown> | null;
  created_at: Date;
  observed_at: Date;
}
export type BackupRunState = 'QUEUED' | 'RUNNING' | 'UNKNOWN' | 'FAILED' | 'BLOCKED' | 'REMOTE_VERIFIED';
export interface BackupRun {
  id: string;
  request_id: string;
  kind: 'manual' | 'scheduled' | 'deploy';
  revision: number | null;
  maintenance_window_id: string | null;
  state: BackupRunState;
  phase: string;
  reason_code: string | null;
  source_sha: string | null;
  image_digest: string | null;
  candidate_source_sha: string | null;
  candidate_image_digest: string | null;
  manifest_sha256: string | null;
  evidence: Record<string, unknown> | null;
  created_at: Date;
  observed_at: Date;
}
export interface BackupRevision {
  revision: number;
  destination: BackupDestination;
  credential_id: string | null;
  key_id: string | null;
}
interface State {
  draft_revision: number | null;
  active_revision: number | null;
  applied_at: Date | null;
  active_usable: boolean;
  active_health: 'ready' | 'degraded' | 'unknown';
  executor_key_ids: string[];
  executor_operator_origin: string | null;
  run_executor_enabled: boolean;
}

export class BackupConsoleError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const unavailable = () => new BackupConsoleError(503, 'BACKUP_CONTROL_PLANE_UNAVAILABLE');
const stale = () => new BackupConsoleError(412, 'BACKUP_REVISION_CHANGED');
const conflict = (code: string) => new BackupConsoleError(409, code);
const mutationLock = 66501;
export const backupProbeLifetimeSeconds = 15 * 60;

export async function backupTransaction<T>(client: PoolClient, action: () => Promise<T>, onDiscard?: () => void): Promise<T> {
  return runClientTransaction(
    client,
    async () => {
      await client.query(SQL_BACKUP_TRANSACTION_SELECT_STATEMENT, [mutationLock]);
      return action();
    },
    { releaseClient: false, onDiscard },
  );
}

export async function readBackupState(client: Pool | PoolClient): Promise<State> {
  const {
    rows: [state],
  } = await client.query<State>(SQL_READ_STATE);
  if (!state) throw unavailable();
  return state;
}

export async function readBackupRevision(client: Pool | PoolClient, revision: number | null) {
  if (revision === null) return null;
  const {
    rows: [result],
  } = await client.query<BackupRevision>(SQL_READ_REVISION, [revision]);
  return result ?? null;
}

export async function readBackupOperation(client: Pool | PoolClient, id: string) {
  const {
    rows: [result],
  } = await client.query<BackupOperation>(SQL_READ_OPERATION, [id]);
  return result ?? null;
}

export async function readCurrentBackupProbe(client: PoolClient, id: string, revision: number) {
  const {
    rows: [operation],
  } = await client.query<BackupOperation>(SQL_READ_CURRENT_PROBE, [id, revision, backupProbeLifetimeSeconds]);
  return operation;
}

export function backupRetentionProven(
  retention: BackupDestination['retentionRequest'],
  evidence: { retentionPolicyDryRun?: unknown } | null | undefined,
) {
  return retention?.days === undefined && retention?.generations === undefined ? true : evidence?.retentionPolicyDryRun === true;
}

function viewOperation(operation: BackupOperation | null) {
  if (!operation) return null;
  return {
    operationId: operation.id,
    requestId: operation.request_id,
    revision: operation.revision,
    status: operation.state,
    phase: operation.kind,
    reasonCode: operation.reason_code,
    evidence: operation.evidence,
    observedAt: operation.observed_at.toISOString(),
  };
}

function viewRevision(row: BackupRevision | null, state: State) {
  if (!row) return null;
  if (row.destination.provider === 'sftp') {
    const { hostKey: _hostKey, ...destination } = row.destination;
    const hostKeyFingerprint = storedSftpHostKeyFingerprint(row.destination.hostKey);
    return {
      ...destination,
      ...(hostKeyFingerprint ? { hostKeyFingerprint } : {}),
      ...(destination.publicKey ? { publicKeyFingerprint: publicKeyFingerprint(destination.publicKey) } : {}),
      resticPasswordStoredExternally: row.destination.resticPasswordStoredExternally === true,
      endpoint: null,
      region: null,
      bucket: null,
      addressing: null,
      revision: row.revision,
      credentialConfigured: Boolean(row.key_id && state.executor_key_ids.includes(row.key_id)),
    };
  }
  if (row.destination.provider === 'google-drive') {
    return {
      ...row.destination,
      resticPasswordStoredExternally: row.destination.resticPasswordStoredExternally === true,
      endpoint: null,
      region: null,
      bucket: null,
      addressing: null,
      revision: row.revision,
      credentialConfigured: Boolean(row.key_id && state.executor_key_ids.includes(row.key_id)),
    };
  }
  const { endpoint, bucket, ...destination } = row.destination;
  return {
    ...destination,
    resticPasswordStoredExternally: row.destination.resticPasswordStoredExternally === true,
    endpoint: `${new URL(endpoint).protocol}//[redacted]`,
    bucket: `${bucket.slice(0, 2)}…`,
    revision: row.revision,
    credentialConfigured:
      row.destination.credentialMode === 'operator-role'
        ? state.executor_operator_origin === row.destination.endpoint
        : Boolean(row.key_id && state.executor_key_ids.includes(row.key_id)),
  };
}

/** OpenSSH SHA256 fingerprint of the pinned public key blob (the key is never returned). */
export function sshHostKeyFingerprint(hostKey: string) {
  const parts = hostKey.trim().split(/\s+/u);
  const [algorithm, encoded] = parts;
  const blob = Buffer.from(encoded ?? '', 'base64');
  if (
    parts.length !== 2 ||
    !/^ssh-(?:ed25519|rsa|ecdsa-sha2-nistp256)$/u.test(algorithm ?? '') ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded ?? '') ||
    blob.length < 5 ||
    blob.toString('base64').replace(/=+$/u, '') !== (encoded ?? '').replace(/=+$/u, '')
  ) {
    throw new Error('Pinned SFTP host key is invalid');
  }
  const algorithmLength = blob.readUInt32BE(0);
  if (
    algorithmLength === 0 ||
    algorithmLength > 64 ||
    algorithmLength + 4 > blob.length ||
    blob.subarray(4, 4 + algorithmLength).toString('ascii') !== algorithm
  ) {
    throw new Error('Pinned SFTP host key algorithm is invalid');
  }
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '')}`;
}

const publicKeyFingerprint = (publicKey: string) => sshHostKeyFingerprint(publicKey.split(' ', 2).join(' '));

function storedSftpHostKeyFingerprint(hostKey: string) {
  try {
    return sshHostKeyFingerprint(hostKey);
  } catch {
    return undefined;
  }
}

/** Whether a dispatch has published anything it can do since the last restore reconciliation withdrew it. */
function hasExecutor(state: State) {
  return state.run_executor_enabled || state.executor_key_ids.length > 0;
}

export class BackupConsoleStore {
  constructor(
    private readonly pool: Pool,
    private readonly wake: () => Promise<void> = async () => {},
  ) {}

  close() {
    return this.pool.end();
  }

  async config(client: Pool | PoolClient = this.pool) {
    const state = await readBackupState(client);
    const draft = viewRevision(await readBackupRevision(client, state.draft_revision), state);
    const active = viewRevision(await readBackupRevision(client, state.active_revision), state);
    const current = draft ?? active;
    const s3 = current && current.provider !== 'sftp' && current.provider !== 'google-drive' ? current : null;
    return {
      provider: current?.provider ?? null,
      endpoint: s3?.endpoint ?? null,
      region: s3?.region ?? null,
      bucket: s3?.bucket ?? null,
      prefix: current?.prefix ?? null,
      credentialConfigured: current?.credentialConfigured ?? false,
      revision: state.draft_revision ?? 0,
      draft,
      active,
    };
  }

  async status(requestId?: string) {
    const {
      rows: [state],
    } = await this.pool.query<
      State & {
        operation: Record<string, unknown> | null;
        run: BackupRun | null;
        last_verified_run: BackupRun | null;
        last_restore_drill: Record<string, unknown> | null;
        stalled: boolean;
      }
    >(SQL_STATUS, [requestId ?? null]);
    if (!state) throw unavailable();
    if (requestId && !state.operation && !state.run) throw new BackupConsoleError(404, 'BACKUP_OPERATION_NOT_FOUND');
    return {
      activeRevision: state.active_revision,
      enabled: state.active_revision !== null,
      status: state.active_revision === null ? 'DISABLED' : 'ACTIVE',
      degraded:
        state.stalled ||
        (state.active_revision !== null && (!hasExecutor(state) || !state.active_usable || state.active_health !== 'ready')),
      appliedAt: state.applied_at?.toISOString() ?? null,
      lastVerifiedOffVmBackup: state.last_verified_run ? viewRun(state.last_verified_run) : 'unknown',
      restoreDrill: state.last_restore_drill ?? 'unknown',
      staging: 'unknown',
      ...(state.operation ? { operation: state.operation } : {}),
      ...(state.run ? { run: viewRun(state.run) } : {}),
    };
  }

  async saveDraft(
    expected: number,
    destination: BackupDestination,
    authorizeCredentialChange: () => Promise<void>,
    envelope?: { keyId: string },
  ) {
    return this.mutate(async client => {
      const state = await readBackupState(client);
      if ((state.draft_revision ?? 0) !== expected) throw stale();
      const previous = await readBackupRevision(client, state.draft_revision);
      // Select the effective credential under the same revision check and mutation lock as the write.
      const sameSealedTarget =
        previous &&
        previous.destination.provider === destination.provider &&
        destination.credentialMode !== 'operator-role' &&
        backupCredentialTarget(previous.destination) === backupCredentialTarget(destination);
      let operatorCredentialChanged = false;
      if (destination.credentialMode === 'operator-role') {
        if (previous?.destination.provider !== 's3-compatible') {
          operatorCredentialChanged = true;
        } else {
          operatorCredentialChanged =
            previous.destination.provider !== destination.provider || previous.destination.endpoint !== destination.endpoint;
        }
      }
      if (envelope || previous?.destination.credentialMode !== destination.credentialMode || operatorCredentialChanged) {
        await authorizeCredentialChange();
      }
      let credentialId: string | null = null;
      let keyId: string | null = null;
      if (envelope) {
        credentialId = randomUUID();
        keyId = envelope.keyId;
        await client.query(SQL_SAVE_CREDENTIAL, [credentialId, envelope]);
      } else if (sameSealedTarget && previous) {
        credentialId = previous.credential_id;
        keyId = previous.key_id;
      }
      if (destination.credentialMode !== 'operator-role' && !credentialId) {
        throw new BackupConsoleError(422, 'BACKUP_CREDENTIAL_REQUIRED');
      }
      const revision = expected + 1;
      await client.query(SQL_SAVE_REVISION, [revision, destination, credentialId, keyId]);
      await client.query(SQL_UPDATE_DRAFT_REVISION, [revision]);
      return this.config(client);
    });
  }

  async probe(id: string) {
    const operation = await readBackupOperation(this.pool, id);
    if (operation?.kind !== 'probe') throw new BackupConsoleError(404, 'BACKUP_PROBE_NOT_FOUND');
    return { ...viewOperation(operation), probeId: operation.id };
  }

  async enqueueRun(requestId: string, maintenanceWindowId: string): Promise<BackupRun> {
    return this.accept(async client => {
      const existing = await this.existingRun(requestId, maintenanceWindowId, client);
      if (existing) {
        return existing;
      }
      const state = await readBackupState(client);
      if (!state.run_executor_enabled) throw new BackupConsoleError(503, 'BACKUP_EXECUTOR_UNAVAILABLE');
      const settings = await readBackupRevision(client, state.active_revision);
      if (!settings) throw conflict('BACKUP_DESTINATION_MISSING');
      if (!state.active_usable || state.active_health !== 'ready') throw conflict('BACKUP_DESTINATION_UNAVAILABLE');
      const { rowCount: operationCount } = await client.query(SQL_ENQUEUE_RUN_SELECT_OPERATIONS);
      const { rowCount: runCount } = await client.query(SQL_ENQUEUE_RUN_SELECT_RUNS);
      if (operationCount || runCount) throw conflict('BACKUP_OPERATION_IN_PROGRESS');
      const {
        rows: [run],
      } = await client.query<BackupRun>(SQL_ENQUEUE_RUN_INSERT_RUNS, [randomUUID(), requestId, state.active_revision, maintenanceWindowId]);
      if (!run) throw unavailable();
      return run;
    });
  }

  async existingRun(requestId: string, maintenanceWindowId: string, client: Pool | PoolClient = this.pool) {
    const {
      rows: [existing],
    } = await client.query<BackupRun>(SQL_EXISTING_RUN_SELECT_RUNS, [requestId]);
    if (existing && (existing.kind !== 'manual' || existing.maintenance_window_id !== maintenanceWindowId))
      throw conflict('BACKUP_REQUEST_REUSED');
    return existing ?? null;
  }

  async listRuns(cursor?: string, limit = 50) {
    if (cursor) {
      const { rowCount } = await this.pool.query(SQL_LIST_RUNS_SELECT_RUNS, [cursor]);
      if (!rowCount) throw new BackupConsoleError(422, 'BACKUP_CURSOR_INVALID');
    }
    const { rows } = await this.pool.query<BackupRun>(SQL_LIST_RUNS_PAGE_AFTER_CURSOR, [cursor ?? null, limit + 1]);
    const page = rows.slice(0, limit);
    return { runs: page.map(viewRun), nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null };
  }

  async run(id: string) {
    const {
      rows: [run],
    } = await this.pool.query<BackupRun>(SQL_RUN_SELECT_RUNS, [id]);
    if (!run) throw new BackupConsoleError(404, 'BACKUP_RUN_NOT_FOUND');
    return viewRun(run);
  }

  async recovery() {
    const {
      rows: [drill],
    } = await this.pool.query<{
      run_id: string;
      source_sha: string;
      manifest_sha256: string;
      receipt_sha256: string;
      observed_at: Date;
      api_ready: boolean;
    }>(SQL_RECOVERY_SELECT_RESTORE_DRILLS);
    const {
      rows: [latest],
    } = await this.pool.query<{ id: string; source_sha: string | null; manifest_sha256: string | null; observed_at: Date }>(
      SQL_RECOVERY_SELECT_RUNS,
    );
    const evidence = drill
      ? {
          status: drill.api_ready ? 'DRILL_PASSED' : 'partial',
          runId: drill.run_id,
          sourceSha: drill.source_sha,
          manifestSha256: drill.manifest_sha256,
          receiptSha256: drill.receipt_sha256,
          observedAt: drill.observed_at.toISOString(),
        }
      : null;
    const current = Boolean(drill && latest && drill.run_id === latest.id && drill.manifest_sha256 === latest.manifest_sha256);
    const missingConditions = [
      ...(!latest ? ['verified_off_vm_backup'] : []),
      ...(!current ? ['independent_restore_drill_for_latest_backup'] : []),
      ...(current && !drill?.api_ready ? ['candidate_api_readiness'] : []),
    ];
    return {
      status: current && evidence ? evidence.status : evidence ? 'stale' : 'unknown',
      restoreDrill: evidence ?? 'unknown',
      lastVerifiedOffVmBackup: latest
        ? {
            runId: latest.id,
            sourceSha: latest.source_sha,
            manifestSha256: latest.manifest_sha256,
            observedAt: latest.observed_at.toISOString(),
          }
        : 'unknown',
      missingConditions,
    };
  }

  async enqueue(kind: Kind, requestId: string, revision: number, probeId?: string): Promise<BackupOperation> {
    return this.accept(async client => {
      const existing = await this.request(requestId, client);
      if (existing) {
        if (existing.kind !== kind || existing.revision !== revision || existing.probe_id !== (probeId ?? null)) {
          throw conflict('BACKUP_REQUEST_REUSED');
        }
        return existing;
      }
      const state = await readBackupState(client);
      const current = kind === 'disable' ? state.active_revision : state.draft_revision;
      if (current !== revision) throw kind === 'probe' ? stale() : conflict('BACKUP_REVISION_CHANGED');
      const settings = await readBackupRevision(client, current);
      if (!settings) throw conflict('BACKUP_DESTINATION_MISSING');
      if (kind === 'activate') {
        if (isBackupDriveActivationDisabled(settings.destination.provider, state.active_revision === revision)) {
          throw conflict(driveSetupDisabled);
        }
        const probe = probeId ? await readCurrentBackupProbe(client, probeId, revision) : undefined;
        if (state.active_revision === revision || !probe) throw conflict('BACKUP_PROBE_REQUIRED');
        if (!backupRetentionProven(settings.destination.retentionRequest, probe.evidence)) {
          throw conflict('BACKUP_RETENTION_UNVERIFIED');
        }
      }
      const active = kind === 'activate' ? await readBackupRevision(client, state.active_revision) : null;
      if (active?.destination.offVmPolicy === 'required' && settings.destination.offVmPolicy === 'secondary') {
        throw conflict('BACKUP_REQUIRED_PROTECTION');
      }
      if (kind === 'disable' && settings.destination.offVmPolicy === 'required') {
        throw conflict('BACKUP_REQUIRED_PROTECTION');
      }
      const { rowCount: runCount } = await client.query(SQL_ENQUEUE_RUN_SELECT_RUNS);
      if (runCount) throw conflict('BACKUP_OPERATION_IN_PROGRESS');
      if (!hasExecutor(state)) throw new BackupConsoleError(503, 'BACKUP_EXECUTOR_UNAVAILABLE');
      if (
        kind !== 'disable' &&
        (settings.destination.credentialMode === 'operator-role'
          ? state.executor_operator_origin !== settings.destination.endpoint
          : !settings.key_id || !state.executor_key_ids.includes(settings.key_id))
      ) {
        throw conflict('BACKUP_CREDENTIAL_UNAVAILABLE');
      }
      const { rowCount } = await client.query(SQL_ENQUEUE_RUN_SELECT_OPERATIONS);
      if (rowCount) throw conflict('BACKUP_OPERATION_IN_PROGRESS');
      const {
        rows: [operation],
      } = await client.query<BackupOperation>(SQL_INSERT_OPERATION, [randomUUID(), requestId, kind, revision, probeId ?? null]);
      if (!operation) throw unavailable();
      return operation;
    });
  }

  private async request(requestId: string, client: Pool | PoolClient = this.pool) {
    const {
      rows: [result],
    } = await client.query<BackupOperation>(SQL_FIND_OPERATION_BY_REQUEST, [requestId]);
    return result ?? null;
  }

  /** Commit a request (or find its earlier acceptance, so a resend also wakes), then hint the host. */
  private async accept<T>(action: (client: PoolClient) => Promise<T>) {
    const accepted = await this.mutate(action);
    await this.wake();
    return accepted;
  }

  private async mutate<T>(action: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    let discard = false;
    try {
      return await backupTransaction(
        client,
        () => action(client),
        () => {
          discard = true;
        },
      );
    } finally {
      client.release(discard);
    }
  }
}

function backupCredentialTarget(destination: BackupDestination) {
  return destination.provider === 'sftp'
    ? JSON.stringify([
        destination.provider,
        destination.host,
        destination.port,
        destination.username,
        destination.hostKey,
        destination.prefix,
      ])
    : destination.provider === 'google-drive'
      ? JSON.stringify([destination.provider, destination.folderId, destination.folderName, destination.prefix])
      : JSON.stringify([
          destination.provider,
          destination.endpoint,
          destination.region,
          destination.bucket,
          destination.prefix,
          destination.addressing,
        ]);
}

function viewRun(run: BackupRun) {
  const iso = (value: Date | string) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());
  return {
    runId: run.id,
    requestId: run.request_id,
    revision: run.revision,
    maintenanceWindowId: run.maintenance_window_id,
    status: run.state,
    phase: run.phase,
    reasonCode: run.reason_code,
    sourceSha: run.source_sha,
    imageDigest: run.image_digest,
    candidateSourceSha: run.candidate_source_sha,
    candidateImageDigest: run.candidate_image_digest,
    manifestSha256: run.manifest_sha256,
    offVmConfirmation: run.evidence,
    observedAt: iso(run.observed_at),
    createdAt: iso(run.created_at),
  };
}
