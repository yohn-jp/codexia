import { type FormEvent, useCallback, useState } from 'react';
import { Button } from '../ui/Button';
import { CheckInput, Select, TextArea, TextInput } from '../ui/Field';
import {
  backupObservation,
  beginBackupAction,
  readBackupAction,
  readConfigOperation,
  requireFreshBackupOwner,
  submitBackupAction,
  useBackupRead,
  useBackupWorkflow,
} from './backup-actions';
import { type BackupConfiguration, type BackupDraftInput, backupConsoleClient } from './backup-client';
import * as styles from './backup-console.css';
import { BackupDetails, BackupFeedback, type BackupHref, BackupRefresh, backupStateLabel, backupTime, backupValue } from './backup-view';
import * as consoleStyles from './console.css';

interface Props {
  href: BackupHref;
  onReauthenticate: () => void;
}

export function BackupDestination(props: Props) {
  const { read, refresh } = useBackupRead(backupConsoleClient.config, false);
  return (
    <>
      <h2>保存先設定</h2>
      {read.state === 'ready' ? (
        <DestinationForm config={read.value} {...props} />
      ) : (
        <>
          <BackupRefresh refresh={refresh} disabled={read.state === 'loading'} />
          <BackupFeedback
            busy={read.state === 'loading'}
            error={read.state === 'error' ? read.error : null}
            onReauthenticate={props.onReauthenticate}
          />
        </>
      )}
    </>
  );
}

function readText(data: FormData, key: string) {
  const value = data.get(key);
  return typeof value === 'string' ? value : '';
}

function readDraft(form: HTMLFormElement, googleFlowId?: string): BackupDraftInput | null {
  const data = new FormData(form);
  const days = readText(data, 'days');
  const generations = readText(data, 'generations');
  const provider = readText(data, 'provider');
  const credentialMode = readText(data, 'credentialMode');
  const offVmPolicy = readText(data, 'offVmPolicy');
  const schedule = readText(data, 'schedule');
  if ((offVmPolicy !== 'required' && offVmPolicy !== 'secondary') || (schedule !== 'disabled' && schedule !== 'maintenance-window')) {
    return null;
  }
  const resticPassword = readText(data, 'resticPassword');
  const prefix = readText(data, 'prefix').trim();
  const common = {
    prefix,
    offVmPolicy,
    schedule,
    resticPassword,
    ...(days || generations
      ? { retentionRequest: { ...(days ? { days: Number(days) } : {}), ...(generations ? { generations: Number(generations) } : {}) } }
      : {}),
  } as const;
  if (provider === 'google-drive') {
    if (!googleFlowId) return null;
    return { ...common, provider, credentialMode: 'google-device', googleFlowId };
  }
  if (provider === 'sftp') {
    const port = Number(readText(data, 'port'));
    const sftpKeyPassphrase = readText(data, 'sftpKeyPassphrase');
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      ...common,
      provider,
      host: readText(data, 'host').trim().toLowerCase(),
      port,
      username: readText(data, 'username').trim(),
      credentialMode: 'sealed-sftp-key',
      sftpPrivateKey: readText(data, 'sftpPrivateKey'),
      ...(sftpKeyPassphrase ? { sftpKeyPassphrase } : {}),
    };
  }
  if ((provider !== 'aws-s3' && provider !== 's3-compatible') || (credentialMode !== 'operator-role' && credentialMode !== 'sealed-access-key')) {
    return null;
  }
  const accessKeyId = readText(data, 'accessKeyId');
  const secretAccessKey = readText(data, 'secretAccessKey');
  const sessionToken = readText(data, 'sessionToken');
  const fields = {
    region: readText(data, 'region').trim(),
    bucket: readText(data, 'bucket').trim(),
    ...common,
    credentialMode,
    ...(credentialMode === 'sealed-access-key' && (accessKeyId || secretAccessKey || sessionToken)
      ? { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }
      : {}),
  } as const;
  return provider === 'aws-s3'
    ? { ...fields, provider, addressing: 'virtual-hosted-style' }
    : { ...fields, provider, endpoint: readText(data, 'endpoint').trim(), addressing: 'path-style' };
}

function clearCredentialInputs(form: HTMLFormElement) {
  for (const name of ['accessKeyId', 'secretAccessKey', 'sessionToken', 'sftpPrivateKey', 'sftpKeyPassphrase', 'googleFlowId', 'resticPassword']) {
    const input = form.elements.namedItem(name);
    if (input instanceof HTMLInputElement) input.value = '';
    if (input instanceof HTMLTextAreaElement) input.value = '';
  }
}

function DestinationForm({ config, href, onReauthenticate }: Props & { config: BackupConfiguration }) {
  const current = config.draft ?? config.active;
  const [provider, setProvider] = useState<'aws-s3' | 's3-compatible' | 'sftp' | 'google-drive'>(
    current?.provider === 'sftp' || current?.provider === 'google-drive'
      ? current.provider
      : current?.provider === 's3-compatible'
        ? 's3-compatible'
        : 'aws-s3',
  );
  const [credentialMode, setCredentialMode] = useState<'operator-role' | 'sealed-access-key'>(
    current?.credentialMode === 'sealed-access-key' ? 'sealed-access-key' : 'operator-role',
  );
  const [latest, setLatest] = useState<BackupConfiguration | null>(null);
  const [revision, setRevision] = useState(config.revision);
  const mutation = useBackupWorkflow();
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<unknown>(null);
  const [googleFlow, setGoogleFlow] = useState<Awaited<ReturnType<typeof backupConsoleClient.startGoogleDevice>> | null>(null);
  const [googleState, setGoogleState] = useState<'idle' | 'pending' | 'authorized' | 'denied' | 'failed' | 'expired'>('idle');
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleError, setGoogleError] = useState(false);
  const reviewRequired = ['conflict', 'unknown', 'disconnected'].includes(mutation.state);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!mutation.canStart('draft') || reviewRequired) return;
    const form = event.currentTarget;
    const body = readDraft(form, googleState === 'authorized' ? googleFlow?.flowId : undefined);
    clearCredentialInputs(form);
    if (!body) return;
    setLatest(null);
    setReviewError(null);
    void mutation.submit({ kind: 'draft' }, async () => {
      await requireFreshBackupOwner();
      await backupConsoleClient.saveDraft(body, revision);
      window.location.assign(href('/console/backups/verification'));
    });
  }

  async function startGoogleAuthorization() {
    if (!config.googleDriveAvailable || googleBusy) return;
    setGoogleBusy(true);
    setGoogleError(false);
    try {
      await requireFreshBackupOwner();
      setGoogleFlow(await backupConsoleClient.startGoogleDevice(revision));
      setGoogleState('pending');
    } catch {
      setGoogleError(true);
    } finally {
      setGoogleBusy(false);
    }
  }

  async function pollGoogleAuthorization() {
    if (!googleFlow || googleBusy || googleState !== 'pending') return;
    setGoogleBusy(true);
    setGoogleError(false);
    try {
      const result = await backupConsoleClient.pollGoogleDevice(googleFlow.flowId, revision);
      setGoogleState(result.state);
    } catch {
      setGoogleError(true);
    } finally {
      setGoogleBusy(false);
    }
  }

  async function cancelGoogleAuthorization() {
    if (!googleFlow || googleBusy) return;
    setGoogleBusy(true);
    try {
      await backupConsoleClient.cancelGoogleDevice(googleFlow.flowId, revision);
    } catch {
      setGoogleError(true);
    } finally {
      setGoogleFlow(null);
      setGoogleState('idle');
      setGoogleBusy(false);
    }
  }

  async function reviewLatest() {
    setReviewLoading(true);
    setReviewError(null);
    try {
      setLatest(await backupConsoleClient.config());
    } catch (error) {
      setReviewError(error);
    } finally {
      setReviewLoading(false);
    }
  }

  const retention = current?.retentionRequest;
  return (
    <>
      <p className={styles.hint}>
        運用担当者が許可した保存先を指定します。接続先の秘密は現在の設定を表示するときに伏せられます。
      </p>
      {reviewRequired && latest != null && (
        <div className={styles.section}>
          <p role="status">最新の設定案はリビジョン {latest.revision} です。入力内容を保持しています。</p>
          <BackupDetails
            items={[
              ['保存先', latest.draft?.bucket ?? latest.draft?.host ?? '未設定'],
              ['プレフィックス', latest.draft?.prefix ?? '未設定'],
              ['リージョン', latest.draft?.region ?? '未設定'],
            ]}
          />
          <Button
            tone="quiet"
            type="button"
            onClick={() => {
              setRevision(latest.revision);
              setGoogleFlow(null);
              setGoogleState('idle');
              mutation.reviewCurrent();
              setReviewError(null);
            }}
          >
            このリビジョンに対して入力を使う
          </Button>
        </div>
      )}
      <form
        className={styles.form}
        aria-label="バックアップ保存先設定案"
        method="post"
        action="/api/console/backups/config/draft"
        autoComplete="off"
        onSubmit={submit}
      >
        <fieldset className={styles.fieldGroup} disabled={mutation.busy}>
          <legend>接続先</legend>
          <label className={styles.field}>
            保存先の種類
            <Select
              name="provider"
              value={provider}
              onChange={event => {
                const value = event.currentTarget.value;
                  setProvider(value === 's3-compatible' || value === 'sftp' || value === 'google-drive' ? value : 'aws-s3');
              }}
            >
              <option value="aws-s3">Amazon S3</option>
              <option value="s3-compatible">S3 互換サービス</option>
              <option value="sftp">SFTP</option>
              <option value="google-drive">Google Drive</option>
            </Select>
          </label>
          {provider === 'google-drive' ? (
            <div className={styles.section}>
              <p className={styles.hint}>Google の公式デバイス認可画面で接続します。OAuth クライアントが運用設定されている場合に利用できます。</p>
              {current?.provider === 'google-drive' && (
                <BackupDetails
                  items={[
                    ['専用フォルダー', current.folderName],
                    ['フォルダー ID', current.folderId ?? '未設定'],
                  ]}
                />
              )}
              {!config.googleDriveAvailable && <p role="status">Google OAuth クライアントが未設定のため接続できません。</p>}
              {googleFlow ? (
                <>
                  <p>Google の画面で次のコードを入力してください。</p>
                  <p className={styles.hint} aria-label="Google 認証コード">{googleFlow.userCode}</p>
                  <p>
                    <a href={googleFlow.verificationUrl} target="_blank" rel="noreferrer noopener">
                      Google の認証画面を開く
                    </a>
                  </p>
                  <p>有効期限: {new Date(googleFlow.expiresAt).toLocaleString('ja-JP')}</p>
                  <p role="status">
                    {googleState === 'pending' && 'Google 認証を待っています。認可後に状態を確認してください。'}
                    {googleState === 'authorized' && 'Google Drive に接続しました。設定案を保存できます。'}
                    {googleState === 'denied' && 'Google の認可が拒否されました。もう一度接続してください。'}
                    {googleState === 'failed' && 'Google Drive のフォルダーを確認できませんでした。接続状態を確認して再試行してください。'}
                    {googleState === 'expired' && '認証コードの有効期限が切れました。もう一度接続してください。'}
                  </p>
                  {googleState === 'pending' && (
                    <Button tone="quiet" type="button" disabled={googleBusy} onClick={() => void pollGoogleAuthorization()}>
                      認証状態を確認
                    </Button>
                  )}
                  <Button tone="quiet" type="button" disabled={googleBusy} onClick={() => void cancelGoogleAuthorization()}>
                    認証を取り消す
                  </Button>
                </>
              ) : (
                <Button tone="quiet" type="button" disabled={!config.googleDriveAvailable || googleBusy} onClick={() => void startGoogleAuthorization()}>
                  パスキーで再認証して Google Drive に接続
                </Button>
              )}
              {googleError && <p role="alert">Google Drive の認証を完了できませんでした。接続状態を確認して再試行してください。</p>}
            </div>
          ) : provider === 'sftp' ? (
            <>
              <label className={styles.field}>
                許可されたホスト名
                <TextInput
                  type="text"
                  name="host"
                  required
                  maxLength={253}
                  spellCheck={false}
                  autoCapitalize="none"
                  defaultValue={current?.provider === 'sftp' ? current.host : ''}
                />
              </label>
              <label className={styles.field}>
                ポート
                <TextInput
                  type="number"
                  name="port"
                  min={1}
                  max={65535}
                  required
                  defaultValue={current?.provider === 'sftp' ? current.port : 22}
                />
              </label>
              <label className={styles.field}>
                ユーザー名
                <TextInput
                  name="username"
                  required
                  maxLength={64}
                  spellCheck={false}
                  autoCapitalize="none"
                  defaultValue={current?.provider === 'sftp' ? current.username : ''}
                />
              </label>
            </>
          ) : (
            <>
              {provider === 's3-compatible' && (
                <label className={styles.field}>
                  許可された HTTPS オリジン（必須）
                  <TextInput type="url" name="endpoint" required maxLength={300} spellCheck={false} autoCapitalize="none" />
                </label>
              )}
              <p className={styles.hint}>接続方式は {provider === 'aws-s3' ? 'virtual-hosted-style' : 'path-style'} です。</p>
              <label className={styles.field}>
                リージョン（必須）
                <TextInput name="region" required spellCheck={false} autoCapitalize="none" defaultValue={current?.region ?? ''} maxLength={64} />
              </label>
              <label className={styles.field}>
                バケット（必須）
                <TextInput name="bucket" required spellCheck={false} autoCapitalize="none" maxLength={63} />
              </label>
            </>
          )}
          <label className={styles.field}>
            プレフィックス（必須）
            <TextInput name="prefix" required spellCheck={false} autoCapitalize="none" defaultValue={current?.prefix} maxLength={900} />
          </label>
        </fieldset>
        <fieldset className={styles.fieldGroup} disabled={mutation.busy}>
          <legend>資格情報と保護方針</legend>
          {provider !== 'sftp' && provider !== 'google-drive' && (
            <label className={styles.field}>
              認証方法
              <Select
                name="credentialMode"
                value={credentialMode}
                onChange={event =>
                  setCredentialMode(event.currentTarget.value === 'sealed-access-key' ? 'sealed-access-key' : 'operator-role')
                }
              >
                <option value="operator-role">運用担当者が設定したロール</option>
                <option value="sealed-access-key">アクセスキー</option>
              </Select>
            </label>
          )}
          {provider === 'sftp' ? (
            <>
              <p className={styles.hint}>
                SSH サーバーのホスト鍵は運用ポリシーで固定します。秘密鍵は送信時に消去し、保存後は読み戻せません。VM 全損からの独立復元にはこの鍵も必要なため、VM 外へ保管してください。
              </p>
              <label className={styles.field}>
                SSH 秘密鍵
                <TextArea
                  name="sftpPrivateKey"
                  required
                  maxLength={16_384}
                  rows={8}
                  autoComplete="new-password"
                  spellCheck={false}
                  autoCapitalize="none"
                />
              </label>
              <label className={styles.field}>
                SSH 秘密鍵のパスフレーズ（任意）
                <TextInput name="sftpKeyPassphrase" type="password" autoComplete="new-password" maxLength={1024} />
              </label>
            </>
          ) : credentialMode === 'sealed-access-key' ? (
            <>
              <p className={styles.hint}>
                {current?.credentialConfigured
                  ? '保存済みのキーは読み戻せません。新しい設定案へ移すキーを再入力してください。'
                  : 'アクセスキー ID とシークレットアクセスキーを入力してください。'}
                キーの入力欄は送信時に消去します。
              </p>
              <label className={styles.field}>
                アクセスキー ID
                <TextInput
                  name="accessKeyId"
                  type="password"
                  autoComplete="new-password"
                  maxLength={128}
                  required
                />
              </label>
              <label className={styles.field}>
                シークレットアクセスキー
                <TextInput
                  name="secretAccessKey"
                  type="password"
                  autoComplete="new-password"
                  maxLength={256}
                  required
                />
              </label>
              <label className={styles.field}>
                セッショントークン（任意）
                <TextInput name="sessionToken" type="password" autoComplete="new-password" maxLength={4096} />
              </label>
            </>
          ) : null}
          <label className={styles.field}>
            遠隔保全の方針（必須）
            <Select name="offVmPolicy" defaultValue={current?.offVmPolicy ?? ''} required>
              <option value="" disabled>
                選択してください
              </option>
              <option value="required">必須</option>
              <option value="secondary">補助</option>
            </Select>
          </label>
          <label className={styles.field}>
            Restic 復旧パスワード（必須）
            <TextInput
              name="resticPassword"
              type="password"
              autoComplete="new-password"
              minLength={32}
              maxLength={512}
              required
              spellCheck={false}
              autoCapitalize="none"
            />
          </label>
          <p className={styles.hint}>
            独立復元に必要です。32 文字以上の値を使い、VM 外のパスワード管理先へ保存してください。保存後は Console から読み戻せません。
          </p>
          <Button
            tone="quiet"
            type="button"
            onClick={event => {
              const form = event.currentTarget.closest('form');
              const input = form?.elements.namedItem('resticPassword');
              if (!(input instanceof HTMLInputElement)) return;
              const random = new Uint8Array(32);
              window.crypto.getRandomValues(random);
              input.value = btoa(String.fromCharCode(...random)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
            }}
          >
            復旧パスワードを生成
          </Button>
          <label className={styles.field}>
            保持を要求する日数（任意）
            <TextInput
              name="days"
              type="number"
              min={1}
              max={3650}
              defaultValue={typeof retention?.days === 'number' ? retention.days : undefined}
            />
          </label>
          <label className={styles.field}>
            保持を要求する世代数（任意）
            <TextInput
              name="generations"
              type="number"
              min={1}
              max={10000}
              defaultValue={typeof retention?.generations === 'number' ? retention.generations : undefined}
            />
          </label>
          <label className={styles.field}>
            定期バックアップ
            <Select name="schedule" defaultValue={config.scheduleWindowAvailable ? (current?.schedule ?? 'disabled') : 'disabled'}>
              <option value="disabled">無効</option>
              <option value="maintenance-window" disabled={!config.scheduleWindowAvailable}>
                運用者が許可した保守時間帯
              </option>
            </Select>
          </label>
          {!config.scheduleWindowAvailable && <p className={styles.hint}>定期実行は運用者が保守時間帯を設定した後に選択できます。</p>}
        </fieldset>
        <div className={consoleStyles.actions}>
          <Button
            type="submit"
            disabled={!mutation.canStart('draft') || reviewRequired || reviewLoading || googleBusy || (provider === 'google-drive' && googleState !== 'authorized')}
          >
            パスキーで再認証して設定案を保存
          </Button>
          {reviewRequired && (
            <Button tone="quiet" type="button" onClick={() => void reviewLatest()} disabled={reviewLoading}>
              最新のリビジョンを確認
            </Button>
          )}
        </div>
      </form>
      <BackupFeedback error={reviewError ?? mutation.error} busy={mutation.busy || reviewLoading} onReauthenticate={onReauthenticate} />
    </>
  );
}

const protectionLabel = (value: string | undefined) =>
  value === 'enabled' ? '有効' : value === 'disabled' ? '無効' : value === 'suspended' ? '一時停止' : '未観測';
const retentionLabel = (value: unknown, unit: string, absent: string) => (typeof value === 'number' ? value + unit : absent);

const pending = (status: string) => status === 'QUEUED' || status === 'RUNNING';

export function BackupVerification({ href, onReauthenticate }: Props) {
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
      <h2>接続検証</h2>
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
                ['保存先', [draft.bucket ?? draft.host ?? '', draft.prefix].filter(Boolean).join(' / ')],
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
            <p className={styles.hint}>この画面で確認するのは接続と設定の適用です。遠隔保全の照合結果は保全履歴で確認できます。</p>
            <div className={consoleStyles.actions}>
              <Button
                type="button"
                onClick={() => request('probe')}
                disabled={!mutation.canStart('probe', data?.probe.action) || Boolean(probe && pending(probe.status)) || Boolean(applying)}
              >
                {verifying && !probe ? '同じ接続検証要求を再送' : '接続検証を要求'}
              </Button>
              {!current && (probe?.status === 'PASSED' || (applying && !operation)) && (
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
              <a className={`codexia-console__link ${consoleStyles.link}`} href={href('/console/backups')}>
                保全状況へ戻る
              </a>
            )}
          </>
        ) : (
          <p>保存済みの設定案がありません。</p>
        ))}
      <p>
        <a className={`codexia-console__link ${consoleStyles.link}`} href={href('/console/backups/destination')}>
          保存先設定を開く
        </a>
      </p>
    </>
  );
}
