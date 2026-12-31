import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { CheckInput, Select, TextArea, TextInput } from '../ui/Field';
import { Modal, useShownModal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as stepStyles from '../ui/steps.css';
import { BackupGuide } from './BackupGuide';
import { BackupVerification } from './BackupVerification';
import { requireFreshBackupOwner, useBackupRead, useBackupWorkflow } from './backup-actions';
import { type BackupConfiguration, backupConsoleClient } from './backup-client';
import * as styles from './backup-console.css';
import {
  type BackupProvider,
  clearSecretInputs,
  driveFolderUrl,
  providerLabels,
  readDraft,
  readText,
  repositoryPath,
  scheduleLabel,
  weekdays,
} from './backup-destination';
import type { useGoogleAuthorization } from './backup-google';
import { BackupDetails, BackupFeedback, BackupRefresh, backupTime, backupValue } from './backup-view';
import * as consoleStyles from './console.css';

export type BackupSetupStart = 'destination' | 'verification';

interface Props {
  start: BackupSetupStart;
  google: ReturnType<typeof useGoogleAuthorization>;
  onReauthenticate: () => void;
  onClose: () => void;
}

/** The guided setup from choosing a destination to the activated configuration. */
export function BackupSetupDialog(props: Props) {
  const { read, refresh } = useBackupRead(backupConsoleClient.config, false);
  if (read.state === 'ready') return <SetupSteps config={read.value} {...props} />;
  return (
    <>
      <BackupFeedback
        busy={read.state === 'loading'}
        error={read.state === 'error' ? read.error : null}
        onReauthenticate={props.onReauthenticate}
      />
      {read.state === 'error' && <BackupRefresh refresh={refresh} />}
    </>
  );
}

const steps = ['保存先', '接続', '運用設定', '確認と有効化'] as const;
const headings = ['保存先を選んでください', '保存先に接続します', '実行と保全の方法を決めます', '内容を確認して有効化します'] as const;

const summaries: Readonly<Record<BackupProvider, readonly [string, string]>> = {
  'google-drive': [
    'Google アカウントと、必要に応じて OAuth クライアントを用意します。',
    '専用フォルダーだけを使います。Drive の空き容量を消費します。',
  ],
  's3-compatible': ['専用バケット、エンドポイント、アクセスキーを用意します。', '削除への耐性はバケット側の設定に依存します。'],
  sftp: ['自分で管理する SSH サーバー、ホスト公開鍵、専用の秘密鍵を用意します。', 'サーバーの保守と容量は自分で管理します。'],
};

type Section = HTMLDivElement | null;

function invalidField(section: Section) {
  return [...(section?.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea') ?? [])].find(
    field => !field.checkValidity(),
  );
}

function SetupSteps({ config, start, google, onReauthenticate, onClose }: Props & { config: BackupConfiguration }) {
  const id = useId();
  const formId = `${id}-form`;
  const dialog = useShownModal();
  const form = useRef<HTMLFormElement>(null);
  const sections = useRef<Section[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const reportAt = useRef<number | null>(null);
  const current = config.draft ?? config.active;
  const [provider, setProvider] = useState<BackupProvider>(current?.provider ?? 's3-compatible');
  const [credentialMode, setCredentialMode] = useState<'operator-role' | 'sealed-access-key'>(
    config.ownerManagedDestinations || current?.credentialMode !== 'operator-role' ? 'sealed-access-key' : 'operator-role',
  );
  const [step, setStep] = useState(start === 'verification' ? 3 : 0);
  const [saved, setSaved] = useState(start === 'verification');
  const [review, setReview] = useState<ReadonlyArray<readonly [string, string]>>([]);
  const [revision, setRevision] = useState(config.revision);
  const [latest, setLatest] = useState<BackupConfiguration | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<unknown>(null);
  const [message, setMessage] = useState('');
  const mutation = useBackupWorkflow();
  const reviewRequired = ['conflict', 'unknown', 'disconnected'].includes(mutation.state);
  const flow = google.flow?.revision === revision ? google.flow : null;
  const googleReady = flow?.state === 'authorized';
  const storedDrive = current?.provider === 'google-drive' ? current : null;
  const folderName = flow?.folderName ?? storedDrive?.folderName;
  const folderId = flow?.folderId ?? storedDrive?.folderId;
  const [prefix, setPrefix] = useState(current?.prefix ?? 'codexia');
  const busy = mutation.busy || google.busy;
  const opened = useRef(step);

  // A step change moves the reader to the new step, or to the field that stopped a save.
  useEffect(() => {
    if (reportAt.current === step) {
      reportAt.current = null;
      invalidField(sections.current[step] ?? null)?.reportValidity();
    } else if (step !== opened.current) heading.current?.focus();
    opened.current = step;
  }, [step]);

  function chooseProvider(next: BackupProvider) {
    setProvider(next);
    setMessage('');
    if (next !== 'google-drive' && google.flow) void google.cancel();
  }

  function blocked(index: number) {
    if (invalidField(sections.current[index] ?? null)) return '入力していない必須項目か、形式の違う項目があります。';
    if (index === 1 && provider === 'google-drive' && !googleReady) return 'Google Drive への接続を完了してください。';
    if (index === 2 && config.ownerManagedDestinations && form.current && !new FormData(form.current).has('windowDay'))
      return '実行を許可する曜日を 1 つ以上選んでください。';
    return '';
  }

  function summarize(data: FormData) {
    const schedule = readText(data, 'schedule') === 'maintenance-window' ? 'maintenance-window' : 'disabled';
    const window = readText(data, 'maintenanceWindowId')
      ? {
          id: readText(data, 'maintenanceWindowId'),
          timeZone: readText(data, 'windowTimeZone'),
          start: readText(data, 'windowStart'),
          durationMinutes: Number(readText(data, 'windowDuration')),
          daysOfWeek: data.getAll('windowDay').map(Number),
        }
      : undefined;
    const path = repositoryPath(provider, {
      folderName,
      bucket: readText(data, 'bucket') || readText(data, 'host'),
      prefix: readText(data, 'prefix').trim(),
    });
    const days = readText(data, 'days');
    const generations = readText(data, 'generations');
    return [
      ['保存先の種類', providerLabels[provider]],
      ['保存先', path],
      ['認証', provider === 'google-drive' ? '認可済み・未保存' : '入力済み・未保存'],
      ['遠隔保全', readText(data, 'offVmPolicy') === 'required' ? '必須' : '補助'],
      ['定期実行', scheduleLabel({ schedule, maintenanceWindow: window })],
      [
        '保持の要求',
        [days && `${days} 日`, generations && `${generations} 世代`].filter(Boolean).join(' / ') || '指定なし（削除しません）',
      ],
    ] as const;
  }

  function next() {
    const reason = blocked(step);
    setMessage(reason);
    if (reason) {
      invalidField(sections.current[step] ?? null)?.reportValidity();
      return;
    }
    if (step === 2 && form.current) setReview(summarize(new FormData(form.current)));
    setStep(step + 1);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step < 3) return next();
    const target = event.currentTarget;
    if (saved || !mutation.canStart('draft') || reviewRequired) return;
    for (const index of [1, 2, 3]) {
      const reason = blocked(index);
      if (!reason) continue;
      setMessage(reason);
      reportAt.current = index;
      if (index === step) invalidField(sections.current[index] ?? null)?.reportValidity();
      else setStep(index);
      return;
    }
    setMessage('');
    setLatest(null);
    setReviewError(null);
    // Read now: the fields are disabled while the request is in flight, and disabled fields are not submitted.
    const data = new FormData(target);
    void mutation.submit({ kind: 'draft' }, async () => {
      // Nothing leaves the form before the Passkey succeeds, so a cancelled prompt keeps the input.
      await requireFreshBackupOwner();
      const body = readDraft(data, flow?.flowId);
      clearSecretInputs(target);
      if (!body) throw new TypeError('Backup draft is incomplete');
      try {
        const result = await backupConsoleClient.saveDraft(body, revision);
        setRevision(result.revision);
      } finally {
        // The server consumes an authorization when it accepts the request, whatever happens next.
        if (body.provider === 'google-drive') google.reset();
      }
      setSaved(true);
      window.history.replaceState(window.history.state, '', '/console/backups/verification');
    });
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

  function edit() {
    setSaved(false);
    setMessage('');
    mutation.reviewCurrent();
    setStep(0);
  }

  const section = (index: number) => ({
    ref: (node: HTMLDivElement | null) => {
      sections.current[index] = node;
    },
    hidden: step !== index,
  });
  const retention = current?.retentionRequest;
  const savedWindow = current?.maintenanceWindow;
  const finished = step === 3 && saved;

  return (
    <Modal
      ref={dialog}
      size="settings"
      title="バックアップの設定"
      dismiss={busy ? 'none' : 'request'}
      onClose={onClose}
      footer={
        <>
          <Button tone="quiet" type="button" disabled={busy} onClick={() => dialog.current?.close()}>
            {finished ? '閉じる' : 'キャンセル'}
          </Button>
          {step > 0 && !finished && (
            <Button
              tone="outline"
              type="button"
              disabled={busy}
              onClick={() => {
                setMessage('');
                setStep(step - 1);
              }}
            >
              戻る
            </Button>
          )}
          {step < 3 && (
            <Button key="next" type="submit" form={formId} disabled={busy}>
              次へ
            </Button>
          )}
          {step === 3 && !saved && (
            // Keyed so that the submit button of the previous step never turns into this one mid-click.
            <Button
              key="save"
              type="submit"
              form={formId}
              disabled={busy || !mutation.canStart('draft') || reviewRequired || reviewLoading}
            >
              パスキーで再認証して設定案を保存
            </Button>
          )}
        </>
      }
    >
      <ol className={stepStyles.steps} aria-label="設定の手順">
        {steps.map((label, index) => (
          <li
            key={label}
            className={index === step ? stepStyles.currentStep : undefined}
            aria-current={index === step ? 'step' : undefined}
          >
            {label}
          </li>
        ))}
      </ol>
      <h3 ref={heading} tabIndex={-1} className={stepStyles.stepHeading}>
        {headings[step]}
      </h3>
      {Boolean(message) && (
        <StatusMessage tone="error" role="alert">
          {message}
        </StatusMessage>
      )}
      {!saved && (
        <form
          ref={form}
          id={formId}
          className={styles.content}
          aria-label="バックアップ保存先設定案"
          method="post"
          action="/api/console/backups/config/draft"
          autoComplete="off"
          noValidate
          onSubmit={submit}
        >
          <div {...section(0)}>
            <fieldset className={stepStyles.tiles}>
              <legend className={styles.field}>保存先の種類</legend>
              {(Object.keys(providerLabels) as BackupProvider[]).map(value => (
                <label key={value} className={stepStyles.tile}>
                  <CheckInput
                    type="radio"
                    name="provider"
                    value={value}
                    aria-label={providerLabels[value]}
                    checked={provider === value}
                    onChange={() => chooseProvider(value)}
                  />
                  <strong>{providerLabels[value]}</strong>
                  <span className={`${styles.hint} ${stepStyles.tileText}`}>{summaries[value].join(' ')}</span>
                </label>
              ))}
            </fieldset>
          </div>

          <div {...section(1)}>
            {/* Keyed by provider: another destination's credentials never stay in the form. */}
            <fieldset key={provider} className={styles.fieldGroup} disabled={mutation.busy}>
              <BackupGuide provider={provider} />
              {provider === 'google-drive' ? (
                <GoogleConnection config={config} revision={revision} google={google} />
              ) : provider === 'sftp' ? (
                <>
                  <label className={styles.field}>
                    許可されたホスト名
                    <TextInput
                      name="host"
                      required
                      maxLength={253}
                      spellCheck={false}
                      autoCapitalize="none"
                      defaultValue={current?.provider === 'sftp' ? current.host : ''}
                    />
                  </label>
                  {config.ownerManagedDestinations === true && (
                    <label className={styles.field}>
                      SSH サーバーのホスト公開鍵
                      <TextArea name="hostKey" required maxLength={16384} rows={3} spellCheck={false} />
                    </label>
                  )}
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
                  <p className={styles.hint}>
                    秘密鍵は送信時に消去し、保存後は読み戻せません。VM 全損からの独立復元にも必要なため、VM 外へ保管してください。
                  </p>
                  <label className={styles.field}>
                    SSH 秘密鍵
                    <TextArea
                      name="sftpPrivateKey"
                      required
                      maxLength={16_384}
                      rows={6}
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
              ) : (
                <>
                  <label className={styles.field}>
                    許可された HTTPS オリジン（必須）
                    <TextInput type="url" name="endpoint" required maxLength={300} spellCheck={false} autoCapitalize="none" />
                  </label>
                  <label className={styles.field}>
                    リージョン（必須。R2 は auto）
                    <TextInput
                      name="region"
                      required
                      spellCheck={false}
                      autoCapitalize="none"
                      defaultValue={current?.region ?? ''}
                      maxLength={64}
                    />
                  </label>
                  <label className={styles.field}>
                    バケット（必須）
                    <TextInput name="bucket" required spellCheck={false} autoCapitalize="none" maxLength={63} />
                  </label>
                  <label className={styles.field}>
                    認証方法
                    <Select
                      name="credentialMode"
                      value={credentialMode}
                      onChange={event =>
                        setCredentialMode(event.currentTarget.value === 'operator-role' ? 'operator-role' : 'sealed-access-key')
                      }
                    >
                      <option value="operator-role" disabled={config.ownerManagedDestinations}>
                        運用担当者が設定したロール
                      </option>
                      <option value="sealed-access-key">アクセスキー</option>
                    </Select>
                  </label>
                  {credentialMode === 'sealed-access-key' && (
                    <>
                      <p className={styles.hint}>
                        {current?.credentialConfigured
                          ? '保存済みのキーは読み戻せません。新しい設定案へ移すキーを再入力してください。'
                          : 'キーは保存後に読み戻せません。'}
                        入力欄は送信時に消去します。
                      </p>
                      <label className={styles.field}>
                        アクセスキー ID
                        <TextInput name="accessKeyId" type="password" autoComplete="new-password" maxLength={128} required />
                      </label>
                      <label className={styles.field}>
                        シークレットアクセスキー
                        <TextInput name="secretAccessKey" type="password" autoComplete="new-password" maxLength={256} required />
                      </label>
                      <label className={styles.field}>
                        セッショントークン（任意）
                        <TextInput name="sessionToken" type="password" autoComplete="new-password" maxLength={4096} />
                      </label>
                    </>
                  )}
                </>
              )}
              <label className={styles.field}>
                プレフィックス（必須）
                <TextInput
                  name="prefix"
                  required
                  spellCheck={false}
                  autoCapitalize="none"
                  maxLength={900}
                  pattern="[A-Za-z0-9._\-]{1,128}(/[A-Za-z0-9._\-]{1,128})*"
                  value={prefix}
                  onChange={event => setPrefix(event.target.value)}
                />
              </label>
              <p className={styles.hint}>
                保存先の中でこのバックアップを置くディレクトリです。例: <code>codexia</code>、<code>codexia/production</code>。
                既存の設定があるときは、変えると別の新しいリポジトリになります。
              </p>
              {provider === 'google-drive' && Boolean(folderName) && (
                <BackupDetails
                  items={[
                    ['専用フォルダー', folderName],
                    ...(folderId
                      ? ([
                          [
                            'フォルダーを開く',
                            <a
                              key="folder"
                              className={`codexia-console__link ${consoleStyles.link}`}
                              href={driveFolderUrl(folderId)}
                              target="_blank"
                              rel="noreferrer noopener"
                            >
                              Google Drive で確認
                            </a>,
                          ],
                        ] as const)
                      : []),
                    ['最終的な保存先', backupValue(repositoryPath('google-drive', { folderName, prefix }))],
                  ]}
                />
              )}
            </fieldset>
          </div>

          <div {...section(2)}>
            <fieldset className={styles.fieldGroup} disabled={mutation.busy}>
              <label className={styles.field}>
                遠隔保全の方針（必須）
                <Select name="offVmPolicy" defaultValue={current?.offVmPolicy ?? 'required'} required>
                  <option value="required">必須（保存できないときは更新などの作業を止める）</option>
                  <option value="secondary">補助（ほかに独立した保全がある）</option>
                </Select>
              </label>
              <label className={styles.field}>
                定期バックアップ
                <Select name="schedule" defaultValue={config.scheduleWindowAvailable ? (current?.schedule ?? 'disabled') : 'disabled'}>
                  <option value="disabled">無効（手動で実行する）</option>
                  <option value="maintenance-window" disabled={!config.scheduleWindowAvailable}>
                    {config.ownerManagedDestinations ? '下の保守時間帯に実行する' : '運用者が許可した保守時間帯に実行する'}
                  </option>
                </Select>
              </label>
              {!config.scheduleWindowAvailable && <p className={styles.hint}>定期実行は運用者が保守時間帯を設定した後に選択できます。</p>}
              {config.ownerManagedDestinations === true && (
                <>
                  <p className={styles.hint}>
                    バックアップ中は執筆・閲覧 API が一時停止します。手動実行も含め、実行を許可する時間帯を指定してください。
                  </p>
                  <input type="hidden" name="maintenanceWindowId" value="owner-approved" />
                  <div className={styles.inline}>
                    {weekdays.map((day, index) => (
                      <label key={day} className={styles.check}>
                        <CheckInput
                          name="windowDay"
                          type="checkbox"
                          value={index}
                          defaultChecked={savedWindow?.daysOfWeek.includes(index) ?? true}
                        />
                        {day}
                      </label>
                    ))}
                  </div>
                  <label className={styles.field}>
                    開始時刻
                    <TextInput name="windowStart" type="time" required defaultValue={savedWindow?.start ?? '03:00'} />
                  </label>
                  <label className={styles.field}>
                    時間（分）
                    <TextInput
                      name="windowDuration"
                      type="number"
                      required
                      min={1}
                      max={360}
                      defaultValue={savedWindow?.durationMinutes ?? 60}
                    />
                  </label>
                  <label className={styles.field}>
                    タイムゾーン
                    <TextInput
                      name="windowTimeZone"
                      required
                      defaultValue={savedWindow?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
                      maxLength={128}
                    />
                  </label>
                </>
              )}
              <label className={styles.field}>
                保持する日数（任意）
                <TextInput
                  name="days"
                  type="number"
                  min={1}
                  max={3650}
                  defaultValue={typeof retention?.days === 'number' ? retention.days : undefined}
                />
              </label>
              <label className={styles.field}>
                保持する世代数（任意）
                <TextInput
                  name="generations"
                  type="number"
                  min={1}
                  max={10000}
                  defaultValue={typeof retention?.generations === 'number' ? retention.generations : undefined}
                />
              </label>
              <p className={styles.hint}>
                指定すると、条件から外れた古いバックアップを削除します。両方空欄なら削除しません。誤操作や資格の漏えいに対する削除耐性は、
                保存先の機能で別に確保してください。
              </p>
              <ResticPassword />
            </fieldset>
          </div>

          <div {...section(3)}>
            <BackupDetails items={review} />
            {config.ownerManagedDestinations === true && (
              <label className={styles.check}>
                <CheckInput name="destinationConfirmed" type="checkbox" required /> この保存先と認証情報の利用を承認する
              </label>
            )}
            <p className={styles.hint}>保存しただけでは有効になりません。続けて接続を検証し、有効化します。</p>
          </div>
        </form>
      )}
      {Boolean(finished) && <BackupVerification onReauthenticate={onReauthenticate} onEdit={edit} onDone={() => dialog.current?.close()} />}
      {reviewRequired && latest != null && (
        <div className={styles.section}>
          <p role="status">最新の設定案はリビジョン {latest.revision} です。入力内容を保持しています。</p>
          <BackupDetails
            items={[
              ['保存先', latest.draft?.bucket ?? latest.draft?.host ?? latest.draft?.folderName ?? '未設定'],
              ['プレフィックス', latest.draft?.prefix ?? '未設定'],
            ]}
          />
          <Button
            tone="quiet"
            type="button"
            onClick={() => {
              setRevision(latest.revision);
              google.reset();
              mutation.reviewCurrent();
              setReviewError(null);
              setStep(1);
            }}
          >
            このリビジョンに対して入力を使う
          </Button>
        </div>
      )}
      {!saved && (
        <>
          <BackupFeedback error={reviewError ?? mutation.error} busy={mutation.busy || reviewLoading} onReauthenticate={onReauthenticate} />
          {reviewRequired && (
            <Button tone="quiet" type="button" onClick={() => void reviewLatest()} disabled={reviewLoading}>
              最新のリビジョンを確認
            </Button>
          )}
        </>
      )}
    </Modal>
  );
}

function ResticPassword() {
  const input = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  return (
    <>
      <label className={styles.field}>
        Restic 復旧パスワード（必須）
        <TextInput
          ref={input}
          name="resticPassword"
          type={visible ? 'text' : 'password'}
          autoComplete="new-password"
          minLength={32}
          maxLength={512}
          pattern="[!-~]{32,512}"
          required
          spellCheck={false}
          autoCapitalize="none"
        />
      </label>
      <p className={styles.hint}>
        バックアップを復号する唯一の鍵です。失うと復元できません。VM
        の外のパスワード管理ツールなどに保管してください。保存後は読み戻せません。
      </p>
      <div className={styles.inline}>
        <Button
          tone="quiet"
          type="button"
          onClick={() => {
            if (!input.current) return;
            const random = new Uint8Array(32);
            window.crypto.getRandomValues(random);
            input.current.value = btoa(String.fromCharCode(...random))
              .replaceAll('+', '-')
              .replaceAll('/', '_')
              .replace(/=+$/u, '');
            setVisible(true);
          }}
        >
          復旧パスワードを生成
        </Button>
        <Button tone="quiet" type="button" aria-pressed={visible} onClick={() => setVisible(!visible)}>
          パスワードを表示
        </Button>
      </div>
    </>
  );
}

function GoogleConnection({ config, revision, google }: { config: BackupConfiguration; revision: number; google: Props['google'] }) {
  const clientId = useRef<HTMLInputElement>(null);
  const clientSecret = useRef<HTMLInputElement>(null);
  const [retry, setRetry] = useState(false);
  const flow = google.flow?.revision === revision ? google.flow : null;
  const ownClient = config.ownerManagedDestinations === true;

  function connect() {
    const id = clientId.current?.value.trim() ?? '';
    const secret = clientSecret.current?.value.trim() ?? '';
    const missing = !config.googleClientRegistered && ownClient && !(id && secret);
    setRetry(missing);
    if (missing) return;
    if (clientSecret.current) clientSecret.current.value = '';
    void google.start(revision, id && secret ? { clientId: id, clientSecret: secret } : undefined);
  }

  const fields = (
    <>
      <label className={styles.field}>
        Google OAuth クライアント ID
        <TextInput ref={clientId} maxLength={512} autoComplete="off" spellCheck={false} />
      </label>
      <label className={styles.field}>
        Google OAuth クライアントシークレット
        <TextInput ref={clientSecret} type="password" maxLength={512} autoComplete="new-password" />
      </label>
    </>
  );

  return (
    <>
      {!config.googleDriveAvailable && <p role="status">Google OAuth クライアントが未設定のため接続できません。</p>}
      {config.googleClientRegistered === true && (
        <p className={styles.hint}>登録済みのクライアントを使えます。Google Cloud での準備は不要です。</p>
      )}
      {ownClient &&
        !flow &&
        (config.googleClientRegistered ? (
          <details>
            <summary className={styles.guideSummary}>自分のクライアントを使う</summary>
            {fields}
          </details>
        ) : (
          fields
        ))}
      {Boolean(retry) && <p role="alert">クライアント ID とシークレットを入力してください。</p>}
      {flow ? (
        <>
          {flow.state === 'pending' && (
            <>
              <p>
                Google の画面を開いて次のコードを入力し、同意してから「認証状態を確認」を押してください。
                <code className={styles.copyValue}>{flow.userCode}</code>
              </p>
              <p>
                <a
                  className={`codexia-console__link ${consoleStyles.link}`}
                  href={flow.verificationUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Google の認証画面を開く
                </a>
              </p>
              <p>有効期限: {backupTime(flow.expiresAt)}</p>
            </>
          )}
          <p role="status">
            {flow.state === 'pending' &&
              (flow.retryAfterSeconds
                ? `Google の認可を待っています。${flow.retryAfterSeconds} 秒以上あけて再確認してください。`
                : 'Google の認可を待っています。')}
            {flow.state === 'authorized' && 'Google Drive を認可しました（まだ保存していません）。「次へ」で進んでください。'}
            {flow.state === 'denied' && '認可が拒否されたか、必要な権限が付与されませんでした。取り消してから再接続してください。'}
            {flow.state === 'failed' && 'Drive の専用フォルダーを確認できませんでした。Drive API の有効化を確認して再接続してください。'}
            {flow.state === 'expired' && '認証コードの有効期限が切れました。取り消してから再接続してください。'}
          </p>
          <div className={styles.inline}>
            {flow.state === 'pending' && (
              <Button tone="outline" type="button" disabled={google.busy} onClick={() => void google.poll()}>
                認証状態を確認
              </Button>
            )}
            <Button tone="quiet" type="button" disabled={google.busy} onClick={() => void google.cancel()}>
              認証を取り消す
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className={styles.hint}>
            認可は設定案を保存するまで一時的です。ページを再読み込みした場合や保存に失敗した場合は、もう一度接続します。
          </p>
          <Button tone="outline" type="button" disabled={!config.googleDriveAvailable || google.busy} onClick={connect}>
            パスキーで再認証して Google Drive に接続
          </Button>
        </>
      )}
      {Boolean(google.error) && <p role="alert">{google.error}</p>}
    </>
  );
}
