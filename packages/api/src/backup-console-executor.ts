import { execFile } from 'node:child_process';
import { createPublicKey, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import {
  allowedBackupDestination,
  type BackupPolicy,
  backupPolicySchema,
  resolveBackupMaintenanceWindow,
} from './backup-console-routes.js';
import {
  type BackupOperation,
  type BackupRevision,
  type BackupRun,
  backupTransaction,
  isBackupDriveActivationDisabled,
  readBackupRevision,
  readBackupState,
  readCurrentBackupProbe,
} from './backup-console-store.js';
import {
  type BackupCredential,
  backupCredentialBinding,
  backupCredentialKeyId,
  type SealedBackupCredential,
} from './backup-credential-envelope.js';
import { openBackupCredential } from './backup-credential-worker.js';
import { readCodexiaEnvironment } from './environment.js';

import { readQueryAsset } from './query-assets.js';

const SQL_PROCESS_NEXT_SELECT_STATEMENT = readQueryAsset('backup-console-executor/process-next-select-statement');
const SQL_PROCESS_NEXT_SELECT_RUNS = readQueryAsset('backup-console-executor/process-next-select-runs');
const SQL_PROCESS_NEXT_UPDATE_STATE = readQueryAsset('backup-console-executor/process-next-update-state');
const SQL_PROCESS_NEXT_UPDATE_OPERATIONS = readQueryAsset('backup-console-executor/process-next-update-operations');
const SQL_PROCESS_NEXT_SELECT_OPERATIONS = readQueryAsset('backup-console-executor/process-next-select-operations');
const SQL_GET_RUN_STATE = readQueryAsset('backup-console-executor/get-run-state');
const SQL_PROCESS_NEXT_UPDATE_RUNS = readQueryAsset('backup-console-executor/process-next-update-runs');
const SQL_PROCESS_NEXT_MARK_INTERRUPTED_RUNS_UNKNOWN = readQueryAsset('backup-console-executor/process-next-mark-interrupted-runs-unknown');
const SQL_PROCESS_NEXT_LOCK_OLDEST_QUEUED_RUN = readQueryAsset('backup-console-executor/process-next-lock-oldest-queued-run');
const SQL_PROCESS_NEXT_MARK_RUN_STARTING = readQueryAsset('backup-console-executor/process-next-mark-run-starting');
const SQL_PROCESS_NEXT_REQUEUE_RUN_AFTER_HOST_LOCK_BUSY = readQueryAsset(
  'backup-console-executor/process-next-requeue-run-after-host-lock-busy',
);
const SQL_PROCESS_NEXT_RECORD_RUNNER_INTERRUPTION = readQueryAsset('backup-console-executor/process-next-record-runner-interruption');
const SQL_PROCESS_NEXT_MARK_RUN_UNKNOWN_WITHOUT_RECEIPT = readQueryAsset(
  'backup-console-executor/process-next-mark-run-unknown-without-receipt',
);
const SQL_PROCESS_NEXT_RECORD_PROBE_HEALTH = readQueryAsset('backup-console-executor/process-next-record-probe-health');
const SQL_PROCESS_NEXT_APPLY_ACTIVE_REVISION = readQueryAsset('backup-console-executor/process-next-apply-active-revision');
const SQL_PROCESS_NEXT_RELEASE_ADVISORY_LOCK = readQueryAsset('backup-console-executor/process-next-release-advisory-lock');
const SQL_RUN_PROBE_SELECT_CREDENTIALS = readQueryAsset('backup-console/read-credential');
const SQL_RECORD_UPDATE_OPERATIONS = readQueryAsset('backup-console-executor/record-update-operations');

interface ProbeEvidence {
  bucketVersioning?: 'enabled' | 'disabled' | 'suspended' | 'unknown';
  objectLock?: 'enabled' | 'disabled' | 'unknown';
  defaultRetentionDays?: number | null;
  cleanupStatus?: 'removed' | 'orphaned_unique_probe_key' | 'retained_by_policy' | 'unknown_maybe_orphaned';
  retentionPolicyDryRun?: boolean;
}
type ProbeResult = { state: 'PASSED' | 'FAILED' | 'BLOCKED'; reason: string | null; evidence?: ProbeEvidence };
interface ExecutorOptions {
  pool: Pool;
  policy: BackupPolicy;
  privateKeys: ReadonlyMap<string, string>;
  operatorCredential?: { origin: string; credential: BackupCredential };
  probe: (revision: BackupRevision, credential: BackupCredential) => Promise<ProbeResult>;
  run?: (runId: string) => Promise<void>;
  recoverRuns?: () => Promise<void>;
  resticConfigDirectory?: string;
}

async function ensurePrivateBackupDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const metadata = await lstat(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o700) {
    throw new Error('Restic configuration directory is not private');
  }
}

async function installResticFile(path: string, value: string, comparable = (content: string) => content) {
  try {
    if (comparable(await readPrivateBackupFile(path)) === comparable(value)) return;
    throw new Error('Existing Restic revision does not match the approved configuration');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  const temporary = join(dirname(path), `.restic-${randomUUID()}`);
  const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(value, 'utf8');
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await file.close();
  try {
    await link(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/**
 * rclone records the shell it detected on an SFTP server in this file, and obscures a passphrase with a new salt each
 * time. Every dispatch installs the revision again, so only what the approved revision decides is compared.
 */
function approvedSftpConfig(content: string) {
  return content
    .replace(/^(?:shell_type|md5sum_command|sha1sum_command) = .*\n/gmu, '')
    .replace(/^key_file_pass = .*$/mu, 'key_file_pass = <obscured>')
    .trimEnd();
}

async function installRefreshableRcloneFile(path: string, value: string) {
  try {
    const existing = await readPrivateBackupFile(path);
    const replaceToken = (input: string) => input.replace(/^token\s*=\s*.*$/mu, 'token = <rclone-managed-token>');
    if (replaceToken(existing) !== replaceToken(value))
      throw new Error('Existing rclone Drive configuration does not match the approved revision');
    const tokenLine = existing.split('\n').find(line => /^token\s*=/u.test(line));
    if (!tokenLine) throw new Error('rclone Drive token is unavailable');
    const token = JSON.parse(tokenLine.slice(tokenLine.indexOf('=') + 1).trim()) as Record<string, unknown>;
    if (
      typeof token.access_token !== 'string' ||
      typeof token.refresh_token !== 'string' ||
      token.token_type !== 'Bearer' ||
      typeof token.expiry !== 'string' ||
      !Number.isFinite(Date.parse(token.expiry))
    ) {
      throw new Error('rclone Drive token configuration is invalid');
    }
    return;
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  await installResticFile(path, value);
}

function obscureRclonePassword(value: string) {
  return new Promise<string>((resolveResult, rejectResult) => {
    const child = execFile(
      join(process.env.HOME ?? '/home/codexia', '.local/bin/rclone'),
      ['obscure', '-'],
      { timeout: 10_000, maxBuffer: 4096, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } },
      (error, stdout) => {
        const obscured = stdout.trim();
        if (error || !/^[A-Za-z0-9+/]+=*$/u.test(obscured)) {
          rejectResult(new Error('rclone could not obscure the SFTP key passphrase'));
          return;
        }
        resolveResult(obscured);
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(value);
  });
}

// The release selector may use this runtime only with the bounded dispatch service.
export const backupDispatchMode = 'oneshot';
export const backupExecutorLock = 66502;
export const restoredBackupUnknownReason = 'restored_outcome_unknown';

/** Another holder owns the host or executor lock; the accepted request stays queued for a later dispatch. */
export class BackupBusyError extends Error {
  readonly code = 75;
}

export class BackupConsoleExecutor {
  private scheduleReconciled = false;

  constructor(private readonly options: ExecutorOptions) {}

  /** False when the active configuration could not be applied to this host, so no run was started. */
  get reconciled() {
    return this.scheduleReconciled;
  }

  async processNext(): Promise<boolean> {
    const { pool, privateKeys } = this.options;
    const client = await pool.connect();
    let locked = false;
    let discard = false;
    const transaction = <T>(action: () => Promise<T>) =>
      backupTransaction(client, action, () => {
        discard = true;
      });
    try {
      const { rows } = await client.query<{ locked: boolean }>(SQL_PROCESS_NEXT_SELECT_STATEMENT, [backupExecutorLock]);
      locked = rows[0]?.locked ?? false;
      if (!locked) throw new BackupBusyError('Another backup executor holds the lock');
      if (!this.scheduleReconciled) {
        try {
          const state = await readBackupState(client);
          const active = await readBackupRevision(client, state.active_revision);
          if (active) await this.installResticRevision(client, active);
          await this.reconcileSystemdSchedule(active);
          this.scheduleReconciled = true;
        } catch {
          // Keep the status and recovery operations available, but do not run backups before reconciliation.
        }
      }
      const unresolved = await client.query(SQL_PROCESS_NEXT_SELECT_RUNS, [restoredBackupUnknownReason]);
      if (unresolved.rowCount) return false;
      const operation = await transaction(async () => {
        const { active_revision } = await readBackupState(client);
        const active = await readBackupRevision(client, active_revision);
        const usable =
          this.scheduleReconciled &&
          active &&
          allowedBackupDestination(active.destination, this.options.policy) &&
          (active.destination.credentialMode === 'operator-role'
            ? this.options.operatorCredential?.origin === active.destination.endpoint
            : Boolean(active.key_id && privateKeys.has(active.key_id)));
        await client.query(SQL_PROCESS_NEXT_UPDATE_STATE, [
          [...privateKeys.keys()],
          Boolean(usable),
          this.options.operatorCredential?.origin ?? null,
          Boolean(this.options.run),
        ]);
        // A surviving RUNNING row is from an interrupted worker. Never infer success.
        await client.query(SQL_PROCESS_NEXT_UPDATE_OPERATIONS);
        const {
          rows: [queued],
        } = await client.query<BackupOperation>(SQL_PROCESS_NEXT_SELECT_OPERATIONS);
        if (queued) await this.record(client, queued.id, 'RUNNING', null);
        return queued;
      });
      if (!operation) {
        if (!this.scheduleReconciled || !this.options.run) return false;
        // The fixed host runner acquires the host lock and repairs its durable intent first.
        // Only after it reports idle can an unjournaled worker claim be retired safely.
        await this.options.recoverRuns?.();
        await transaction(async () => {
          await client.query(SQL_PROCESS_NEXT_UPDATE_RUNS);
          await client.query(SQL_PROCESS_NEXT_MARK_INTERRUPTED_RUNS_UNKNOWN);
        });
        const run = await transaction(async () => {
          const {
            rows: [queued],
          } = await client.query<BackupRun>(SQL_PROCESS_NEXT_LOCK_OLDEST_QUEUED_RUN);
          if (!queued) return null;
          await client.query(SQL_PROCESS_NEXT_MARK_RUN_STARTING, [queued.id]);
          return queued;
        });
        if (!run) return false;
        try {
          await this.options.run(run.id);
        } catch (error) {
          const code = (error as { code?: string | number }).code;
          const busy = code === 75 || code === '75';
          await transaction(async () => {
            if (busy) {
              const {
                rows: [current],
              } = await client.query<{ state: string }>(SQL_GET_RUN_STATE, [run.id]);
              if (current?.state === 'RUNNING') await client.query(SQL_PROCESS_NEXT_REQUEUE_RUN_AFTER_HOST_LOCK_BUSY, [run.id]);
            } else {
              // manualStart leaves the 'starting' phase before any writer is quiesced, so a failure still in
              // 'starting' proves no side effect began and is a definitive failure, not an unknown outcome.
              await client.query(SQL_PROCESS_NEXT_RECORD_RUNNER_INTERRUPTION, [run.id]);
            }
          });
          if (busy) throw new BackupBusyError('Backup host lock is busy');
          return true;
        }
        const {
          rows: [result],
        } = await client.query<{ state: string }>(SQL_GET_RUN_STATE, [run.id]);
        if (result?.state === 'RUNNING') {
          await client.query(SQL_PROCESS_NEXT_MARK_RUN_UNKNOWN_WITHOUT_RECEIPT, [run.id]);
        }
        return true;
      }
      const revision = await readBackupRevision(client, operation.revision);
      const before = await this.blockedReason(client, operation, revision);
      const activeState = await readBackupState(client);
      const previousActive = await readBackupRevision(client, activeState.active_revision);
      let verdict =
        before || !revision
          ? { state: 'BLOCKED' as const, reason: before ?? 'revision_missing' }
          : operation.kind === 'disable'
            ? { state: 'PASSED' as const, reason: null }
            : await (async () => {
                try {
                  await this.installResticRevision(client, revision);
                } catch {
                  return { state: 'BLOCKED' as const, reason: 'restic_configuration_failed' };
                }
                return this.runProbe(client, revision);
              })();
      if (operation.kind === 'activate' && verdict.state === 'PASSED' && revision) {
        this.scheduleReconciled = false;
        try {
          await this.installResticRevision(client, revision);
          await this.reconcileSystemdSchedule(revision);
        } catch {
          verdict = { state: 'BLOCKED', reason: 'backup_runtime_configuration_failed' };
        }
      }
      if (operation.kind === 'disable' && verdict.state === 'PASSED' && previousActive) {
        this.scheduleReconciled = false;
        try {
          await this.reconcileSystemdSchedule(null);
        } catch {
          verdict = { state: 'BLOCKED', reason: 'backup_schedule_disable_failed' };
        }
      }
      const applied = await transaction(async () => {
        const after = await this.blockedReason(client, operation, revision);
        const evidence = 'evidence' in verdict ? verdict.evidence : undefined;
        const blocked = after;
        if (blocked || verdict.state !== 'PASSED' || operation.kind === 'probe') {
          if (!blocked && operation.kind === 'probe') {
            await client.query(SQL_PROCESS_NEXT_RECORD_PROBE_HEALTH, [
              verdict.state === 'PASSED' ? 'ready' : 'degraded',
              operation.revision,
            ]);
          }
          await this.record(client, operation.id, blocked ? 'BLOCKED' : verdict.state, blocked ?? verdict.reason, evidence);
          return false;
        }
        // The executor owns the applied pointer. Commit the result and the pointer together.
        await client.query(
          SQL_PROCESS_NEXT_APPLY_ACTIVE_REVISION,
          operation.kind === 'activate' ? [operation.revision, 'ready'] : [null, 'unknown'],
        );
        await this.record(client, operation.id, 'APPLIED', null, evidence);
        return true;
      });
      if (applied) this.scheduleReconciled = true;
      return true;
    } finally {
      if (locked) {
        try {
          await client.query(SQL_PROCESS_NEXT_RELEASE_ADVISORY_LOCK, [backupExecutorLock]);
        } catch {
          discard = true;
        }
      }
      client.release(discard);
    }
  }

  private async blockedReason(client: PoolClient, operation: BackupOperation, revision: BackupRevision | null) {
    if (!revision) return 'revision_missing';
    const state = await readBackupState(client);
    if (operation.kind === 'disable') {
      if (state.active_revision !== operation.revision) return 'revision_changed';
      return revision.destination.offVmPolicy === 'required' ? 'required_protection' : null;
    }
    if (state.draft_revision !== operation.revision) return 'revision_changed';
    if (
      operation.kind === 'activate' &&
      isBackupDriveActivationDisabled(revision.destination.provider, state.active_revision === operation.revision)
    ) {
      return 'google_drive_setup_disabled';
    }
    if (!allowedBackupDestination(revision.destination, this.options.policy)) return 'destination_not_allowed';
    if (operation.kind === 'activate') {
      if (state.active_revision === operation.revision) return 'already_applied';
      const active = await readBackupRevision(client, state.active_revision);
      if (active?.destination.offVmPolicy === 'required' && revision.destination.offVmPolicy === 'secondary') {
        return 'required_protection';
      }
      if (!operation.probe_id || !(await readCurrentBackupProbe(client, operation.probe_id, operation.revision))) {
        return 'probe_expired';
      }
    }
    return null;
  }

  private async runProbe(client: PoolClient, revision: BackupRevision): Promise<ProbeResult> {
    const { operatorCredential } = this.options;
    let credential: BackupCredential | undefined;
    if (
      revision.destination.provider !== 'sftp' &&
      revision.destination.provider !== 'google-drive' &&
      operatorCredential?.origin === revision.destination.endpoint
    )
      credential = operatorCredential.credential;
    if (revision.destination.credentialMode !== 'operator-role') {
      try {
        const sealed = await this.readRevisionSecret(client, revision);
        if (revision.destination.credentialMode === 'sealed-access-key' && (!sealed?.accessKeyId || !sealed.secretAccessKey))
          return { state: 'BLOCKED', reason: 'credential_unavailable' };
        if (revision.destination.credentialMode === 'sealed-sftp-key' && !sealed?.sftpPrivateKey) {
          return { state: 'BLOCKED', reason: 'credential_unavailable' };
        }
        if (
          revision.destination.credentialMode === 'google-device' &&
          (!sealed?.googleClientId ||
            !sealed.googleClientSecret ||
            !sealed.googleAccessToken ||
            !sealed.googleRefreshToken ||
            !sealed.googleTokenExpiry)
        )
          return { state: 'BLOCKED', reason: 'credential_unavailable' };
        credential = {
          ...(sealed?.accessKeyId && sealed.secretAccessKey
            ? { accessKeyId: sealed.accessKeyId, secretAccessKey: sealed.secretAccessKey }
            : {}),
          ...(sealed?.sessionToken ? { sessionToken: sealed.sessionToken } : {}),
          ...(sealed?.sftpPrivateKey ? { sftpPrivateKey: sealed.sftpPrivateKey } : {}),
          ...(sealed?.googleClientId ? { googleClientId: sealed.googleClientId } : {}),
          ...(sealed?.googleClientSecret ? { googleClientSecret: sealed.googleClientSecret } : {}),
          ...(sealed?.googleAccessToken ? { googleAccessToken: sealed.googleAccessToken } : {}),
          ...(sealed?.googleRefreshToken ? { googleRefreshToken: sealed.googleRefreshToken } : {}),
          ...(sealed?.googleTokenExpiry ? { googleTokenExpiry: sealed.googleTokenExpiry } : {}),
        };
      } catch {
        return { state: 'BLOCKED', reason: 'credential_unavailable' };
      }
    }
    if (!credential) return { state: 'BLOCKED', reason: 'credential_unavailable' };
    return this.options.probe(revision, credential);
  }

  private async readRevisionSecret(client: PoolClient, revision: BackupRevision) {
    if (!revision.key_id || !revision.credential_id) return null;
    const key = this.options.privateKeys.get(revision.key_id);
    if (!key) return null;
    const {
      rows: [record],
    } = await client.query<{ envelope: SealedBackupCredential }>(SQL_RUN_PROBE_SELECT_CREDENTIALS, [revision.credential_id]);
    if (!record || record.envelope.keyId !== revision.key_id) return null;
    return openBackupCredential(key, record.envelope, backupCredentialBinding(revision.destination));
  }

  private async installResticRevision(client: PoolClient, revision: BackupRevision) {
    const { destination } = revision;
    const sealed = await this.readRevisionSecret(client, revision);
    if (!sealed?.resticPassword) throw new Error('Restic recovery password is unavailable');
    const root = this.options.resticConfigDirectory ?? join(process.env.HOME ?? '/home/codexia', '.config/codexia-backup/restic');
    const parent = dirname(root);
    const directory = join(root, String(revision.revision));
    await ensurePrivateBackupDirectory(parent);
    await ensurePrivateBackupDirectory(root);
    await ensurePrivateBackupDirectory(directory);
    if (destination.provider === 'sftp') {
      if (!sealed.sftpPrivateKey) throw new Error('SFTP private key is unavailable');
      const knownHost = destination.port === 22 ? destination.host : `[${destination.host}]:${destination.port}`;
      const knownHosts = `${knownHost} ${destination.hostKey}\n`;
      const keyFile = join(directory, 'sftp-private-key');
      const knownHostsFile = join(directory, 'known_hosts');
      const keyPassphrase = sealed.sftpKeyPassphrase ? await obscureRclonePassword(sealed.sftpKeyPassphrase) : null;
      const configFile =
        '[codexia]\ntype = sftp\nhost = ' +
        destination.host +
        '\nuser = ' +
        destination.username +
        '\nport = ' +
        destination.port +
        '\nkey_file = ' +
        keyFile +
        '\n' +
        (keyPassphrase ? `key_file_pass = ${keyPassphrase}\n` : '') +
        'known_hosts_file = ' +
        knownHostsFile +
        '\n';
      await installResticFile(join(directory, 'repository'), `rclone:codexia:${destination.prefix}`);
      await installResticFile(join(directory, 'password'), sealed.resticPassword);
      await installResticFile(
        join(directory, 'retention.json'),
        `${JSON.stringify({
          days: destination.retentionRequest?.days ?? 0,
          generations: destination.retentionRequest?.generations ?? 0,
        })}\n`,
      );
      await installResticFile(keyFile, sealed.sftpPrivateKey);
      await installResticFile(knownHostsFile, knownHosts);
      await installResticFile(join(directory, 'rclone.conf'), configFile, approvedSftpConfig);
      return;
    }
    if (destination.provider === 'google-drive') {
      if (
        destination.credentialMode !== 'google-device' ||
        !/^[A-Za-z0-9_-]{10,256}$/u.test(destination.folderId) ||
        !/^codexia-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(destination.folderName) ||
        !sealed.googleClientId ||
        !sealed.googleClientSecret ||
        !sealed.googleAccessToken ||
        !sealed.googleRefreshToken ||
        !sealed.googleTokenExpiry
      ) {
        throw new Error('Google Drive credentials are unavailable');
      }
      const token = JSON.stringify({
        access_token: sealed.googleAccessToken,
        token_type: 'Bearer',
        refresh_token: sealed.googleRefreshToken,
        expiry: sealed.googleTokenExpiry,
      });
      const configFile =
        '[codexia]\ntype = drive\nclient_id = ' +
        sealed.googleClientId +
        '\nclient_secret = ' +
        sealed.googleClientSecret +
        '\nscope = drive.file\nroot_folder_id = ' +
        destination.folderId +
        '\ntoken = ' +
        token +
        '\n';
      await installResticFile(join(directory, 'repository'), `rclone:codexia:${destination.prefix}`);
      await installResticFile(join(directory, 'password'), sealed.resticPassword);
      await installResticFile(
        join(directory, 'retention.json'),
        `${JSON.stringify({
          days: destination.retentionRequest?.days ?? 0,
          generations: destination.retentionRequest?.generations ?? 0,
        })}\n`,
      );
      await installRefreshableRcloneFile(join(directory, 'rclone.conf'), configFile);
      return;
    }
    const activeOperator =
      this.options.operatorCredential?.origin === destination.endpoint ? this.options.operatorCredential.credential : undefined;
    const s3Credential = destination.credentialMode === 'sealed-access-key' ? sealed : activeOperator;
    if (!s3Credential?.accessKeyId || !s3Credential.secretAccessKey) throw new Error('S3 credential is unavailable');
    // Restic speaks S3 directly. The approved repository endpoint and fixed region
    // are part of the same immutable revision as the credentials.
    const credentials = [
      '[default]',
      `aws_access_key_id = ${s3Credential.accessKeyId}`,
      `aws_secret_access_key = ${s3Credential.secretAccessKey}`,
      ...(s3Credential.sessionToken ? [`aws_session_token = ${s3Credential.sessionToken}`] : []),
      '',
    ].join('\n');
    await installResticFile(join(directory, 'repository'), `s3:${destination.endpoint}/${destination.bucket}/${destination.prefix}`);
    await installResticFile(join(directory, 'password'), sealed.resticPassword);
    await installResticFile(
      join(directory, 'retention.json'),
      `${JSON.stringify({
        days: destination.retentionRequest?.days ?? 0,
        generations: destination.retentionRequest?.generations ?? 0,
      })}\n`,
    );
    await installResticFile(join(directory, 'aws-credentials'), credentials);
    await installResticFile(join(directory, 'aws-region'), destination.region);
  }

  private async reconcileSystemdSchedule(next: BackupRevision | null) {
    const directory = join(process.env.HOME ?? '/home/codexia', '.config/systemd/user');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o700) {
      throw new Error('User systemd unit directory is unsafe');
    }
    const window = resolveBackupMaintenanceWindow(this.options.policy, undefined, next?.destination.maintenanceWindow);
    const nextEnabled = next?.destination.schedule === 'maintenance-window' && window !== undefined;
    const revision = next?.revision;
    if (nextEnabled && revision && window) {
      const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      // ICU can canonicalize a newer IANA name back to an alias absent from the host's systemd tzdata.
      const timeZone = existsSync(join('/usr/share/zoneinfo', window.timeZone))
        ? window.timeZone
        : new Intl.DateTimeFormat('en', { timeZone: window.timeZone }).resolvedOptions().timeZone;
      if (!existsSync(join('/usr/share/zoneinfo', timeZone))) throw new Error('Maintenance window timezone is unavailable on this host');
      const calendars = window.daysOfWeek.map(day => `OnCalendar=${weekdays[day]} *-*-* ${window.start}:00 ${timeZone}`);
      const contents = [
        '[Unit]',
        `Description=Codexia Restic backup schedule for revision ${revision}`,
        '',
        '[Timer]',
        `Unit=codexia-backup-scheduled@${revision}.service`,
        ...calendars,
        'Persistent=true',
        'AccuracySec=1s',
        '',
        '[Install]',
        'WantedBy=timers.target',
        '',
      ].join('\n');
      // Every dispatch reconciles, so the user manager is reloaded only when the installed timer is not already this one.
      const unit = `codexia-backup-scheduled@${revision}.timer`;
      const installed = await readFile(join(directory, unit), 'utf8').catch(() => null);
      const settled =
        installed === contents &&
        (await runUserSystemctl(['is-enabled', '--quiet', unit])
          .then(() => runUserSystemctl(['is-active', '--quiet', unit]))
          .then(
            () => true,
            () => false,
          ));
      if (!settled) {
        await this.replacePrivateUnit(join(directory, unit), contents);
        await runUserSystemctl(['daemon-reload']);
        await runUserSystemctl(['enable', '--now', unit]);
      }
    }
    const timerNames = await readdir(directory);
    for (const name of timerNames) {
      const match = /^codexia-backup-scheduled@([1-9][0-9]*)\.timer$/u.exec(name);
      if (!match) continue;
      const installedRevision = Number(match[1]);
      if (nextEnabled && installedRevision === revision) continue;
      await this.disableSystemdTimer(join(directory, name), installedRevision);
    }
  }

  private async replacePrivateUnit(path: string, value: string) {
    const directory = dirname(path);
    const temporary = join(directory, `.codexia-timer-${randomUUID()}`);
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(value, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await rename(temporary, path);
      const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  private async disableSystemdTimer(path: string, revision: number) {
    try {
      const metadata = await lstat(path);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== process.getuid?.()) {
        throw new Error('Scheduled backup timer file is unsafe');
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
    await runUserSystemctl(['disable', '--now', `codexia-backup-scheduled@${revision}.timer`]);
    await unlink(path);
    await runUserSystemctl(['daemon-reload']);
  }

  private record(client: PoolClient, id: string, state: BackupOperation['state'], reason: string | null, evidence?: ProbeEvidence) {
    return client.query(SQL_RECORD_UPDATE_OPERATIONS, [id, state, reason, evidence ?? null]);
  }
}

function runUserSystemctl(args: string[]) {
  const environment: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: process.env.HOME ?? '/home/codexia',
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
  };
  return new Promise<void>((resolveRun, rejectRun) => {
    execFile('/usr/bin/systemctl', ['--user', ...args], { timeout: 15_000, maxBuffer: 4096, env: environment }, error => {
      if (error) rejectRun(error);
      else resolveRun();
    });
  });
}

export function protectedBackupRunner(executable: string, timeoutMs = 40 * 60_000): Required<Pick<ExecutorOptions, 'run' | 'recoverRuns'>> {
  if (!isAbsolute(executable)) throw new Error('Backup runner must be an absolute operator-provisioned path');
  if (!executable.endsWith('/codexia-backup-runner')) throw new Error('Backup runner is not the installed backup runner');
  const systemctl = '/usr/bin/systemctl';
  const environment: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: process.env.HOME ?? '/home/codexia',
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
  };
  const invoke = (args: string[]) =>
    new Promise<void>((resolveRun, rejectRun) => {
      execFile(
        systemctl,
        ['--user', ...args],
        {
          timeout: timeoutMs,
          maxBuffer: 4096,
          killSignal: 'SIGKILL',
          env: environment,
        },
        error => {
          if (error) {
            // The runner remains owned by systemd if this client times out or is
            // interrupted. The executor can then inspect the durable run record.
            rejectRun(error);
          } else resolveRun();
        },
      );
    });
  /** Wait for one fixed unit; exit status 75 means the host lock was held and nothing was started. */
  const startAndWait = async (unit: string) => {
    await invoke(['reset-failed', unit]).catch(() => undefined);
    try {
      await invoke(['--wait', 'start', unit]);
    } catch (error) {
      const status = await new Promise<string | null>(resolveStatus => {
        execFile(
          systemctl,
          ['--user', 'show', '--property=ExecMainStatus', '--value', unit],
          { timeout: 5_000, maxBuffer: 256, env: environment },
          (_statusError, stdout) => resolveStatus(stdout.trim() || null),
        );
      });
      if (status === '75') throw new BackupBusyError('Backup host lock is busy');
      throw error;
    }
  };
  return {
    run: async (runId: string) => {
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(runId)) {
        throw new Error('Invalid backup run identity');
      }
      await startAndWait(`codexia-backup-run@${runId}.service`);
    },
    recoverRuns: () => startAndWait('codexia-backup-recover.service'),
  };
}

export function protectedResticProbe(timeoutMs = 10 * 60_000): ExecutorOptions['probe'] {
  return revision =>
    new Promise(resolveResult => {
      const environment: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        HOME: process.env.HOME ?? '/home/codexia',
        ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
        ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
      };
      execFile(
        '/usr/bin/systemctl',
        ['--user', '--wait', 'start', `codexia-backup-probe@${revision.revision}.service`],
        { timeout: timeoutMs, maxBuffer: 4096, killSignal: 'SIGKILL', env: environment },
        error => {
          if (!error) {
            resolveResult({ state: 'PASSED', reason: null, evidence: { retentionPolicyDryRun: true } });
            return;
          }
          const code = (error as NodeJS.ErrnoException).code;
          resolveResult({
            state: code === '75' ? 'BLOCKED' : 'FAILED',
            reason: code === '75' ? 'host_lock_busy' : 'restic_repository_check_failed',
          });
        },
      );
    });
}

export async function readPrivateBackupFile(path: string) {
  if (!isAbsolute(path)) throw new Error('Executor secrets must be protected files');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.uid !== process.getuid?.() || ![0o400, 0o600].includes(metadata.mode & 0o777)) {
      throw new Error('Executor secrets must be protected files');
    }
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

export const backupExecutorConfigSchema = z.strictObject({
  privateKeyFiles: z.array(z.string()).max(8).default([]),
  operatorCredential: z
    .strictObject({
      origin: z.string().url(),
      accessKeyId: z.string().regex(/^[\x21-\x7e]{1,128}$/u),
      secretAccessKey: z.string().regex(/^[\x21-\x7e]{1,256}$/u),
      sessionToken: z
        .string()
        .regex(/^[\x21-\x7e]{1,4096}$/u)
        .optional(),
    })
    .optional(),
});

async function main() {
  const databaseUrl = readCodexiaEnvironment('BACKUP_EXECUTOR_DATABASE_URL');
  const policyFile = readCodexiaEnvironment('BACKUP_POLICY_FILE');
  const configFile = readCodexiaEnvironment('BACKUP_EXECUTOR_CONFIG_FILE');
  const runnerPath = readCodexiaEnvironment('BACKUP_RUNNER');
  if (!databaseUrl || !policyFile || !configFile) {
    throw new Error('Backup executor settings are incomplete');
  }
  const policy = backupPolicySchema.parse(JSON.parse(await readFile(policyFile, 'utf8')));
  const config = backupExecutorConfigSchema.parse(JSON.parse(await readPrivateBackupFile(configFile)));
  const keys = new Map<string, string>();
  for (const path of config.privateKeyFiles) {
    const pem = await readPrivateBackupFile(path);
    if (!/^-----BEGIN (RSA )?PRIVATE KEY-----/u.test(pem)) throw new Error('Invalid executor private key');
    keys.set(backupCredentialKeyId(createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString()), pem);
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 8_000 });
  pool.on('error', () => undefined);
  const credential = config.operatorCredential;
  const worker = new BackupConsoleExecutor({
    pool,
    policy,
    privateKeys: keys,
    ...(credential
      ? {
          operatorCredential: {
            origin: credential.origin,
            credential: {
              accessKeyId: credential.accessKeyId,
              secretAccessKey: credential.secretAccessKey,
              ...(credential.sessionToken ? { sessionToken: credential.sessionToken } : {}),
            },
          },
        }
      : {}),
    probe: protectedResticProbe(),
    ...(runnerPath ? protectedBackupRunner(runnerPath) : {}),
    resticConfigDirectory: join(process.env.HOME ?? '/home/codexia', '.config/codexia-backup/restic'),
  });
  try {
    // One bounded dispatch: drain the accepted requests, then exit. systemd.path and the timer start the next one.
    while (await worker.processNext());
    if (!worker.reconciled) throw new Error('The active backup configuration was not applied');
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().catch(error => {
    process.stderr.write('Backup control plane executor could not process the queue.\n');
    process.exitCode = error instanceof BackupBusyError ? error.code : 1;
  });
}
