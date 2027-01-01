import { useCallback } from 'react';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { CheckInput } from '../ui/Field';
import { PublicKeyLine } from './BackupSftpFields';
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
import { providerLabels, repositoryPath } from './backup-destination';
import { BackupDetails, BackupFeedback, BackupRefresh, backupStateLabel, backupTime, backupValue } from './backup-view';
import * as consoleStyles from './console.css';

const protectionLabel = (value: string | undefined) =>
  value === 'enabled' ? '有効' : value === 'disabled' ? '無効' : value === 'suspended' ? '一時停止' : '未観測';
const retentionLabel = (value: unknown, unit: string, absent: string) => (typeof value === 'number' ? value + unit : absent);

const pending = (status: string) => status === 'QUEUED' || status === 'RUNNING';

interface Props {
  onReauthenticate: () => void;
  /** Returns to the destination step to change the draft. */
  onEdit: () => void;
  /** Leaves the dialog for the overview, where the first backup and its evidence are. */
  onDone: () => void;
}

export function BackupVerification({ onReauthenticate, onEdit, onDone }: Props) {
  const load = useCallback(async (signal: AbortSignal) => {
    const config = await backupConsoleClient.config(signal);
    const check = async (kind: 'probe' | 'activate') => {
      const action = readBackupAction(kind);
      if (!action || !('revision' in action) || action.revision !== config.draft?.revision)
        return { action: null, value: null, error: null };
      try {
        return { action, value: await readConfigOperation(action, signal), error: null };
      } catch (error) {
        return { action, value: null, error };
      }
    };
    const [probe, activate] = await Promise.all([check('probe'), check('activate')]);
    return { config, probe, activate };
  }, []);
  const { read, refresh } = useBackupRead(load);
  const data = read.state === 'ready' ? read.value : null;
  const draft = data?.config.draft;
  const probe = data?.probe.value;
  const operation = data?.activate.value;
  const mutation = useBackupWorkflow(read, [
    backupObservation(data?.activate.action, operation, data?.activate.error),
    backupObservation(data?.probe.action, probe, data?.probe.error),
  ]);
  const current = draft && data?.config.active?.revision === draft.revision;
  // A new or changed Drive draft cannot be activated (#2508).
  const driveStopped = draft?.provider === 'google-drive' && !current;
  const verifying = data?.probe.action && (!probe || pending(probe.status));
  const applying = data?.activate.action && (!operation || pending(operation.status));

  function request(kind: 'probe' | 'activate') {
    if (!draft) return;
    const prior = kind === 'probe' ? data?.probe : data?.activate;
    if (!mutation.canStart(kind, prior?.action)) return;
    const action =
      prior?.action && !prior.value
        ? prior.action
        : kind === 'probe'
          ? beginBackupAction({ kind, revision: draft.revision })
          : probe
            ? beginBackupAction({ kind, revision: draft.revision, probeId: probe.operationId })
            : null;
    if (!action) return;
    void mutation.submit(action, async () => {
      try {
        await submitBackupAction(action);
      } finally {
        refresh();
      }
    });
  }

  return (
    <>
      <BackupRefresh refresh={refresh} disabled={read.state === 'loading' || mutation.busy} />
      <BackupFeedback
        error={read.state === 'error' ? read.error : (mutation.error ?? data?.probe.error ?? data?.activate.error)}
        busy={read.state === 'loading' || mutation.busy}
        onReauthenticate={onReauthenticate}
      />
      {data != null &&
        (draft ? (
          <>
            <BackupDetails
              items={[
                ['設定案リビジョン', draft.revision],
                ['保存先の種類', providerLabels[draft.provider]],
                ['保存先', repositoryPath(draft.provider, draft)],
                ['資格情報', draft.credentialConfigured ? '設定済み' : '未設定'],
                [
                  '接続検証',
                  probe
                    ? backupStateLabel(probe.status)
                    : data.probe.action?.resultId
                      ? '受付済み・結果未確認'
                      : verifying
                        ? '受付結果未確認'
                        : '未実施',
                ],
                ...(probe
                  ? ([
                      ['検証 ID', backupValue(probe.operationId)],
                      ['検証の観測日時', backupTime(probe.observedAt)],
                    ] as const)
                  : []),
                ...(probe?.reasonCode ? ([['検証の理由コード', backupValue(probe.reasonCode)]] as const) : []),
                [
                  '保持の要求値',
                  retentionLabel(draft.retentionRequest?.days, ' 日', '日数の指定なし') +
                    ' / ' +
                    retentionLabel(draft.retentionRequest?.generations, ' 世代', '世代数の指定なし'),
                ],
                ['Restic保持ポリシーのdry-run', probe?.evidence?.retentionPolicyDryRun ? '成功' : '未確認'],
                ...(draft.provider === 'sftp'
                  ? []
                  : ([
                      ['バケットのバージョン管理（検証時）', protectionLabel(probe?.evidence?.bucketVersioning)],
                      ['Object Lock（検証時）', protectionLabel(probe?.evidence?.objectLock)],
                      ['既定の保持日数（検証時）', retentionLabel(probe?.evidence?.defaultRetentionDays, ' 日', '未観測')],
                    ] as const)),
                ['現在の適用状態', current ? 'この設定を適用済み' : '現在は未適用'],
                ...(data.activate.action
                  ? ([
                      [
                        '前回の有効化要求',
                        operation
                          ? backupStateLabel(operation.status)
                          : data.activate.action.resultId
                            ? '受付済み・結果未確認'
                            : '受付結果未確認',
                      ],
                    ] as const)
                  : []),
                ...(operation ? ([['有効化の操作 ID', backupValue(operation.operationId)]] as const) : []),
                ...(operation?.reasonCode ? ([['有効化の理由コード', backupValue(operation.reasonCode)]] as const) : []),
              ]}
            />
            {draft.provider === 'sftp' && draft.publicKey ? (
              <>
                <p className={styles.hint}>
                  専用の公開鍵です。自分で登録する場合は、サーバーのそのユーザーに次の 1 行を追加してから接続検証を要求してください。
                </p>
                <PublicKeyLine publicKey={draft.publicKey} fingerprint={draft.publicKeyFingerprint} />
                {data.config.active?.publicKey && data.config.active.publicKey !== draft.publicKey ? (
                  <>
                    <p className={styles.hint}>
                      有効化が完了してから、次の旧い公開鍵をサーバーの <code>authorized_keys</code> から削除してください。
                    </p>
                    <code className={styles.copyValue}>{data.config.active.publicKey}</code>
                  </>
                ) : null}
              </>
            ) : null}
            {Boolean(driveStopped) && (
              <p role="status">Google Drive を保存先にする新規の有効化は停止しています。別の保存先を設定してください。</p>
            )}
            <p className={styles.hint}>この画面で確認するのは接続と設定の適用です。遠隔保全の照合結果は保全履歴で確認できます。</p>
            <div className={consoleStyles.actions}>
              <Button
                type="button"
                onClick={() => request('probe')}
                disabled={!mutation.canStart('probe', data?.probe.action) || Boolean(probe && pending(probe.status)) || Boolean(applying)}
              >
                {verifying && !probe ? '同じ接続検証要求を再送' : '接続検証を要求'}
              </Button>
              {!(current || driveStopped) && (probe?.status === 'PASSED' || (applying && !operation)) && (
                <form
                  aria-label="検証済み設定の有効化"
                  method="post"
                  action="/api/console/backups/config/activate"
                  onSubmit={event => {
                    event.preventDefault();
                    request('activate');
                  }}
                >
                  <label className={styles.check}>
                    <CheckInput type="checkbox" required /> この設定案を有効化する
                  </label>
                  <Button
                    type="submit"
                    disabled={!mutation.canStart('activate', data?.activate.action) || Boolean(operation && pending(operation.status))}
                  >
                    {applying && !operation ? '再認証して同じ有効化要求を再送' : 'パスキーで再認証して有効化を要求'}
                  </Button>
                </form>
              )}
            </div>
            {current != null && (
              <>
                <p role="status">設定は有効です。バックアップはまだ実行・確認されていない場合があります。</p>
                <CommandButton command="CON-32.B" action="open-overview" tone="quiet" onRequest={onDone}>
                  保全状況で最初のバックアップを実行する
                </CommandButton>
              </>
            )}
          </>
        ) : (
          <>
            <p>保存済みの設定案がありません。</p>
            <CommandButton command="CON-31.A" action="open-destination" tone="quiet" onRequest={onEdit}>
              保存先の設定を始める
            </CommandButton>
          </>
        ))}
    </>
  );
}
