/// <reference lib="esnext.temporal" />

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  backupExecutorLock,
  readPrivateBackupFile,
  restoredBackupUnknownReason,
} from './backup-console-executor.js';
import { allowedBackupDestination, allowedBackupMaintenanceWindow, backupPolicySchema } from './backup-console-routes.js';
import { backupTransaction, readBackupRevision } from './backup-console-store.js';
import { readCodexiaEnvironment } from './environment.js';

import { readQueryAsset } from './query-assets.js';

const SQL_DEPLOY_REVISION_READ_RUN = readQueryAsset('backup-console-control/deploy-revision-read-run');
const SQL_DEPLOY_RESTIC_RECEIPT_READ_RUN = readQueryAsset('backup-console-control/deploy-restic-receipt-read-run');
const SQL_SCHEDULED_READ_SLOT = readQueryAsset('backup-console-control/scheduled-read-slot');
const SQL_SCHEDULED_INSERT_RUN = readQueryAsset('backup-console-control/scheduled-insert-run');
const SQL_FINISH_RESTIC_READ_RUN = readQueryAsset('backup-console-control/finish-restic-read-run');
const SQL_FINISH_RESTIC_WRITE_RUN = readQueryAsset('backup-console-control/finish-restic-write-run');
const SQL_DEPLOY_START_SELECT_STATEMENT = readQueryAsset('backup-console/lock-mutation');
const SQL_DEPLOY_START_SELECT_RUNS = readQueryAsset('backup-console-control/deploy-start-select-runs');
const SQL_DEPLOY_START_SELECT_STATE = readQueryAsset('backup-console-control/deploy-start-select-state');
const SQL_HAS_PENDING_RUNS = readQueryAsset('backup-console/has-pending-runs');
const SQL_DEPLOY_START_SELECT_OPERATIONS = readQueryAsset('backup-console/has-pending-operations');
const SQL_DEPLOY_START_CHECK_BLOCKING_RUNS = readQueryAsset('backup-console-control/deploy-start-check-blocking-runs');
const SQL_DEPLOY_START_INSERT_RUNS = readQueryAsset('backup-console-control/deploy-start-insert-runs');
const SQL_MANUAL_START_SELECT_RUNS = readQueryAsset('backup-console-control/manual-start-select-runs');
const SQL_MANUAL_START_UPDATE_RUNS = readQueryAsset('backup-console-control/manual-start-update-runs');
const SQL_MANUAL_START_SELECT_STATE = readQueryAsset('backup-console-control/manual-start-select-state');
const SQL_MANUAL_START_MARK_RUN_QUIESCING = readQueryAsset('backup-console-control/manual-start-mark-run-quiescing');
const SQL_TERMINATE_UPDATE_RUNS = readQueryAsset('backup-console-control/terminate-update-runs');
const SQL_DEPLOY_FINISHED_SELECT_RUNS = readQueryAsset('backup-console-control/deploy-finished-select-runs');
const SQL_RECORD_RESTORE_SELECT_RUNS = readQueryAsset('backup-console-control/record-restore-select-runs');
const SQL_RECORD_RESTORE_INSERT_RESTORE_DRILLS = readQueryAsset('backup-console-control/record-restore-insert-restore-drills');
const SQL_RECONCILE_RESTORED_JOURNAL_SELECT_RUNS = readQueryAsset('backup-console-control/reconcile-restored-journal-select-runs');
const SQL_RECONCILE_RESTORED_JOURNAL_UPDATE_RUNS = readQueryAsset('backup-console-control/reconcile-restored-journal-update-runs');
const SQL_RECONCILE_RESTORED_JOURNAL_BLOCK_QUEUED_RUNS = readQueryAsset(
  'backup-console-control/reconcile-restored-journal-block-queued-runs',
);
const SQL_RECONCILE_RESTORED_JOURNAL_QUARANTINE_UNRESOLVED_RUNS = readQueryAsset(
  'backup-console-control/reconcile-restored-journal-quarantine-unresolved-runs',
);
const SQL_RECONCILE_RESTORED_JOURNAL_UPDATE_OPERATIONS = readQueryAsset(
  'backup-console-control/reconcile-restored-journal-update-operations',
);
const SQL_RECONCILE_RESTORED_JOURNAL_UPDATE_STATE = readQueryAsset('backup-console-control/reconcile-restored-journal-update-state');
const SQL_RECONCILE_RESTORED_ABSENCE_UPDATE_RUNS = readQueryAsset('backup-console-control/reconcile-restored-absence-update-runs');
const SQL_RECONCILE_RESTORED_ABSENCE_SELECT_RUNS = readQueryAsset('backup-console-control/reconcile-restored-absence-select-runs');
const SQL_WITH_RESTORED_JOURNAL_SELECT_STATEMENT = readQueryAsset('backup-console-control/with-restored-journal-select-statement');
const SQL_MAIN_SELECT_UNKNOWN_RUNS = readQueryAsset('backup-console-control/main-select-unknown-runs');

const uuid = z.uuid();
const execute = promisify(execFile);
const sourceShaSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const imageDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const manifestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const resticReceiptSchema = z.strictObject({
  repositoryId: manifestSchema,
  snapshotId: manifestSchema,
  databaseFingerprint: manifestSchema,
  dumpSha256: manifestSchema,
});
const legacyTransferReceiptSchema = z.strictObject({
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
class TerminalControlError extends Error {
  readonly code = 1;
}


export class BackupConsoleControl {
  constructor(
    private readonly options: {
      pool: Pool;
      policy: z.infer<typeof backupPolicySchema>;
      backupScript: string;
    },
  ) {}

  async deployStart(runId: string, sourceSha: string, imageDigest: string, candidateSha: string, candidateDigest: string) {
    this.validateStart(runId, sourceSha, imageDigest, candidateSha, candidateDigest);
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(SQL_DEPLOY_START_SELECT_STATEMENT);
      const {
        rows: [existing],
      } = await client.query<{
        id: string;
        source_sha: string | null;
        image_digest: string | null;
        candidate_source_sha: string;
        candidate_image_digest: string;
      }>(SQL_DEPLOY_START_SELECT_RUNS, [runId]);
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
        SQL_DEPLOY_START_SELECT_STATE,
      );
      if (!state?.active_revision) throw new Error('Active off-VM backup destination is unavailable');
      const revision = await readBackupRevision(client, state.active_revision);
      if (!revision || !allowedBackupDestination(revision.destination, this.options.policy))
        throw new Error('Active off-VM backup destination is unavailable');
      if (revision.destination.offVmPolicy === 'required' && (!state.active_usable || state.active_health !== 'ready'))
        throw new Error('Required off-VM backup destination is unavailable');
      const { rowCount: operationCount } = await client.query(
        SQL_DEPLOY_START_SELECT_OPERATIONS,
      );
      if (operationCount) throw new Error('Backup configuration operation is in progress');
      const { rowCount } = await client.query(SQL_DEPLOY_START_CHECK_BLOCKING_RUNS, [restoredBackupUnknownReason]);
      if (rowCount) throw new Error('Another backup run requires recovery');
      await client.query(SQL_DEPLOY_START_INSERT_RUNS, [
        runId,
        `deploy:${runId}`,
        revision.revision,
        sourceSha,
        imageDigest,
        candidateSha,
        candidateDigest,
      ]);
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
      SQL_DEPLOY_START_SELECT_STATE,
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
      SQL_DEPLOY_REVISION_READ_RUN,
      [runId],
    );
    const {
      rows: [state],
    } = await this.options.pool.query<{ active_revision: number | null }>(
      SQL_MANUAL_START_SELECT_STATE,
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
      SQL_DEPLOY_RESTIC_RECEIPT_READ_RUN,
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
        }>(SQL_MANUAL_START_SELECT_RUNS, [runId]);
        if (!run || !['QUEUED', 'RUNNING'].includes(run.state)) throw new Error('Manual run is not claimable');
        if (!allowedBackupMaintenanceWindow(this.options.policy, run.maintenance_window_id)) {
          if (run.state === 'RUNNING' && run.phase === 'starting' && run.source_sha === null) {
            await client.query(SQL_MANUAL_START_UPDATE_RUNS, [runId]);
          }
          return false;
        }
        const {
          rows: [state],
        } = await client.query<{ active_revision: number | null }>(SQL_MANUAL_START_SELECT_STATE);
        if (state?.active_revision !== run.revision) throw new Error('Active backup revision changed');
        if (run.source_sha && (run.source_sha !== sourceSha || run.image_digest !== imageDigest))
          throw new Error('Manual run source identity changed');
        await client.query(
          SQL_MANUAL_START_MARK_RUN_QUIESCING,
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
      await client.query(SQL_DEPLOY_START_SELECT_STATEMENT);
      const state = await client.query<{ active_revision: number | null; active_usable: boolean; active_health: string }>(
        SQL_DEPLOY_START_SELECT_STATE,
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
        SQL_SCHEDULED_READ_SLOT,
        [slotKey],
      );
      if (existing.rowCount) {
        await client.query('COMMIT');
        return 'already';
      }
      const operation = await client.query(SQL_DEPLOY_START_SELECT_OPERATIONS);
      const run = await client.query(SQL_HAS_PENDING_RUNS);
      if (operation.rowCount || run.rowCount) throw new TerminalControlError('Another backup operation is in progress');
      await client.query(
        SQL_SCHEDULED_INSERT_RUN,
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
      await client.query(SQL_DEPLOY_START_SELECT_STATEMENT);
      const {
        rows: [run],
      } = await client.query<{
        revision: number | null;
        state: string;
        reason_code: string | null;
        evidence: Record<string, unknown> | null;
      }>(
        SQL_FINISH_RESTIC_READ_RUN,
        [runId, kind],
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
        SQL_FINISH_RESTIC_WRITE_RUN,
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

  async terminate(runId: string, kind: 'manual' | 'deploy', state: 'FAILED' | 'UNKNOWN', reasonCode: string) {
    if (!uuid.safeParse(runId).success || !/^[a-z][a-z0-9_]{1,63}$/u.test(reasonCode))
      throw new Error('Backup run termination input is invalid');
    await this.options.pool.query(SQL_TERMINATE_UPDATE_RUNS, [runId, kind, state, reasonCode, restoredBackupUnknownReason]);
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
      SQL_DEPLOY_FINISHED_SELECT_RUNS,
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
          directSchemaDiffVerified: z.literal(true).optional(),
        }),
        z.strictObject({
          format: z.literal('codexia-restore-receipt/v2'),
          repositoryId: manifestSchema,
          snapshotId: manifestSchema,
          databaseFingerprint: manifestSchema,
          dumpSha256: manifestSchema,
          databaseLogicalSha256: manifestSchema,
          readyImageDigest: imageDigestSchema.optional(),
          directSchemaDiffVerified: z.literal(true).optional(),
        }),
      ])
      .refine(value => Boolean(value.readyImageDigest) === Boolean(value.directSchemaDiffVerified))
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
      SQL_RECORD_RESTORE_SELECT_RUNS,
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
      SQL_RECORD_RESTORE_INSERT_RESTORE_DRILLS,
      [randomUUID(), runId, run.source_sha, run.manifest_sha256, receiptSha, Boolean(receipt.readyImageDigest)],
    );
  }

  async reconcileRestoredJournal(receiptPath: string, approvedReceiptSha: string, executorFenceSha: string): Promise<void> {
    manifestSchema.parse(executorFenceSha);
    const receipt = legacyTransferReceiptSchema.parse(await this.readApprovedRestoreEvidence(receiptPath, approvedReceiptSha));
    await this.withRestoredJournal(async client => {
      const {
        rows: [selected],
      } = await client.query<{
        state: string;
        reason_code: string | null;
        source_sha: string | null;
        manifest_sha256: string | null;
        evidence: Record<string, unknown> | null;
      }>(SQL_RECONCILE_RESTORED_JOURNAL_SELECT_RUNS, [receipt.backupId]);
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
      await client.query(SQL_RECONCILE_RESTORED_JOURNAL_UPDATE_RUNS, [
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
      ]);
      if (alreadyQuarantined) return;
      const fenceEvidence = { executorFenceSha256: executorFenceSha, restoreTransferReceiptSha256: approvedReceiptSha };
      await client.query(SQL_RECONCILE_RESTORED_JOURNAL_BLOCK_QUEUED_RUNS, [fenceEvidence]);
      await client.query(SQL_RECONCILE_RESTORED_JOURNAL_QUARANTINE_UNRESOLVED_RUNS, [restoredBackupUnknownReason, fenceEvidence]);
      await client.query(SQL_RECONCILE_RESTORED_JOURNAL_UPDATE_OPERATIONS, [fenceEvidence]);
      await client.query(SQL_RECONCILE_RESTORED_JOURNAL_UPDATE_STATE);
    });
  }

  async reconcileRestoredAbsence(evidencePath: string, approvedEvidenceSha: string): Promise<void> {
    const evidence = missingTransferEvidenceSchema.parse(await this.readApprovedRestoreEvidence(evidencePath, approvedEvidenceSha));
    await this.withRestoredJournal(async client => {
      const { rowCount } = await client.query(SQL_RECONCILE_RESTORED_ABSENCE_UPDATE_RUNS, [
        evidence.backupId,
        restoredBackupUnknownReason,
        approvedEvidenceSha,
        evidence.executorFenceSha256,
      ]);
      if (rowCount === 1) return;
      const { rowCount: existing } = await client.query(SQL_RECONCILE_RESTORED_ABSENCE_SELECT_RUNS, [
        evidence.backupId,
        evidence.executorFenceSha256,
        approvedEvidenceSha,
      ]);
      if (existing !== 1) throw new Error('No matching restored journal run exists for the approved disposition');
    });
  }

  private async withRestoredJournal(operation: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await this.options.pool.connect();
    try {
      await backupTransaction(client, async () => {
        const {
          rows: [lock],
        } = await client.query<{ locked: boolean }>(SQL_WITH_RESTORED_JOURNAL_SELECT_STATEMENT, [backupExecutorLock]);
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


}

async function main(argv: string[]) {
  const databaseUrl = readCodexiaEnvironment('BACKUP_EXECUTOR_DATABASE_URL');
  const policyPath = readCodexiaEnvironment('BACKUP_POLICY_FILE');
  const backupScript = readCodexiaEnvironment('BACKUP_SCRIPT') ?? '/home/codexia/.local/bin/codexia-backup';
  if (
    !databaseUrl ||
    !policyPath ||
    !isAbsolute(backupScript)
  )
    throw new Error('Backup control settings are incomplete');
  const policy = backupPolicySchema.parse(JSON.parse(await readFile(policyPath, 'utf8')));
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 8_000 });
  const control = new BackupConsoleControl({
    pool,
    policy,
    backupScript,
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
    else if (command === 'manual-interrupted' && args.length === 1) await control.manualInterrupted(arg0);
    else if (command === 'manual-fail' && args.length === 2) await control.manualFail(arg0, arg1);
    else if (command === 'record-restore' && args.length === 2) await control.recordRestore(arg0, arg1);
    else if (command === 'reconcile-restored-journal' && args.length === 3) {
      await control.reconcileRestoredJournal(arg0, arg1, arg2);
    } else if (command === 'reconcile-restored-absence' && args.length === 2) {
      await control.reconcileRestoredAbsence(arg0, arg1);
    } else if (command === 'recover' && args.length === 0) {
      // The host runner owns durable intent replay and service restoration. Unknown rows are
      // not rewritten here: recovery must attach a validated receipt or remain visibly unknown.
      await pool.query(SQL_MAIN_SELECT_UNKNOWN_RUNS);
    } else throw new Error('Unsupported backup control command');
    if (output) process.stdout.write(`${output}\n`);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main(process.argv.slice(2)).catch(error => {
    process.stderr.write('Backup control operation failed.\n');
    process.exitCode = error instanceof TerminalControlError ? error.code : 1;
  });
}
