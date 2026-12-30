/// <reference lib="esnext.temporal" />

import { execFile } from 'node:child_process';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import {
  backupExecutorConfigSchema,
  backupExecutorLock,
  readPrivateBackupFile,
  restoredBackupUnknownReason,
} from './backup-console-executor.js';
import { allowedBackupDestination, allowedBackupMaintenanceWindow, backupPolicySchema } from './backup-console-routes.js';
import { type BackupRevision, backupTransaction, readBackupRevision } from './backup-console-store.js';
import {
  type BackupCredential,
  backupCredentialBinding,
  backupCredentialKeyId,
  type SealedBackupCredential,
} from './backup-credential-envelope.js';
import { openBackupCredential } from './backup-credential-worker.js';
import { readCodexiaEnvironment } from './environment.js';

const execute = promisify(execFile);
const uuid = z.uuid();
const sourceShaSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const imageDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const manifestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const resticReceiptSchema = z.strictObject({
  repositoryId: manifestSchema,
  snapshotId: manifestSchema,
  databaseFingerprint: manifestSchema,
  dumpSha256: manifestSchema,
});
const transferReceiptSchema = z.object({
  format: z.literal('codexia-backup-receipt/v1'),
  backupId: uuid,
  sourceIdentity: sourceShaSchema,
  sha256sumsSha256: manifestSchema,
  markerSha256: manifestSchema,
  verifiedAt: z.string().datetime({ offset: true }),
});
const missingTransferEvidenceSchema = z.strictObject({
  format: z.literal('codexia-backup-run-disposition/v1'),
  backupId: uuid,
  executorFenceSha256: manifestSchema,
  conclusion: z.literal('no_verified_transfer'),
});

function scheduledBackupSlot(
  window: z.infer<typeof backupPolicySchema>['maintenanceWindows'][number],
  at: Date,
) {
  const now = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(window.timeZone);
  for (const daysAgo of [0, 1]) {
    const date = now.toPlainDate().subtract({ days: daysAgo });
    if (!window.daysOfWeek.includes(date.dayOfWeek % 7)) continue;
    const start = date.toZonedDateTime({ timeZone: window.timeZone, plainTime: window.start });
    const elapsed = now.epochMilliseconds - start.epochMilliseconds;
    if (elapsed >= 0 && elapsed < window.durationMinutes * 60_000) {
      return `codexia-schedule/v1:${window.id}:${date.toString()}`;
    }
  }
  return null;
}
class RetryableControlError extends Error {
  readonly code = 75;
  constructor(readonly reasonCode: string) {
    super('Backup operation requires safe retry');
  }
}
class TerminalControlError extends Error {
  readonly code = 1;
}
class S3TransferFailure extends Error {
  constructor(
    readonly reasonCode: string,
    readonly retryable: boolean,
  ) {
    super('S3 transfer did not produce a verified receipt');
  }
}

export class BackupConsoleControl {
  constructor(
    private readonly options: {
      pool: Pool;
      policy: z.infer<typeof backupPolicySchema>;
      config: z.infer<typeof backupExecutorConfigSchema>;
      python: string;
      transferScript: string;
      receiptDirectory: string;
      backupScript: string;
      independentMount?: string;
    },
  ) {}

  async deployStart(runId: string, sourceSha: string, imageDigest: string, candidateSha: string, candidateDigest: string) {
    this.validateStart(runId, sourceSha, imageDigest, candidateSha, candidateDigest);
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(66501)');
      const {
        rows: [existing],
      } = await client.query<{
        id: string;
        source_sha: string | null;
        image_digest: string | null;
        candidate_source_sha: string;
        candidate_image_digest: string;
      }>(
        "SELECT id, source_sha, image_digest, candidate_source_sha, candidate_image_digest FROM codexia_backup.runs WHERE id = $1 AND kind = 'deploy'",
        [runId],
      );
      if (existing) {
        if (
          existing.source_sha !== sourceSha ||
          existing.image_digest !== imageDigest ||
          existing.candidate_source_sha !== candidateSha ||
          existing.candidate_image_digest !== candidateDigest
        )
          throw new Error('Deployment run identity was reused');
        await client.query('COMMIT');
        return existing.id;
      }
      const {
        rows: [state],
      } = await client.query<{ active_revision: number | null; active_usable: boolean; active_health: string }>(
        'SELECT active_revision, active_usable, active_health FROM codexia_backup.state',
      );
      if (!state?.active_revision) throw new Error('Active off-VM backup destination is unavailable');
      const revision = await readBackupRevision(client, state.active_revision);
      if (!revision || !allowedBackupDestination(revision.destination, this.options.policy))
        throw new Error('Active off-VM backup destination is unavailable');
      if (revision.destination.offVmPolicy === 'required' && (!state.active_usable || state.active_health !== 'ready'))
        throw new Error('Required off-VM backup destination is unavailable');
      const credential = await this.credential(client, revision);
      if (!credential && revision.destination.offVmPolicy === 'required')
        throw new Error('Required off-VM backup credential is unavailable');
      const { rowCount: operationCount } = await client.query(
        "SELECT 1 FROM codexia_backup.operations WHERE state IN ('QUEUED', 'RUNNING')",
      );
      if (operationCount) throw new Error('Backup configuration operation is in progress');
      const { rowCount } = await client.query(
        "SELECT 1 FROM codexia_backup.runs WHERE state IN ('QUEUED', 'RUNNING') OR (state = 'UNKNOWN' AND reason_code = $1)",
        [restoredBackupUnknownReason],
      );
      if (rowCount) throw new Error('Another backup run requires recovery');
      await client.query(
        `INSERT INTO codexia_backup.runs (id, request_id, kind, revision, source_sha, image_digest, candidate_source_sha, candidate_image_digest, state, phase)
         VALUES ($1, $2, 'deploy', $3, $4, $5, $6, $7, 'RUNNING', 'admission')`,
        [runId, `deploy:${runId}`, revision.revision, sourceSha, imageDigest, candidateSha, candidateDigest],
      );
      await client.query('COMMIT');
      return runId;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async activeRevisionForDeploy() {
    const {
      rows: [state],
    } = await this.options.pool.query<{ active_revision: number | null; active_usable: boolean; active_health: string }>(
      'SELECT active_revision, active_usable, active_health FROM codexia_backup.state',
    );
    if (!state?.active_revision || !state.active_usable || state.active_health !== 'ready') {
      throw new Error('Active Restic backup destination is unavailable');
    }
    return String(state.active_revision);
  }

  async deployRevision(runId: string) {
    if (!uuid.safeParse(runId).success) throw new Error('Deployment backup run identity is invalid');
    const {
      rows: [run],
    } = await this.options.pool.query<{ revision: number | null; state: string }>(
      "SELECT revision, state FROM codexia_backup.runs WHERE id = $1 AND kind = 'deploy'",
      [runId],
    );
    const {
      rows: [state],
    } = await this.options.pool.query<{ active_revision: number | null }>(
      'SELECT active_revision FROM codexia_backup.state',
    );
    if (!run?.revision || run.revision !== state?.active_revision || !['RUNNING', 'REMOTE_VERIFIED'].includes(run.state)) {
      throw new Error('Deployment backup revision is unavailable');
    }
    return String(run.revision);
  }

  async deployResticReceipt(runId: string) {
    if (!uuid.safeParse(runId).success) throw new Error('Deployment backup run identity is invalid');
    const {
      rows: [run],
    } = await this.options.pool.query<{ revision: number | null; state: string; evidence: Record<string, unknown> | null }>(
      "SELECT revision, state, evidence FROM codexia_backup.runs WHERE id = $1 AND kind = 'deploy'",
      [runId],
    );
    if (run?.state !== 'REMOTE_VERIFIED' || !run.revision || run.evidence?.offVmMethod !== 'restic') {
      throw new Error('Deployment backup has no Restic verification receipt');
    }
    const receipt = resticReceiptSchema.parse({
      repositoryId: run.evidence.repositoryId,
      snapshotId: run.evidence.snapshotId,
      databaseFingerprint: run.evidence.databaseFingerprint,
      dumpSha256: run.evidence.dumpSha256,
    });
    return JSON.stringify({ revision: run.revision, ...receipt });
  }

  async manualStart(runId: string, sourceSha: string, imageDigest: string) {
    if (
      !uuid.safeParse(runId).success ||
      !sourceShaSchema.safeParse(sourceSha).success ||
      !imageDigestSchema.safeParse(imageDigest).success
    )
      throw new Error('Manual run identity is invalid');
    const client = await this.options.pool.connect();
    try {
      const admitted = await backupTransaction(client, async () => {
        const {
          rows: [run],
        } = await client.query<{
          revision: number;
          maintenance_window_id: string;
          state: string;
          phase: string;
          source_sha: string | null;
          image_digest: string | null;
        }>(
          "SELECT revision, maintenance_window_id, state, phase, source_sha, image_digest FROM codexia_backup.runs WHERE id = $1 AND kind = 'manual' FOR UPDATE",
          [runId],
        );
        if (!run || !['QUEUED', 'RUNNING'].includes(run.state)) throw new Error('Manual run is not claimable');
        if (!allowedBackupMaintenanceWindow(this.options.policy, run.maintenance_window_id)) {
          if (run.state === 'RUNNING' && run.phase === 'starting' && run.source_sha === null) {
            await client.query(
              "UPDATE codexia_backup.runs SET state = 'BLOCKED', phase = 'blocked', reason_code = 'maintenance_window_closed', observed_at = clock_timestamp() WHERE id = $1",
              [runId],
            );
          }
          return false;
        }
        const {
          rows: [state],
        } = await client.query<{ active_revision: number | null }>('SELECT active_revision FROM codexia_backup.state');
        if (state?.active_revision !== run.revision) throw new Error('Active backup revision changed');
        if (run.source_sha && (run.source_sha !== sourceSha || run.image_digest !== imageDigest))
          throw new Error('Manual run source identity changed');
        await client.query(
          "UPDATE codexia_backup.runs SET state = 'RUNNING', phase = 'quiescing', source_sha = $2, image_digest = $3, reason_code = NULL, observed_at = clock_timestamp() WHERE id = $1",
          [runId, sourceSha, imageDigest],
        );
        return run.revision;
      });
      if (!admitted) throw new TerminalControlError('Maintenance window is closed');
      return String(admitted);
    } finally {
      client.release();
    }
  }

  async scheduledStart(runId: string, revisionValue: string, sourceSha: string, imageDigest: string) {
    const revisionNumber = Number(revisionValue);
    this.validateStart(runId, sourceSha, imageDigest);
    if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 1) throw new Error('Scheduled revision is invalid');
    const windowId = this.options.policy.scheduleWindowId;
    const window = this.options.policy.maintenanceWindows.find(candidate => candidate.id === windowId);
    if (!window) throw new TerminalControlError('Scheduled backup window is not configured');
    const now = new Date();
    const slotKey = scheduledBackupSlot(window, now);
    if (!slotKey || !allowedBackupMaintenanceWindow(this.options.policy, window.id, now)) {
      throw new TerminalControlError('Scheduled backup window is closed');
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(66501)');
      const state = await client.query<{ active_revision: number | null; active_usable: boolean; active_health: string }>(
        'SELECT active_revision, active_usable, active_health FROM codexia_backup.state',
      );
      if (state.rows[0]?.active_revision !== revisionNumber) throw new TerminalControlError('Active backup revision changed');
      if (!state.rows[0]?.active_usable || state.rows[0].active_health !== 'ready') {
        throw new TerminalControlError('Active backup destination is unavailable');
      }
      const revision = await readBackupRevision(client, revisionNumber);
      if (!revision || revision.destination.schedule !== 'maintenance-window' ||
          !allowedBackupDestination(revision.destination, this.options.policy)) {
        throw new TerminalControlError('Scheduled backup configuration is unavailable');
      }
      const existing = await client.query<{ id: string }>(
        'SELECT id FROM codexia_backup.runs WHERE schedule_slot_key = $1',
        [slotKey],
      );
      if (existing.rowCount) {
        await client.query('COMMIT');
        return 'already';
      }
      const operation = await client.query("SELECT 1 FROM codexia_backup.operations WHERE state IN ('QUEUED', 'RUNNING') LIMIT 1");
      const run = await client.query("SELECT 1 FROM codexia_backup.runs WHERE state IN ('QUEUED', 'RUNNING') LIMIT 1");
      if (operation.rowCount || run.rowCount) throw new TerminalControlError('Another backup operation is in progress');
      await client.query(
        `INSERT INTO codexia_backup.runs
           (id, request_id, kind, revision, maintenance_window_id, schedule_slot_key, state, phase, source_sha, image_digest)
         VALUES ($1, $2, 'scheduled', $3, $4, $5, 'RUNNING', 'quiescing', $6, $7)`,
        [runId, `schedule:${slotKey}`, revisionNumber, window.id, slotKey, sourceSha, imageDigest],
      );
      await client.query('COMMIT');
      return String(revisionNumber);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async finishRestic(
    runId: string,
    revisionValue: string,
    repositoryId: string,
    snapshotId: string,
    databaseFingerprint: string,
    dumpSha256: string,
    kind: 'manual' | 'scheduled' | 'deploy',
  ) {
    const revisionNumber = Number(revisionValue);
    const receipt = resticReceiptSchema.parse({ repositoryId, snapshotId, databaseFingerprint, dumpSha256 });
    if (!uuid.safeParse(runId).success || !Number.isSafeInteger(revisionNumber) || revisionNumber < 1) {
      throw new Error('Restic backup receipt input is invalid');
    }
    const { stdout } = await execute(
      this.options.backupScript,
      ['restic-verify-run', String(revisionNumber), runId],
      {
        timeout: 10 * 60_000,
        maxBuffer: 4096,
        killSignal: 'SIGKILL',
        env: {
          HOME: process.env.HOME ?? '/home/codexia',
          PATH: '/home/codexia/.local/bin:/usr/local/bin:/usr/bin:/bin',
          LANG: 'C.UTF-8',
          XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`,
        },
      },
    );
    const observed = z.union([
      z.strictObject({ repositoryId: manifestSchema, found: z.literal(false) }),
      resticReceiptSchema.extend({ found: z.literal(true) }),
    ]).parse(JSON.parse(stdout));
    if (!observed.found || observed.repositoryId !== receipt.repositoryId || observed.snapshotId !== receipt.snapshotId ||
        observed.databaseFingerprint !== receipt.databaseFingerprint || observed.dumpSha256 !== receipt.dumpSha256) {
      throw new Error('Restic backup receipt does not match the repository snapshot');
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(66501)');
      const kindClause = kind === 'deploy' ? "kind = 'deploy'" : "kind IN ('manual', 'scheduled')";
      const {
        rows: [run],
      } = await client.query<{
        revision: number | null;
        state: string;
        reason_code: string | null;
        evidence: Record<string, unknown> | null;
      }>(
        `SELECT revision, state, reason_code, evidence FROM codexia_backup.runs WHERE id = $1 AND ${kindClause} FOR UPDATE`,
        [runId],
      );
      if (!run || run.revision !== revisionNumber) throw new Error('Restic receipt identifies a different backup revision');
      if (run.reason_code === restoredBackupUnknownReason) throw new Error('Restored run needs independent reconciliation');
      if (run.state === 'REMOTE_VERIFIED' && run.evidence?.offVmMethod === 'restic' &&
          run.evidence.repositoryId === receipt.repositoryId && run.evidence.snapshotId === receipt.snapshotId &&
          run.evidence.dumpSha256 === receipt.dumpSha256) {
        await client.query('COMMIT');
        return;
      }
      if (run.state !== 'RUNNING' && run.state !== 'UNKNOWN') throw new Error('Backup run is not eligible to finish');
      const evidence = { offVmMethod: 'restic', ...receipt, verifiedAt: new Date().toISOString() };
      const { rowCount } = await client.query(
        `UPDATE codexia_backup.runs SET state = 'REMOTE_VERIFIED', phase = 'complete', reason_code = NULL,
         manifest_sha256 = $2, evidence = $3, observed_at = clock_timestamp()
         WHERE id = $1 AND revision = $4 AND state IN ('RUNNING', 'UNKNOWN')`,
        [runId, receipt.dumpSha256, evidence, revisionNumber],
      );
      if (rowCount !== 1) throw new Error('Restic backup receipt could not be committed');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async finish(runId: string, artifactDirectory: string, expectedManifestSha: string, kind: 'manual' | 'scheduled' | 'deploy') {
    if (!uuid.safeParse(runId).success || !isAbsolute(artifactDirectory) || !manifestSchema.safeParse(expectedManifestSha).success)
      throw new Error('Backup receipt input is invalid');
    const client = await this.options.pool.connect();
    try {
      const kindClause = kind === 'manual' || kind === 'scheduled' ? "kind IN ('manual', 'scheduled')" : "kind = 'deploy'";
      const {
        rows: [run],
      } = await client.query<{
        revision: number | null;
        state: string;
        reason_code: string | null;
        source_sha: string | null;
        manifest_sha256: string | null;
        evidence: Record<string, unknown> | null;
      }>(
        `SELECT revision, state, reason_code, source_sha, manifest_sha256, evidence FROM codexia_backup.runs WHERE id = $1 AND ${kindClause}`,
        [runId],
      );
      if (!run?.revision || !run.source_sha) throw new Error('Backup run is not eligible to finish');
      if (run.reason_code === restoredBackupUnknownReason) throw new Error('Restored run needs independent reconciliation');
      if (
        run.manifest_sha256 === expectedManifestSha &&
        (run.state === 'REMOTE_VERIFIED' || (run.state === 'FAILED' && run.evidence?.offVmMethod === 'independent_mount'))
      )
        return;
      if (run.state !== 'RUNNING' && !((kind === 'manual' || kind === 'scheduled') && run.state === 'UNKNOWN'))
        throw new Error('Backup run is not eligible to finish');
      const revision = await readBackupRevision(client, run.revision);
      if (!revision || !allowedBackupDestination(revision.destination, this.options.policy))
        throw new Error('Pinned backup destination is unavailable');
      const sums = await readFile(join(artifactDirectory, 'SHA256SUMS'));
      const sumsSha = createHash('sha256').update(sums).digest('hex');
      if (sumsSha !== expectedManifestSha || (run.manifest_sha256 !== null && run.manifest_sha256 !== sumsSha)) {
        await client.query(
          "UPDATE codexia_backup.runs SET state = 'FAILED', phase = 'failed', reason_code = 'manifest_digest_mismatch', observed_at = clock_timestamp() WHERE id = $1 AND state IN ('RUNNING', 'UNKNOWN')",
          [runId],
        );
        throw new Error('Backup manifest digest differs from the runner receipt');
      }
      const { rowCount: pinned } = await client.query(
        "UPDATE codexia_backup.runs SET manifest_sha256 = $2, phase = 'transferring', observed_at = clock_timestamp() WHERE id = $1 AND state IN ('RUNNING', 'UNKNOWN') AND (manifest_sha256 IS NULL OR manifest_sha256 = $2)",
        [runId, sumsSha],
      );
      if (pinned !== 1) throw new Error('Backup manifest digest could not be pinned');
      let evidence: Record<string, unknown>;
      let finalState: 'REMOTE_VERIFIED' | 'FAILED' = 'REMOTE_VERIFIED';
      let reasonCode: string | null = null;
      let transferAttempted = false;
      try {
        const credential = await this.credential(client, revision);
        if (!credential) throw new S3TransferFailure('credentials_unavailable', false);
        transferAttempted = true;
        const transfer = await this.upload(runId, artifactDirectory, run.source_sha, sumsSha, revision, credential);
        evidence = {
          offVmMethod: 's3',
          backupId: runId,
          markerSha256: transfer.markerSha256,
          receiptSha256: transfer.receiptSha256,
          manifestSha256: sumsSha,
          verifiedAt: transfer.verifiedAt,
        };
      } catch (error) {
        // A retry of an UNKNOWN run can already have an unresolved remote outcome.
        // Credential failure is definitive only before the first transfer.
        if (run.state === 'UNKNOWN' && !transferAttempted) {
          await client.query(
            "UPDATE codexia_backup.runs SET phase = 'recovery_required', observed_at = clock_timestamp() WHERE id = $1 AND state = 'UNKNOWN'",
            [runId],
          );
          throw new RetryableControlError(run.reason_code ?? 'transfer_failed');
        }
        const s3Failure =
          error instanceof S3TransferFailure
            ? error
            : new S3TransferFailure(transferAttempted ? 'transfer_failed' : 'credentials_unavailable', transferAttempted);
        const secondaryMount = revision.destination.offVmPolicy === 'secondary' ? this.options.independentMount : undefined;
        const independentVerified = secondaryMount && (await this.verifyIndependentArtifact(secondaryMount, artifactDirectory, sumsSha));
        if (!independentVerified) {
          const failedState = s3Failure.retryable ? 'UNKNOWN' : 'FAILED';
          const reason = secondaryMount && !s3Failure.retryable ? 'independent_artifact_invalid' : s3Failure.reasonCode;
          await client.query(
            "UPDATE codexia_backup.runs SET state = $2, phase = $3, reason_code = $4, observed_at = clock_timestamp() WHERE id = $1 AND state IN ('RUNNING', 'UNKNOWN')",
            [runId, failedState, s3Failure.retryable ? 'recovery_required' : 'failed', reason],
          );
          if (s3Failure.retryable) throw new RetryableControlError(reason);
          throw new Error(
            secondaryMount
              ? 'S3 and independent artifact verification failed'
              : revision.destination.offVmPolicy === 'required'
                ? 'Required S3 ciphertext readback failed'
                : 'S3 backup failed and no secondary protection is configured',
          );
        }
        finalState = 'FAILED';
        reasonCode = s3Failure.reasonCode;
        evidence = {
          offVmMethod: 'independent_mount',
          independentArtifactSha256: sumsSha,
          s3Status: 'failed',
          s3ReasonCode: s3Failure.reasonCode,
        };
      }
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(66501)');
      const { rowCount } = await client.query(
        "UPDATE codexia_backup.runs SET state = $5, phase = 'complete', reason_code = $6, manifest_sha256 = $2, evidence = $3, observed_at = clock_timestamp() WHERE id = $1 AND state IN ('RUNNING', 'UNKNOWN') AND (($4 = 'deploy' AND kind = 'deploy') OR ($4 <> 'deploy' AND kind IN ('manual', 'scheduled')))",
        [runId, sumsSha, evidence, kind, finalState, reasonCode],
      );
      if (rowCount !== 1) throw new Error('Backup receipt could not be committed');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async verifyIndependentArtifact(mountPath: string, artifactDirectory: string, manifestSha: string): Promise<boolean> {
    try {
      const mount = await realpath(mountPath);
      const artifact = await realpath(artifactDirectory);
      if (dirname(artifact) !== mount) return false;
      const { stdout } = await execute(this.options.backupScript, ['validate-independent-artifact', mount, artifact], {
        timeout: 15_000,
        maxBuffer: 1024,
        killSignal: 'SIGKILL',
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      });
      return stdout === manifestSha || stdout === `${manifestSha}\n`;
    } catch {
      return false;
    }
  }

  async terminate(runId: string, kind: 'manual' | 'deploy', state: 'FAILED' | 'UNKNOWN', reasonCode: string) {
    if (!uuid.safeParse(runId).success || !/^[a-z][a-z0-9_]{1,63}$/u.test(reasonCode))
      throw new Error('Backup run termination input is invalid');
    await this.options.pool.query(
      `UPDATE codexia_backup.runs SET state = $3, phase = CASE WHEN $3 = 'UNKNOWN' THEN 'recovery_required' ELSE 'failed' END,
       reason_code = $4, observed_at = clock_timestamp() WHERE id = $1 AND (($2 = 'deploy' AND kind = 'deploy') OR ($2 <> 'deploy' AND kind IN ('manual', 'scheduled'))) AND state IN ('QUEUED', 'RUNNING', 'UNKNOWN') AND reason_code IS DISTINCT FROM $5`,
      [runId, kind, state, reasonCode, restoredBackupUnknownReason],
    );
  }

  async deployInterrupted(runId: string) {
    await this.terminate(runId, 'deploy', 'UNKNOWN', 'deployment_interrupted');
  }

  /**
   * Read-only proof that the pre-change backup of an interrupted deployment finished with durable off-VM evidence.
   * A resumed schema change may reuse it only while the run itself says so; it never creates or alters a run.
   */
  async deployFinished(runId: string): Promise<string> {
    if (!uuid.safeParse(runId).success) throw new Error('Backup run input is invalid');
    const {
      rows: [row],
    } = await this.options.pool.query<{ state: string; manifest_sha256: string | null; evidence: Record<string, unknown> | null }>(
      "SELECT state, manifest_sha256, evidence FROM codexia_backup.runs WHERE id = $1 AND kind = 'deploy'",
      [runId],
    );
    const verified = row?.state === 'REMOTE_VERIFIED' || (row?.state === 'FAILED' && row.evidence?.offVmMethod === 'independent_mount');
    if (!row || !verified || !row.manifest_sha256) throw new Error('Pre-change backup has no verified durable evidence');
    return row.manifest_sha256;
  }
  async manualInterrupted(runId: string) {
    await this.terminate(runId, 'manual', 'UNKNOWN', 'manual_interrupted');
  }
  async deployFail(runId: string, reason: string) {
    await this.terminate(runId, 'deploy', 'FAILED', reason);
  }
  async manualFail(runId: string, reason: string) {
    await this.terminate(runId, 'manual', 'FAILED', reason);
  }

  async recordRestore(runId: string, receiptPath: string) {
    if (!uuid.safeParse(runId).success || !isAbsolute(receiptPath)) throw new Error('Restore receipt input is invalid');
    const receiptBytes = await readPrivateBackupFile(receiptPath);
    const receipt = z
      .discriminatedUnion('format', [
        z.strictObject({
          format: z.literal('codexia-restore-receipt/v1'),
          checksumManifestSha256: manifestSchema,
          databaseLogicalSha256: manifestSchema.optional(),
          readyImageDigest: imageDigestSchema.optional(),
          verifiedLedger: imageDigestSchema.optional(),
        }),
        z.strictObject({
          format: z.literal('codexia-restore-receipt/v2'),
          repositoryId: manifestSchema,
          snapshotId: manifestSchema,
          databaseFingerprint: manifestSchema,
          dumpSha256: manifestSchema,
          databaseLogicalSha256: manifestSchema,
          readyImageDigest: imageDigestSchema.optional(),
          verifiedLedger: imageDigestSchema.optional(),
        }),
      ])
      .refine(value => Boolean(value.readyImageDigest) === Boolean(value.verifiedLedger))
      .parse(JSON.parse(receiptBytes));
    const {
      rows: [run],
    } = await this.options.pool.query<{
      source_sha: string | null;
      image_digest: string | null;
      manifest_sha256: string | null;
      state: string;
      evidence: Record<string, unknown> | null;
    }>(
      'SELECT source_sha, COALESCE(image_digest, candidate_image_digest) AS image_digest, manifest_sha256, state, evidence FROM codexia_backup.runs WHERE id = $1',
      [runId],
    );
    const resticMatches =
      receipt.format !== 'codexia-restore-receipt/v2' ||
      (run?.evidence?.offVmMethod === 'restic' &&
        run.evidence.repositoryId === receipt.repositoryId &&
        run.evidence.snapshotId === receipt.snapshotId &&
        run.evidence.databaseFingerprint === receipt.databaseFingerprint &&
        run.evidence.dumpSha256 === receipt.dumpSha256 &&
        receipt.databaseLogicalSha256 === receipt.databaseFingerprint);
    const sourceDigestMatches =
      receipt.format === 'codexia-restore-receipt/v2'
        ? run?.manifest_sha256 === receipt.dumpSha256
        : run?.manifest_sha256 === receipt.checksumManifestSha256;
    if (
      !run?.source_sha ||
      !run.manifest_sha256 ||
      !sourceDigestMatches ||
      !resticMatches ||
      run.state !== 'REMOTE_VERIFIED'
    ) {
      throw new Error('Restore receipt does not match a remotely verified source run');
    }
    if (receipt.readyImageDigest && receipt.readyImageDigest !== run.image_digest) {
      throw new Error('Restore readiness receipt identifies a different backup source image');
    }
    const receiptSha = createHash('sha256').update(receiptBytes).digest('hex');
    await this.options.pool.query(
      `INSERT INTO codexia_backup.restore_drills (id, run_id, source_sha, manifest_sha256, receipt_sha256, api_ready)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (run_id, receipt_sha256) DO NOTHING`,
      [randomUUID(), runId, run.source_sha, run.manifest_sha256, receiptSha, Boolean(receipt.readyImageDigest)],
    );
  }

  async reconcileRestoredJournal(receiptPath: string, approvedReceiptSha: string, executorFenceSha: string): Promise<void> {
    manifestSchema.parse(executorFenceSha);
    const receipt = transferReceiptSchema.parse(await this.readApprovedRestoreEvidence(receiptPath, approvedReceiptSha));
    await this.withRestoredJournal(async client => {
      const {
        rows: [selected],
      } = await client.query<{
        state: string;
        reason_code: string | null;
        source_sha: string | null;
        manifest_sha256: string | null;
        evidence: Record<string, unknown> | null;
      }>('SELECT state, reason_code, source_sha, manifest_sha256, evidence FROM codexia_backup.runs WHERE id = $1 FOR UPDATE', [
        receipt.backupId,
      ]);
      if (
        !selected ||
        selected.source_sha !== receipt.sourceIdentity ||
        (selected.manifest_sha256 !== null && selected.manifest_sha256 !== receipt.sha256sumsSha256)
      ) {
        throw new Error('Restore transfer receipt does not match the selected journal run');
      }
      if (selected.state === 'REMOTE_VERIFIED') {
        if (selected.evidence?.receiptSha256 !== approvedReceiptSha || selected.evidence?.executorFenceSha256 !== executorFenceSha) {
          throw new Error('Restored journal was reconciled against different evidence');
        }
        return;
      }
      if (selected.state !== 'RUNNING' && selected.state !== 'UNKNOWN') throw new Error('Restored journal run cannot be reconciled');
      const alreadyQuarantined = selected.reason_code === restoredBackupUnknownReason;
      if (alreadyQuarantined && selected.evidence?.executorFenceSha256 !== executorFenceSha)
        throw new Error('Restored journal run was fenced against different evidence');
      await client.query(
        `UPDATE codexia_backup.runs SET state = 'REMOTE_VERIFIED', phase = 'complete', reason_code = NULL,
             manifest_sha256 = $2, evidence = COALESCE(evidence, '{}'::jsonb) || $3::jsonb, observed_at = clock_timestamp() WHERE id = $1`,
        [
          receipt.backupId,
          receipt.sha256sumsSha256,
          {
            offVmMethod: 's3',
            backupId: receipt.backupId,
            markerSha256: receipt.markerSha256,
            manifestSha256: receipt.sha256sumsSha256,
            receiptSha256: approvedReceiptSha,
            verifiedAt: receipt.verifiedAt,
            executorFenceSha256: executorFenceSha,
          },
        ],
      );
      if (alreadyQuarantined) return;
      const fenceEvidence = { executorFenceSha256: executorFenceSha, restoreTransferReceiptSha256: approvedReceiptSha };
      await client.query(
        `UPDATE codexia_backup.runs SET state = 'BLOCKED', phase = 'blocked',
             reason_code = 'restored_request_not_replayed', evidence = COALESCE(evidence, '{}'::jsonb) || $1::jsonb,
             observed_at = clock_timestamp() WHERE state = 'QUEUED'`,
        [fenceEvidence],
      );
      await client.query(
        `UPDATE codexia_backup.runs SET state = 'UNKNOWN', phase = 'recovery_required', reason_code = $1,
             evidence = COALESCE(evidence, '{}'::jsonb) || $2::jsonb || jsonb_build_object('restoredReasonCode', reason_code),
             observed_at = clock_timestamp() WHERE state IN ('RUNNING', 'UNKNOWN') AND reason_code IS DISTINCT FROM $1`,
        [restoredBackupUnknownReason, fenceEvidence],
      );
      await client.query(
        `UPDATE codexia_backup.operations SET state = 'BLOCKED', reason_code = 'restored_request_not_replayed',
             evidence = COALESCE(evidence, '{}'::jsonb) || $1::jsonb, observed_at = clock_timestamp() WHERE state IN ('QUEUED', 'RUNNING')`,
        [fenceEvidence],
      );
      await client.query('UPDATE codexia_backup.state SET active_usable = false, run_executor_enabled = false, executor_seen_at = NULL');
    });
  }

  async reconcileRestoredAbsence(evidencePath: string, approvedEvidenceSha: string): Promise<void> {
    const evidence = missingTransferEvidenceSchema.parse(await this.readApprovedRestoreEvidence(evidencePath, approvedEvidenceSha));
    await this.withRestoredJournal(async client => {
      const { rowCount } = await client.query(
        `UPDATE codexia_backup.runs SET state = 'FAILED', phase = 'failed', reason_code = 'restored_no_verified_transfer',
           evidence = evidence || jsonb_build_object('dispositionSha256', $3::text), observed_at = clock_timestamp()
         WHERE id = $1 AND state = 'UNKNOWN' AND reason_code = $2 AND evidence ->> 'executorFenceSha256' = $4`,
        [evidence.backupId, restoredBackupUnknownReason, approvedEvidenceSha, evidence.executorFenceSha256],
      );
      if (rowCount === 1) return;
      const { rowCount: existing } = await client.query(
        `SELECT 1 FROM codexia_backup.runs WHERE id = $1 AND state = 'FAILED' AND reason_code = 'restored_no_verified_transfer'
           AND evidence ->> 'executorFenceSha256' = $2 AND evidence ->> 'dispositionSha256' = $3`,
        [evidence.backupId, evidence.executorFenceSha256, approvedEvidenceSha],
      );
      if (existing !== 1) throw new Error('No matching restored journal run exists for the approved disposition');
    });
  }

  private async withRestoredJournal(operation: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await this.options.pool.connect();
    try {
      await backupTransaction(client, async () => {
        const {
          rows: [lock],
        } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS locked', [backupExecutorLock]);
        if (!lock?.locked) throw new Error('Backup executor must stop before restoring the journal');
        await operation(client);
      });
    } finally {
      client.release();
    }
  }

  private async readApprovedRestoreEvidence(path: string, digest: string): Promise<unknown> {
    if (!isAbsolute(path)) throw new Error('Restore evidence path must be absolute');
    manifestSchema.parse(digest);
    const bytes = await readPrivateBackupFile(path);
    if (createHash('sha256').update(bytes).digest('hex') !== digest)
      throw new Error('Restore receipt digest does not match the approved evidence');
    return JSON.parse(bytes);
  }

  private validateStart(runId: string, sourceSha: string, imageDigest: string, candidateSha?: string, candidateDigest?: string) {
    if (
      !uuid.safeParse(runId).success ||
      !sourceShaSchema.safeParse(sourceSha).success ||
      !imageDigestSchema.safeParse(imageDigest).success ||
      (candidateSha === undefined) !== (candidateDigest === undefined) ||
      (candidateSha !== undefined && !sourceShaSchema.safeParse(candidateSha).success) ||
      (candidateDigest !== undefined && !imageDigestSchema.safeParse(candidateDigest).success)
    )
      throw new Error('Backup run identity is invalid');
  }

  private async credential(client: import('pg').PoolClient, revision: BackupRevision): Promise<BackupCredential | null> {
    const { destination } = revision;
    if (destination.credentialMode === 'operator-role') {
      const value = this.options.config.operatorCredential;
      return value?.origin === destination.endpoint
        ? {
            accessKeyId: value.accessKeyId,
            secretAccessKey: value.secretAccessKey,
            ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}),
          }
        : null;
    }
    if (!revision.key_id || !revision.credential_id) return null;
    const {
      rows: [record],
    } = await client.query<{ envelope: SealedBackupCredential }>('SELECT envelope FROM codexia_backup.credentials WHERE id = $1', [
      revision.credential_id,
    ]);
    if (!record) return null;
    for (const file of this.options.config.privateKeyFiles) {
      try {
        const pem = await readPrivateBackupFile(file);
        if (backupCredentialKeyId(createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString()) !== revision.key_id) continue;
        const credential = openBackupCredential(pem, record.envelope, backupCredentialBinding(destination));
        if (!credential.accessKeyId || !credential.secretAccessKey) return null;
        return {
          accessKeyId: credential.accessKeyId,
          secretAccessKey: credential.secretAccessKey,
          ...(credential.sessionToken ? { sessionToken: credential.sessionToken } : {}),
        };
      } catch {
        // An unreadable or invalid key does not block a later matching key.
      }
    }
    return null;
  }

  private async upload(
    runId: string,
    artifactDirectory: string,
    sourceSha: string,
    expectedManifestSha: string,
    revision: BackupRevision,
    credential: BackupCredential,
  ) {
    const { destination } = revision;
    const origin = destination.provider === 's3-compatible' ? destination.endpoint : undefined;
    const profile = {
      schemaVersion: 1,
      provider: destination.provider,
      region: destination.region,
      bucket: destination.bucket,
      prefix: destination.prefix,
      endpointUrl: origin ?? null,
      allowedOrigins: origin ? [origin] : [],
      addressingStyle: destination.addressing === 'path-style' ? 'path' : 'virtual',
      ...(destination.retentionRequest?.days !== undefined && {
        retentionMode: 'BUCKET_DEFAULT',
        retentionDays: destination.retentionRequest.days,
      }),
      ...(origin && this.options.config.transportByOrigin[origin]?.caBundle
        ? { caBundle: this.options.config.transportByOrigin[origin].caBundle }
        : {}),
      ...(origin && this.options.config.transportByOrigin[origin]?.allowedPrivateAddresses
        ? { allowedPrivateAddresses: this.options.config.transportByOrigin[origin].allowedPrivateAddresses }
        : {}),
    };
    const receiptPath = join(this.options.receiptDirectory, `${runId}.json`);
    const temp = await import('node:fs/promises').then(fs => fs.mkdtemp(join(tmpdir(), 'codexia-backup-')));
    try {
      const fs = await import('node:fs/promises');
      const profilePath = join(temp, 'profile.json');
      await fs.writeFile(profilePath, JSON.stringify(profile), { mode: 0o600, flag: 'wx' });
      const result = await new Promise<{ markerSha256: string; receiptSha256: string; verifiedAt: string }>(
        (resolveResult, rejectResult) => {
          const child = execFile(
            this.options.python,
            [
              this.options.transferScript,
              'upload',
              '--profile',
              profilePath,
              '--artifact-dir',
              artifactDirectory,
              '--backup-id',
              runId,
              '--source-identity',
              sourceSha,
              '--receipt',
              receiptPath,
              '--credential-stdin',
              '--machine-result',
            ],
            {
              timeout: 60 * 60_000,
              maxBuffer: 8192,
              killSignal: 'SIGKILL',
              env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' },
            },
            async (error, stdout) => {
              try {
                if (error) {
                  const outcome = z
                    .strictObject({
                      status: z.enum(['FAILED', 'UNKNOWN']),
                      reasonCode: z.enum(['credentials_unavailable', 's3_unavailable', 'transfer_failed', 'artifact_invalid']),
                    })
                    .safeParse(JSON.parse(stdout || '{}'));
                  if (outcome.success) {
                    throw new S3TransferFailure(outcome.data.reasonCode, outcome.data.status === 'UNKNOWN');
                  }
                  throw new S3TransferFailure('s3_unavailable', true);
                }
                const output = JSON.parse(stdout) as { status?: string; markerSha256?: string };
                if (output.status !== 'VERIFIED' || typeof output.markerSha256 !== 'string')
                  throw new Error('S3 verification receipt is missing');
                const bytes = await readPrivateBackupFile(receiptPath);
                const receipt = transferReceiptSchema.parse(JSON.parse(bytes));
                if (
                  receipt.backupId !== runId ||
                  receipt.sourceIdentity !== sourceSha ||
                  receipt.sha256sumsSha256 !== expectedManifestSha ||
                  receipt.markerSha256 !== output.markerSha256
                )
                  throw new S3TransferFailure('artifact_invalid', false);
                resolveResult({
                  markerSha256: receipt.markerSha256,
                  receiptSha256: createHash('sha256').update(bytes).digest('hex'),
                  verifiedAt: receipt.verifiedAt,
                });
              } catch (failure) {
                rejectResult(failure);
              }
            },
          );
          child.stdin?.on('error', () => undefined);
          child.stdin?.end(JSON.stringify(credential));
        },
      );
      return result;
    } finally {
      const fs = await import('node:fs/promises');
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
}

async function main(argv: string[]) {
  const databaseUrl = readCodexiaEnvironment('BACKUP_EXECUTOR_DATABASE_URL');
  const policyPath = readCodexiaEnvironment('BACKUP_POLICY_FILE');
  const configPath = readCodexiaEnvironment('BACKUP_EXECUTOR_CONFIG_FILE');
  const python = readCodexiaEnvironment('BACKUP_PYTHON');
  const transferScript = readCodexiaEnvironment('BACKUP_TRANSFER_SCRIPT');
  const receiptDirectory = readCodexiaEnvironment('BACKUP_RECEIPT_DIRECTORY');
  const backupScript = readCodexiaEnvironment('BACKUP_SCRIPT') ?? '/home/codexia/.local/bin/codexia-backup';
  const independentMount = readCodexiaEnvironment('BACKUP_SECONDARY_INDEPENDENT_MOUNT');
  if (
    !databaseUrl ||
    !policyPath ||
    !configPath ||
    !python ||
    !transferScript ||
    !receiptDirectory ||
    !isAbsolute(python) ||
    !isAbsolute(transferScript) ||
    !isAbsolute(receiptDirectory) ||
    !isAbsolute(backupScript) ||
    (independentMount && !isAbsolute(independentMount))
  )
    throw new Error('Backup control settings are incomplete');
  const policy = backupPolicySchema.parse(JSON.parse(await readFile(policyPath, 'utf8')));
  const config = backupExecutorConfigSchema.parse(JSON.parse(await readPrivateBackupFile(configPath)));
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 8_000 });
  const control = new BackupConsoleControl({
    pool,
    policy,
    config,
    python,
    transferScript,
    receiptDirectory,
    backupScript,
    ...(independentMount ? { independentMount } : {}),
  });
  try {
    const [command, ...args] = argv;
    // Each branch below checks the exact argument count before using these.
    const [arg0 = '', arg1 = '', arg2 = '', arg3 = '', arg4 = '', arg5 = ''] = args;
    let output = '';
    if (command === 'deploy-start' && args.length === 5) output = await control.deployStart(arg0, arg1, arg2, arg3, arg4);
    else if (command === 'deploy-active-revision' && args.length === 0) output = await control.activeRevisionForDeploy();
    else if (command === 'deploy-revision' && args.length === 1) output = await control.deployRevision(arg0);
    else if (command === 'deploy-restic-receipt' && args.length === 1) output = await control.deployResticReceipt(arg0);
    else if (command === 'deploy-finish' && args.length === 3) await control.finish(arg0, arg1, arg2, 'deploy');
    else if (command === 'deploy-restic-finish' && args.length === 6)
      await control.finishRestic(arg0, arg1, arg2, arg3, arg4, arg5, 'deploy');
    else if (command === 'deploy-interrupted' && args.length === 1) await control.deployInterrupted(arg0);
    else if (command === 'deploy-finished' && args.length === 1) output = await control.deployFinished(arg0);
    else if (command === 'deploy-fail' && args.length === 2) await control.deployFail(arg0, arg1);
    else if (command === 'manual-start' && args.length === 3) output = await control.manualStart(arg0, arg1, arg2);
    else if (command === 'scheduled-start' && args.length === 4)
      output = await control.scheduledStart(arg0, arg1, arg2, arg3);
    else if (command === 'manual-restic-finish' && args.length === 6)
      await control.finishRestic(arg0, arg1, arg2, arg3, arg4, arg5, 'manual');
    else if (command === 'manual-finish' && args.length === 3) {
      try {
        await control.finish(arg0, arg1, arg2, 'manual');
      } catch (error) {
        if (error instanceof RetryableControlError) throw error;
        let current: { state: string; manifest_sha256: string | null; evidence: Record<string, unknown> | null } | undefined;
        try {
          const {
            rows: [row],
          } = await pool.query<{ state: string; manifest_sha256: string | null; evidence: Record<string, unknown> | null }>(
            "SELECT state, manifest_sha256, evidence FROM codexia_backup.runs WHERE id = $1 AND kind IN ('manual', 'scheduled')",
            [arg0],
          );
          current = row;
        } catch {
          throw new RetryableControlError('manual_finish_unresolved');
        }
        if (current?.manifest_sha256 === arg2 && current.state === 'REMOTE_VERIFIED') return;
        if (current?.manifest_sha256 === arg2 && current.state === 'FAILED' && current.evidence?.offVmMethod === 'independent_mount')
          return;
        if (current?.state === 'FAILED') throw new TerminalControlError('Backup run failed with a durable receipt');
        throw new RetryableControlError('manual_finish_unresolved');
      }
    } else if (command === 'manual-interrupted' && args.length === 1) await control.manualInterrupted(arg0);
    else if (command === 'manual-fail' && args.length === 2) await control.manualFail(arg0, arg1);
    else if (command === 'record-restore' && args.length === 2) await control.recordRestore(arg0, arg1);
    else if (command === 'reconcile-restored-journal' && args.length === 3) {
      await control.reconcileRestoredJournal(arg0, arg1, arg2);
    } else if (command === 'reconcile-restored-absence' && args.length === 2) {
      await control.reconcileRestoredAbsence(arg0, arg1);
    } else if (command === 'recover' && args.length === 0) {
      // The host runner owns durable intent replay and service restoration. Unknown rows are
      // not rewritten here: recovery must attach a validated receipt or remain visibly unknown.
      await pool.query("SELECT 1 FROM codexia_backup.runs WHERE state = 'UNKNOWN' LIMIT 1");
    } else throw new Error('Unsupported backup control command');
    if (output) process.stdout.write(`${output}\n`);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main(process.argv.slice(2)).catch(error => {
    process.stderr.write('Backup control operation failed.\n');
    process.exitCode = error instanceof RetryableControlError ? error.code : error instanceof TerminalControlError ? error.code : 1;
  });
}
