import { type FormEvent, type ReactNode, useCallback, useId, useState } from 'react';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { CheckInput, TextInput } from '../ui/Field';
import { Modal, useShownModal } from '../ui/Modal';
import type { BackupSetupStart } from './BackupSetupDialog';
import {
  backupObservation,
  beginBackupAction,
  readBackupAction,
  readConfigOperation,
  submitBackupAction,
  useBackupRead,
  useBackupWorkflow,
} from './backup-actions';
import { backupConsoleClient } from './backup-client';
import * as styles from './backup-console.css';
import { driveFolderUrl, providerLabels, repositoryPath, scheduleLabel } from './backup-destination';
import {
  BackupDetails,
  BackupFeedback,
  type BackupHref,
  BackupRefresh,
  backupQuery,
  backupRecoveryStateLabel,
  backupStateLabel,
  backupTime,
  backupValue,
} from './backup-view';
import * as consoleStyles from './console.css';

export function BackupOverview({
  href,
  onReauthenticate,
  onSetup,
}: {
  href: BackupHref;
  onReauthenticate: () => void;
  onSetup: (start: BackupSetupStart) => void;
}) {
  const uniqueElementId = useId();
  const [actionDialog, setActionDialog] = useState<'manual' | 'disable' | null>(null);
  const load = useCallback(async (signal: AbortSignal) => {
    const [status, config, latestRun, recovery] = await Promise.all([
      backupConsoleClient.status(undefined, signal),
      backupConsoleClient.config(signal),
      // The run history is secondary here: a failed read is shown as unobserved, not as "never run".
      backupConsoleClient.runs(undefined, signal).then(
        page => page.runs[0] ?? null,
        () => undefined,
      ),
      backupConsoleClient.recovery(signal).catch(() => undefined),
    ]);
    const disable = readBackupAction('disable');
    const manual = readBackupAction('manual');
    const [disableResult, manualResult] = await Promise.all([
      disable
        ? readConfigOperation(disable, signal).then(
            value => ({ value, error: null }),
            error => ({ value: null, error }),
          )
        : null,
      manual
        ? (manual.resultId
            ? backupConsoleClient.run(manual.resultId, signal)
            : backupConsoleClient.status(manual.requestId, signal).then(receipt => receipt.run)
          ).then(
            value => ({ value: value?.requestId === manual.requestId ? value : null, error: null }),
            error => ({ value: null, error }),
          )
        : null,
    ]);
    return { status, config, latestRun, recovery, disable, manual, disableResult, manualResult };
  }, []);
  const { read, refresh } = useBackupRead(load);
  const data = read.state === 'ready' ? read.value : null;
  if (data == null && actionDialog != null) setActionDialog(null);
  const verifiedBackup = data?.recovery?.lastVerifiedOffVmBackup ?? data?.status.lastVerifiedOffVmBackup ?? 'unknown';
  const active = data?.config.active;
  const draft = data?.config.draft;
  const pendingDraft = draft && draft.revision !== active?.revision ? draft : null;
  const shown = active ?? pendingDraft;
  const manual = data?.manual?.kind === 'manual' ? data.manual : null;
  const recordedRun = data?.manualResult?.value;
  const unresolvedRun = manual && !recordedRun;
  const runInProgress =
    recordedRun && (recordedRun.status === 'QUEUED' || recordedRun.status === 'RUNNING' || recordedRun.status === 'UNKNOWN');
  const operation = data?.disableResult?.value;
  const mutation = useBackupWorkflow(read, [
    backupObservation(manual, recordedRun, data?.manualResult?.error),
    backupObservation(data?.disable, operation, data?.disableResult?.error),
  ]);
  const disableUnavailable = operation?.status === 'QUEUED' || operation?.status === 'RUNNING';
  const retryDisable = data?.disable?.kind === 'disable' && !operation && mutation.canStart('disable', data.disable);

  function requestRun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = String(new FormData(event.currentTarget).get('window') ?? '').trim();
    if ((!active && !unresolvedRun) || runInProgress || !/^[A-Za-z0-9_-]{1,64}$/u.test(id) || !mutation.canStart('manual', manual))
      return false;
    const action = unresolvedRun ? manual : beginBackupAction({ kind: 'manual', maintenanceWindowId: id });
    void mutation.submit(action, async () => {
      try {
        const saved = await submitBackupAction(action);
        if (saved.resultId) window.location.assign(backupQuery(href, 'history', { run: saved.resultId }));
      } finally {
        refresh();
      }
    });
    return true;
  }

  function requestDisable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ((!active && !retryDisable) || disableUnavailable || !mutation.canStart('disable', data?.disable)) return false;
    const action = retryDisable ? data.disable : active ? beginBackupAction({ kind: 'disable', revision: active.revision }) : null;
    if (!action) return false;
    void mutation.submit(action, async () => {
      try {
        await submitBackupAction(action);
      } finally {
        refresh();
      }
    });
    return true;
  }

  return (
    <>
      <h2>保全状況</h2>
      <BackupRefresh refresh={refresh} disabled={read.state === 'loading' || mutation.busy} />
      <BackupFeedback
        busy={read.state === 'loading' || mutation.busy}
        error={read.state === 'error' ? read.error : (mutation.error ?? data?.manualResult?.error ?? data?.disableResult?.error)}
        onReauthenticate={onReauthenticate}
      />
      {data != null && (
        <>
          <BackupDetails
            items={[
              [
                '保全状態',
                !data.status.enabled
                  ? '未設定・停止中'
                  : data.status.degraded
                    ? '実行サービスの確認が必要'
                    : data.latestRun?.status === 'FAILED' || data.latestRun?.status === 'BLOCKED'
                      ? '最新の実行に問題があります'
                      : data.latestRun === undefined || data.latestRun?.status === 'UNKNOWN'
                        ? '最新の実行結果は未確認'
                        : data.latestRun === null
                          ? '実行記録なし'
                          : verifiedBackup === 'unknown'
                            ? '遠隔保全を未確認'
                            : '遠隔保全の実績あり',
              ],
              [
                '最後に確認した遠隔保全',
                verifiedBackup === 'unknown' ? (
                  '未確認'
                ) : (
                  <a
                    key="off-vm-proof"
                    className={`codexia-console__link ${consoleStyles.link}`}
                    href={backupQuery(href, 'history', { run: verifiedBackup.runId })}
                  >
                    {backupTime(verifiedBackup.observedAt)}
                  </a>
                ),
              ],
              [
                '独立した復元試験',
                <a key="recovery" className={`codexia-console__link ${consoleStyles.link}`} href={href('/console/backups/recovery')}>
                  {backupRecoveryStateLabel(data.recovery?.status)}
                </a>,
              ],
              [
                'Restic 復旧パスワードの VM 外保管',
                shown?.resticPasswordStoredExternally === true ? (active ? '利用者が保管を確認' : '設定案（未適用）の申告') : '未確認',
              ],
              ['定期実行予定', active ? scheduleLabel(active) : '未設定'],
              [
                '最新の実行',
                data.latestRun ? (
                  <a
                    key="latest-run"
                    className={`codexia-console__link ${consoleStyles.link}`}
                    href={backupQuery(href, 'history', { run: data.latestRun.runId })}
                  >
                    {backupTime(data.latestRun.createdAt)} {backupStateLabel(data.latestRun.status)}
                  </a>
                ) : data.latestRun === null ? (
                  '実行記録なし'
                ) : (
                  '未確認'
                ),
              ],
            ]}
          />
          <section className={styles.section} aria-labelledby={`${uniqueElementId}-next-heading`}>
            <h3 id={`${uniqueElementId}-next-heading`}>次の操作</h3>
            {recordedRun != null && (
              <p>
                <a
                  className={`codexia-console__link ${consoleStyles.link}`}
                  href={backupQuery(href, 'history', { run: recordedRun.runId })}
                >
                  前回要求したバックアップ
                </a>
                {' · '}
                {backupStateLabel(recordedRun.status)}
              </p>
            )}
            {Boolean(unresolvedRun) && <p role="status">前回の受付結果は未確認です。同じ要求 ID で照合を続けます。</p>}
            {Boolean(disableUnavailable) && <p role="status">保存先の無効化を処理しています。状態を更新して結果を確認してください。</p>}
            {Boolean(retryDisable) && <p role="status">無効化の受付結果を確認できません。同じ要求を再送できます。</p>}
            <div className={consoleStyles.actions}>
              {retryDisable ? (
                <CommandButton command="CON-30.C" action="open-disable-retry" onRequest={() => setActionDialog('disable')}>
                  同じ無効化要求を再送
                </CommandButton>
              ) : null}
              {(active || unresolvedRun) && !runInProgress && (
                <CommandButton
                  command="CON-30.B"
                  action="open-manual"
                  tone={retryDisable || (!unresolvedRun && pendingDraft) ? 'outline' : undefined}
                  disabled={!mutation.canStart('manual', manual)}
                  onRequest={() => setActionDialog('manual')}
                >
                  {unresolvedRun ? '前回の要求を照合' : '手動バックアップ'}
                </CommandButton>
              )}
              {pendingDraft != null && (
                <CommandButton
                  command="CON-31.A"
                  action="open-verification"
                  tone={unresolvedRun || retryDisable ? 'outline' : undefined}
                  disabled={mutation.busy}
                  onRequest={() => onSetup('verification')}
                >
                  設定案の検証と有効化を続ける
                </CommandButton>
              )}
              <CommandButton
                command="CON-31.A"
                action="open-destination"
                tone={active || pendingDraft || unresolvedRun || retryDisable ? 'outline' : undefined}
                disabled={mutation.busy}
                onRequest={() => onSetup('destination')}
              >
                {active ? '設定を変更' : '保存先を設定'}
              </CommandButton>
            </div>
          </section>
          <details className={styles.section}>
            <summary>保存先・技術詳細</summary>
            <BackupDetails
              items={[
                ['有効な設定', data.status.enabled ? `リビジョン ${data.status.activeRevision}` : '未設定'],
                [
                  '実行サービス',
                  data.status.degraded ? '保全に必要な稼働状態を確認できません' : data.status.enabled ? '劣化の報告なし' : '未確認',
                ],
                ['保存先設定', active ? '有効' : pendingDraft ? '設定案（未適用）' : '未設定'],
                ['保存先の種類', shown ? providerLabels[shown.provider] : '未設定'],
                ['保存先', shown ? backupValue(repositoryPath(shown.provider, shown)) : '未設定'],
                ...(shown?.provider === 'sftp'
                  ? ([
                      ['SFTP 接続先', `${shown.username}@${shown.host}:${shown.port}`],
                      ['SSH ホスト鍵 fingerprint', shown.hostKeyFingerprint ?? '未確認'],
                      ...(shown.publicKey
                        ? ([
                            ['専用 SSH 公開鍵', backupValue(shown.publicKey)],
                            ['専用鍵の fingerprint', shown.publicKeyFingerprint ?? '未確認'],
                          ] as const)
                        : []),
                    ] as const)
                  : []),
                ...(shown?.folderId
                  ? ([
                      [
                        'Drive のフォルダー',
                        <a
                          key="drive-folder"
                          className={`codexia-console__link ${consoleStyles.link}`}
                          href={driveFolderUrl(shown.folderId)}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          {shown.folderName} を開く
                        </a>,
                      ],
                    ] as const)
                  : []),
                ['資格情報', shown ? (shown.credentialConfigured ? '設定済み' : '未確認') : '未設定'],
                ['遠隔保全の方針', shown ? (shown.offVmPolicy === 'required' ? '必須' : '補助') : '未設定'],
                ['ステージング', '未観測'],
              ]}
            />
            {(active != null || data.disable) && (
              <section className={styles.section}>
                <h3>保存先の無効化</h3>
                {operation != null && (
                  <BackupDetails
                    items={[
                      ['操作 ID', backupValue(operation.operationId)],
                      [
                        '反映状態',
                        operation.status === 'APPLIED' && active ? '現在の設定を確認してください' : backupStateLabel(operation.status),
                      ],
                      ...(operation.reasonCode ? ([['理由コード', backupValue(operation.reasonCode)]] as const) : []),
                    ]}
                  />
                )}
                {active && !retryDisable && !disableUnavailable && (
                  <CommandButton
                    command="CON-30.C"
                    action="open-disable"
                    tone="quiet"
                    disabled={!mutation.canStart('disable', data.disable)}
                    onRequest={() => setActionDialog('disable')}
                  >
                    保存先を無効化
                  </CommandButton>
                )}
              </section>
            )}
          </details>
          {actionDialog === 'manual' && (active || unresolvedRun) && !runInProgress && (
            <BackupActionDialog
              title="手動バックアップ"
              command="CON-30.B"
              action="/api/console/backups/runs"
              formId={`${uniqueElementId}-backup-action`}
              onClose={() => setActionDialog(null)}
              submitLabel={unresolvedRun ? '再認証して同じ要求を照合' : '再認証してバックアップを要求'}
              onSubmit={requestRun}
              disabled={!mutation.canStart('manual', manual)}
            >
              <label className={styles.field}>
                承認済みの保守時間帯 ID（必須）
                <TextInput
                  name="window"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  maxLength={64}
                  pattern="[A-Za-z0-9_\-]{1,64}"
                  readOnly={Boolean(unresolvedRun || active?.maintenanceWindow)}
                  defaultValue={unresolvedRun ? manual.maintenanceWindowId : (active?.maintenanceWindow?.id ?? '')}
                />
              </label>
              <p className={styles.hint}>
                {active?.maintenanceWindow
                  ? `承認済み: ${active.maintenanceWindow.timeZone} ${active.maintenanceWindow.start} から ${active.maintenanceWindow.durationMinutes} 分。`
                  : '運用担当者が指定した ID を使用します。'}{' '}
                バックアップ中は執筆・閲覧 API と接続経路が一時停止します。
              </p>
              <label className={styles.check}>
                <CheckInput name="confirmed" type="checkbox" required /> 一時停止の影響を確認した
              </label>
            </BackupActionDialog>
          )}
          {actionDialog === 'disable' && (active || retryDisable) && !disableUnavailable && (
            <BackupActionDialog
              title="保存先を無効化"
              command="CON-30.C"
              action="/api/console/backups/config/disable"
              formId={`${uniqueElementId}-backup-action`}
              onClose={() => setActionDialog(null)}
              submitLabel={retryDisable ? '再認証して同じ無効化要求を再送' : '再認証して無効化を要求'}
              onSubmit={requestDisable}
              disabled={!mutation.canStart('disable', data.disable)}
            >
              <p>
                対象:{' '}
                {retryDisable
                  ? `リビジョン ${data.disable?.kind === 'disable' ? data.disable.revision : '未確認'}`
                  : active
                    ? `${providerLabels[active.provider]} · ${repositoryPath(active.provider, active)}`
                    : '未確認'}
              </p>
              <p className={styles.hint}>
                この保存先への遠隔保全が止まります。既存の遠隔バックアップは保持されます。
                必須の保全に独立した代替がなければ、操作は拒否されます。
              </p>
              <label className={styles.check}>
                <CheckInput name="confirmed" type="checkbox" required /> 遠隔保全への影響を確認した
              </label>
            </BackupActionDialog>
          )}
        </>
      )}
    </>
  );
}

function BackupActionDialog({
  title,
  action,
  command,
  formId,
  onClose,
  submitLabel,
  onSubmit,
  disabled,
  children,
}: {
  title: string;
  action: string;
  command: string;
  formId: string;
  onClose: () => void;
  submitLabel: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => boolean;
  disabled: boolean;
  children: ReactNode;
}) {
  const dialog = useShownModal();
  return (
    <Modal
      ref={dialog}
      title={title}
      size="confirm"
      onClose={onClose}
      footer={
        <>
          <CommandButton command={command} action="cancel" tone="quiet" onRequest={() => dialog.current?.close()}>
            キャンセル
          </CommandButton>
          <Button type="submit" form={formId} disabled={disabled}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <form
        className={styles.form}
        id={formId}
        action={action}
        method="post"
        onSubmit={event => {
          if (onSubmit(event)) {
            dialog.current?.close();
            onClose();
          }
        }}
      >
        {children}
      </form>
    </Modal>
  );
}
