import { execFile } from 'node:child_process';
import { createPublicKey, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import { allowedBackupDestination, type BackupPolicy, backupPolicySchema } from './backup-console-routes.js';
import {
  type BackupOperation,
  type BackupRevision,
  type BackupRun,
  backupTransaction,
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

async function installResticFile(path: string, value: string) {
  try {
    if ((await readPrivateBackupFile(path)) === value) return;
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

export const backupExecutorLock = 66502;
export const restoredBackupUnknownReason = 'restored_outcome_unknown';

export class BackupConsoleExecutor {
  private scheduleReconciled = false;

  constructor(private readonly options: ExecutorOptions) {}

  async processNext(): Promise<boolean> {
    const { pool, privateKeys } = this.options;
    const client = await pool.connect();
    let locked = false;
    try {
      const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [backupExecutorLock]);
      locked = rows[0]?.locked ?? false;
      if (!locked) return false;
      if (!this.scheduleReconciled) {
        try {
          const state = await readBackupState(client);
          const active = await readBackupRevision(client, state.active_revision);
          if (active) await this.installResticRevision(client, active);
          await this.reconcileSystemdSchedule(active);
          this.scheduleReconciled = true;
        } catch {
          return false;
        }
      }
      const unresolved = await client.query("SELECT 1 FROM codexia_backup.runs WHERE state = 'UNKNOWN' AND reason_code = $1 LIMIT 1", [
        restoredBackupUnknownReason,
      ]);
      if (unresolved.rowCount) return false;
      const operation = await backupTransaction(client, async () => {
        const { active_revision } = await readBackupState(client);
        const active = await readBackupRevision(client, active_revision);
        const usable =
          active &&
          allowedBackupDestination(active.destination, this.options.policy) &&
          (active.destination.credentialMode === 'operator-role'
            ? active.destination.provider !== 'sftp' && this.options.operatorCredential?.origin === active.destination.endpoint
            : Boolean(active.key_id && privateKeys.has(active.key_id)));
        await client.query(
          `UPDATE codexia_backup.state
           SET executor_seen_at = clock_timestamp(), executor_key_ids = $1, active_usable = $2, executor_operator_origin = $3, run_executor_enabled = $4`,
          [[...privateKeys.keys()], Boolean(usable), this.options.operatorCredential?.origin ?? null, Boolean(this.options.run)],
        );
        // A surviving RUNNING row is from an interrupted worker. Never infer success.
        await client.query(
          `UPDATE codexia_backup.operations SET state = 'BLOCKED', reason_code = 'executor_interrupted',
           observed_at = clock_timestamp() WHERE state = 'RUNNING'`,
        );
        const {
          rows: [queued],
        } = await client.query<BackupOperation>(
          "SELECT * FROM codexia_backup.operations WHERE state = 'QUEUED' ORDER BY created_at, id LIMIT 1",
        );
        if (queued) await this.record(client, queued.id, 'RUNNING', null);
        return queued;
      });
      if (!operation) {
        if (!this.options.run) return false;
        try {
          await this.options.recoverRuns?.();
          // The fixed host runner acquires the host lock and repairs its durable intent first.
          // Only after it reports idle can an unjournaled worker claim be retired safely.
          await backupTransaction(client, async () => {
            await client.query(
              "UPDATE codexia_backup.runs SET state = 'FAILED', phase = 'failed', reason_code = 'runner_not_started', observed_at = clock_timestamp() WHERE kind IN ('manual', 'scheduled') AND state = 'RUNNING' AND phase = 'starting'",
            );
            await client.query(
              "UPDATE codexia_backup.runs SET state = 'UNKNOWN', phase = 'recovery_required', reason_code = 'runner_recovery_unresolved', observed_at = clock_timestamp() WHERE kind IN ('manual', 'scheduled') AND state = 'RUNNING' AND phase <> 'starting'",
            );
          });
        } catch {
          return false;
        }
        const run = await backupTransaction(client, async () => {
          const {
            rows: [queued],
          } = await client.query<BackupRun>(
            "SELECT * FROM codexia_backup.runs WHERE kind = 'manual' AND state = 'QUEUED' ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED",
          );
          if (!queued) return null;
          await client.query(
            "UPDATE codexia_backup.runs SET state = 'RUNNING', phase = 'starting', reason_code = NULL, observed_at = clock_timestamp() WHERE id = $1",
            [queued.id],
          );
          return queued;
        });
        if (!run) return false;
        try {
          await this.options.run(run.id);
        } catch (error) {
          const code = (error as { code?: string | number }).code;
          await backupTransaction(client, async () => {
            if (code === 75 || code === '75') {
              const {
                rows: [current],
              } = await client.query<{ state: string }>('SELECT state FROM codexia_backup.runs WHERE id = $1', [run.id]);
              if (current?.state === 'RUNNING')
                await client.query(
                  "UPDATE codexia_backup.runs SET state = 'QUEUED', phase = 'queued', reason_code = 'host_lock_busy', observed_at = clock_timestamp() WHERE id = $1 AND state = 'RUNNING'",
                  [run.id],
                );
            } else {
              // manualStart leaves the 'starting' phase before any writer is quiesced, so a failure still in
              // 'starting' proves no side effect began and is a definitive failure, not an unknown outcome.
              await client.query(
                `UPDATE codexia_backup.runs SET observed_at = clock_timestamp(),
                   state = CASE WHEN phase = 'starting' THEN 'FAILED' ELSE 'UNKNOWN' END,
                   phase = CASE WHEN phase = 'starting' THEN 'failed' ELSE 'recovery_required' END,
                   reason_code = CASE WHEN phase = 'starting' THEN 'runner_not_started' ELSE 'runner_interrupted' END
                 WHERE id = $1 AND state = 'RUNNING'`,
                [run.id],
              );
            }
          });
          return true;
        }
        const {
          rows: [result],
        } = await client.query<{ state: string }>('SELECT state FROM codexia_backup.runs WHERE id = $1', [run.id]);
        if (result?.state === 'RUNNING') {
          await client.query(
            "UPDATE codexia_backup.runs SET state = 'UNKNOWN', phase = 'recovery_required', reason_code = 'receipt_missing', observed_at = clock_timestamp() WHERE id = $1 AND state = 'RUNNING'",
            [run.id],
          );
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
      await backupTransaction(client, async () => {
        const after = await this.blockedReason(client, operation, revision);
        const evidence = 'evidence' in verdict ? verdict.evidence : undefined;
        const blocked = after;
        if (blocked || verdict.state !== 'PASSED' || operation.kind === 'probe') {
          if (!blocked && operation.kind === 'probe') {
            await client.query('UPDATE codexia_backup.state SET active_health = $1 WHERE active_revision = $2', [
              verdict.state === 'PASSED' ? 'ready' : 'degraded',
              operation.revision,
            ]);
          }
          await this.record(client, operation.id, blocked ? 'BLOCKED' : verdict.state, blocked ?? verdict.reason, evidence);
          return;
        }
        // The executor owns the applied pointer. Commit the result and the pointer together.
        await client.query(
          `UPDATE codexia_backup.state SET active_revision = $1, applied_at = clock_timestamp(),
           active_health = $2, active_usable = ($1::integer IS NOT NULL)`,
          operation.kind === 'activate' ? [operation.revision, 'ready'] : [null, 'unknown'],
        );
        await this.record(client, operation.id, 'APPLIED', null, evidence);
      });
      return true;
    } finally {
      let discard = false;
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [backupExecutorLock]);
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
    const { operatorCredential, privateKeys } = this.options;
    let credential = operatorCredential?.origin === revision.destination.endpoint ? operatorCredential.credential : undefined;
    if (revision.destination.credentialMode !== 'operator-role') {
      try {
        const sealed = await this.readRevisionSecret(client, revision);
        if (
          revision.destination.credentialMode === 'sealed-access-key' && (!sealed?.accessKeyId || !sealed.secretAccessKey)
        ) return { state: 'BLOCKED', reason: 'credential_unavailable' };
        if (revision.destination.credentialMode === 'sealed-sftp-key' && !sealed?.sftpPrivateKey) {
          return { state: 'BLOCKED', reason: 'credential_unavailable' };
        }
        credential = {
          ...(sealed?.accessKeyId && sealed.secretAccessKey
            ? { accessKeyId: sealed.accessKeyId, secretAccessKey: sealed.secretAccessKey }
            : {}),
          ...(sealed?.sessionToken ? { sessionToken: sealed.sessionToken } : {}),
          ...(sealed?.sftpPrivateKey ? { sftpPrivateKey: sealed.sftpPrivateKey } : {}),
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
    } = await client.query<{ envelope: SealedBackupCredential }>('SELECT envelope FROM codexia_backup.credentials WHERE id = $1', [
      revision.credential_id,
    ]);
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
      const knownHost = destination.port === 22 ? destination.host : '[' + destination.host + ']:' + destination.port;
      const knownHosts = knownHost + ' ' + destination.hostKey + '\n';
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
        (keyPassphrase ? 'key_file_pass = ' + keyPassphrase + '\n' : '') +
        'known_hosts_file = ' +
        knownHostsFile +
        '\n';
      await installResticFile(join(directory, 'repository'), `rclone:codexia:${destination.prefix}`);
      await installResticFile(join(directory, 'password'), sealed.resticPassword);
      await installResticFile(
        join(directory, 'retention.json'),
        JSON.stringify({
          days: destination.retentionRequest?.days ?? 0,
          generations: destination.retentionRequest?.generations ?? 0,
        }) + '\n',
      );
      await installResticFile(keyFile, sealed.sftpPrivateKey);
      await installResticFile(knownHostsFile, knownHosts);
      await installResticFile(join(directory, 'rclone.conf'), configFile);
      return;
    }
    const activeOperator = this.options.operatorCredential?.origin === destination.endpoint ? this.options.operatorCredential.credential : undefined;
    const awsCredential = destination.credentialMode === 'sealed-access-key' ? sealed : activeOperator;
    if (!awsCredential?.accessKeyId || !awsCredential.secretAccessKey) throw new Error('S3 credential is unavailable');
    const endpoint = destination.provider === 'aws-s3' ? `https://s3.${destination.region}.amazonaws.com` : destination.endpoint;
    const repository = `s3:${endpoint}/${destination.bucket}/${destination.prefix}`;
    const credentialFile = `[default]\naws_access_key_id = ${awsCredential.accessKeyId}\naws_secret_access_key = ${awsCredential.secretAccessKey}\n${
      awsCredential.sessionToken ? `aws_session_token = ${awsCredential.sessionToken}\n` : ''
    }`;
    const configFile = `[default]\nregion = ${destination.region}\n`;
    await installResticFile(join(directory, 'repository'), repository);
    await installResticFile(join(directory, 'password'), sealed.resticPassword);
    await installResticFile(
      join(directory, 'retention.json'),
      JSON.stringify({
        days: destination.retentionRequest?.days ?? 0,
        generations: destination.retentionRequest?.generations ?? 0,
      }) + '\n',
    );
    await installResticFile(join(directory, 'aws-credentials'), credentialFile);
    await installResticFile(join(directory, 'aws-config'), configFile);
  }

  private async reconcileSystemdSchedule(next: BackupRevision | null) {
    const directory = join(process.env.HOME ?? '/home/codexia', '.config/systemd/user');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(directory);
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o777) !== 0o700
    ) {
      throw new Error('User systemd unit directory is unsafe');
    }
    const windowId = this.options.policy.scheduleWindowId;
    const window = this.options.policy.maintenanceWindows.find(candidate => candidate.id === windowId);
    const nextEnabled = next?.destination.schedule === 'maintenance-window' && window !== undefined;
    const revision = next?.revision;
    if (nextEnabled && revision && window) {
      const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const calendars = window.daysOfWeek.map(day => `OnCalendar=${weekdays[day]} *-*-* ${window.start}:00 ${window.timeZone}`);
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
      await this.replacePrivateUnit(join(directory, `codexia-backup-scheduled@${revision}.timer`), contents);
      await runUserSystemctl(['daemon-reload']);
      await runUserSystemctl(['enable', '--now', `codexia-backup-scheduled@${revision}.timer`]);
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
    return client.query(
      'UPDATE codexia_backup.operations SET state = $2, reason_code = $3, evidence = $4, observed_at = clock_timestamp() WHERE id = $1',
      [id, state, reason, evidence ?? null],
    );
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
    ...(process.env.CODEXIA_BACKUP_DESTINATION ? { CODEXIA_BACKUP_DESTINATION: process.env.CODEXIA_BACKUP_DESTINATION } : {}),
    ...(process.env.CODEXIA_BACKUP_AGE_RECIPIENT ? { CODEXIA_BACKUP_AGE_RECIPIENT: process.env.CODEXIA_BACKUP_AGE_RECIPIENT } : {}),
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
          }
          else resolveRun();
        },
      );
    });
  return {
    run: async (runId: string) => {
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(runId)) {
        throw new Error('Invalid backup run identity');
      }
      const unit = `codexia-backup-run@${runId}.service`;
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
        if (status === '75') throw Object.assign(new Error('Backup host lock is busy'), { code: 75 });
        throw error;
      }
    },
    recoverRuns: async () => {
      await invoke(['reset-failed', 'codexia-backup-recover.service']).catch(() => undefined);
      await invoke(['--wait', 'start', 'codexia-backup-recover.service']);
    },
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
          const code = (error as NodeJS.ErrnoException & { code?: string | number }).code;
          resolveResult({
            state: code === 75 || code === '75' ? 'BLOCKED' : 'FAILED',
            reason: code === 75 || code === '75' ? 'host_lock_busy' : 'restic_repository_check_failed',
          });
        },
      );
    });
}

const probeReasons = z.enum([
  'access_denied',
  'transport_failed',
  'transport_unavailable',
  'invalid_destination',
  'bucket_not_allowed',
  'prefix_not_allowed',
  'endpoint_not_allowed',
  'readback_failed',
  'readback_mismatch',
  'cleanup_failed',
  'orphaned_unique_probe_key',
  'credentials_unavailable',
  'invalid_credentials',
  'destination_not_allowed',
  'invalid_operator_policy',
  'destination_policy_unavailable',
  'invalid_retention_request',
  'redirect_rejected',
  'dns_validation_failed',
  'egress_policy_blocked',
  'unsupported_aws_region',
  'invalid_request',
  'internal_error',
]);
const probeResponse = z.object({
  status: z.enum(['PASSED', 'FAILED', 'BLOCKED']),
  reasonCode: probeReasons.nullable(),
  cleanupStatus: z.enum(['removed', 'orphaned_unique_probe_key', 'retained_by_policy', 'unknown_maybe_orphaned']).optional(),
  bucketVersioning: z.enum(['enabled', 'disabled', 'suspended', 'unknown']).optional(),
  objectLock: z.enum(['enabled', 'disabled', 'unknown']).optional(),
  defaultRetentionDays: z.number().int().nonnegative().nullable().optional(),
});

const transportConfig = z.strictObject({
  caBundle: z.string().optional(),
  allowedPrivateAddresses: z.array(z.string()).optional(),
  allowProbeCleanup: z.boolean().optional(),
});

export function pythonBackupProbe(
  python: string,
  script: string,
  policy: BackupPolicy,
  transportByOrigin: Readonly<Record<string, z.infer<typeof transportConfig>>> = {},
): ExecutorOptions['probe'] {
  return (revision, credential) =>
    new Promise(resolveResult => {
      const { destination } = revision;
      const aws = destination.provider === 'aws-s3';
      const child = execFile(
        python,
        [script],
        {
          timeout: 45_000,
          maxBuffer: 8192,
          killSignal: 'SIGKILL',
          env: { PATH: '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1', LANG: 'C.UTF-8' },
        },
        (error, stdout) => {
          try {
            const result = probeResponse.parse(JSON.parse(stdout));
            const { cleanupStatus, bucketVersioning, objectLock, defaultRetentionDays } = result;
            const evidence = { cleanupStatus, bucketVersioning, objectLock, defaultRetentionDays };
            if (result.status === 'PASSED' && !error) {
              resolveResult({
                state: 'PASSED',
                reason: cleanupStatus === 'orphaned_unique_probe_key' ? cleanupStatus : null,
                evidence,
              });
              return;
            }
            const reason = result.reasonCode ?? 'transport_failed';
            const blocked = ['redirect_rejected', 'dns_validation_failed', 'egress_policy_blocked', 'destination_not_allowed'].includes(
              reason,
            );
            resolveResult({ state: result.status === 'BLOCKED' || blocked ? 'BLOCKED' : 'FAILED', reason, evidence });
          } catch {
            resolveResult({ state: 'FAILED', reason: 'transport_failed' });
          }
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(
        JSON.stringify({
          draft: { ...destination, endpoint: aws ? null : destination.endpoint, addressingStyle: aws ? 'virtual' : 'path', credential },
          operatorPolicy: {
            destinations: policy.destinations.map(rule => {
              const origin = rule.provider === 'aws-s3' ? `https://s3.${rule.region}.amazonaws.com` : rule.endpoint;
              return {
                ...(origin ? transportByOrigin[origin] : undefined),
                provider: rule.provider,
                bucket: rule.bucket,
                prefix: rule.prefix,
                origin,
              };
            }),
          },
        }),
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
      accessKeyId: z.string().min(1).max(128),
      secretAccessKey: z.string().min(1).max(256),
      sessionToken: z.string().min(1).max(4096).optional(),
    })
    .optional(),
  transportByOrigin: z.record(z.string().url(), transportConfig).default({}),
});

async function main() {
  const databaseUrl = readCodexiaEnvironment('BACKUP_EXECUTOR_DATABASE_URL');
  const policyFile = readCodexiaEnvironment('BACKUP_POLICY_FILE');
  const configFile = readCodexiaEnvironment('BACKUP_EXECUTOR_CONFIG_FILE');
  const python = readCodexiaEnvironment('BACKUP_PYTHON');
  const script = readCodexiaEnvironment('BACKUP_PROBE_SCRIPT');
  const runnerPath = readCodexiaEnvironment('BACKUP_RUNNER');
  if (!databaseUrl || !policyFile || !configFile || !python || !script || !isAbsolute(python) || !isAbsolute(script)) {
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
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
  try {
    while (!stop.signal.aborted) {
      try {
        if (await worker.processNext()) continue;
      } catch {
        process.stderr.write('Backup control plane executor could not process the queue.\n');
      }
      await setTimeout(2000, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().catch(() => {
    process.stderr.write('Backup control plane executor could not start.\n');
    process.exitCode = 1;
  });
}
