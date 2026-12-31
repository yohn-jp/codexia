import { useEffect, useEffectEvent, useId, useState } from 'react';
import { ApiError } from '../api-error';
import { Button } from '../ui/Button';
import { formatDateTime } from '../ui/date-time';
import { TextInput } from '../ui/Field';
import { Modal, useShownModal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import { type DriveAuthorization, type DriveConnection, driveSyncApi } from './drive-sync-client';
import { CONNECTION_STATE_LABELS, failureText } from './drive-sync-labels';
import * as styles from './drive-sync.css';

const ENDED_AUTHORIZATION = {
  denied: 'Googleで許可されませんでした。',
  failed: '認可を完了できませんでした。',
  expired: '認可コードの有効期限が切れました。',
} as const;

/** Connecting and disconnecting need a fresh Passkey session; sign in again only when the server asks for it. */
async function withFreshOwner<T>(action: () => Promise<T>, reauthenticate: () => Promise<void>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'DRIVE_SYNC_REAUTHENTICATION_REQUIRED')) throw error;
    await reauthenticate();
    return action();
  }
}

/** The deployment's one Google account: device-flow authorization and disconnection. */
export function DriveConnectionSection({
  connection,
  disabled,
  onChanged,
  reauthenticate,
}: {
  connection: DriveConnection;
  disabled: boolean;
  onChanged: () => void;
  reauthenticate: () => Promise<void>;
}) {
  const id = useId();
  const [flow, setFlow] = useState<DriveAuthorization>();
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const authorized = useEffectEvent(onChanged);

  useEffect(() => {
    if (!flow || disabled) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const schedule = (seconds: number) => {
      timer = window.setTimeout(() => void poll(), Math.max(1, seconds) * 1000);
    };
    const poll = async () => {
      try {
        const result = await driveSyncApi.pollAuthorization(flow.flowId, controller.signal);
        if (controller.signal.aborted) return;
        if (result.state === 'pending') {
          schedule(result.retryAfterSeconds ?? flow.intervalSeconds);
          return;
        }
        setFlow(undefined);
        if (result.state === 'authorized') authorized();
        else setError(ENDED_AUTHORIZATION[result.state]);
      } catch (failure) {
        if (controller.signal.aborted) return;
        setFlow(undefined);
        setError(failureText(failure));
      }
    };
    schedule(flow.intervalSeconds);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [disabled, flow]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(failureText(failure));
    }
    setBusy(false);
  };

  const start = () =>
    run(async () => {
      const own = clientId.trim() && clientSecret.trim() ? { clientId: clientId.trim(), clientSecret: clientSecret.trim() } : {};
      setFlow(await withFreshOwner(() => driveSyncApi.startAuthorization(own), reauthenticate));
      setClientSecret('');
    });

  const cancel = (current: DriveAuthorization) =>
    run(async () => {
      setFlow(undefined);
      await driveSyncApi.cancelAuthorization(current.flowId);
    });

  const clientFields = (
    <>
      <label className={styles.field}>
        OAuthクライアントID
        <TextInput value={clientId} onChange={event => setClientId(event.target.value)} maxCodePoints={512} autoComplete="off" />
      </label>
      <label className={styles.field}>
        OAuthクライアントシークレット
        <TextInput
          type="password"
          value={clientSecret}
          onChange={event => setClientSecret(event.target.value)}
          maxCodePoints={512}
          autoComplete="off"
        />
      </label>
    </>
  );
  const missingClient = !connection.clientConfigured && !(clientId.trim().length >= 8 && clientSecret.trim().length >= 8);

  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <h2 className={styles.heading} id={`${id}-title`}>
        Googleアカウントの接続
      </h2>
      <p className={styles.hint}>
        状態: {CONNECTION_STATE_LABELS[connection.state]}
        {connection.lastSuccessAt ? `（最終成功 ${formatDateTime(connection.lastSuccessAt)}）` : ''}
      </p>
      {connection.state === 'active' && (
        <p className={styles.hint}>
          {connection.notifications ? 'Driveの変更通知を受信します。' : 'Driveの変更は定期的な確認で取り込みます。'}
          {connection.overwriteEnabled
            ? ' 上書きの直前と直後に本文を確認しますが、その間のDrive側の編集は失われる可能性があります。'
            : ' 実環境の受入確認が済むまで、既存のDriveファイルは上書きしません。'}
        </p>
      )}
      {connection.lastError ? <StatusMessage tone="error">{connection.lastError}</StatusMessage> : null}
      {connection.retryAt ? <p className={styles.hint}>{formatDateTime(connection.retryAt)}まで、Googleへの要求を控えています。</p> : null}
      {error ? (
        <StatusMessage tone="error" role="alert">
          {error}
        </StatusMessage>
      ) : null}
      {flow ? (
        <div className={styles.form}>
          <p className={styles.hint} role="status">
            <a href={flow.verificationUrl} target="_blank" rel="noreferrer">
              {flow.verificationUrl}
            </a>{' '}
            を開き、次のコードを入力して許可してください（期限 {formatDateTime(flow.expiresAt)}）。
          </p>
          <code className={styles.userCode}>{flow.userCode}</code>
          <Button type="button" tone="outline" size="control" disabled={busy} onClick={() => void cancel(flow)}>
            認可を中止
          </Button>
        </div>
      ) : (
        <form
          className={styles.form}
          onSubmit={event => {
            event.preventDefault();
            void start();
          }}
        >
          {connection.state !== 'active' &&
            (connection.clientConfigured ? (
              <details>
                <summary>自分のOAuthクライアントを使う</summary>
                <div className={styles.form}>{clientFields}</div>
              </details>
            ) : (
              <>
                <p className={styles.hint}>「テレビと入力が制限されたデバイス」型のOAuthクライアントを入力してください。</p>
                {clientFields}
              </>
            ))}
          <div className={styles.actions}>
            {connection.state !== 'active' && (
              <Button type="submit" tone="outline" size="control" disabled={disabled || busy || missingClient}>
                {connection.state === 'reauth_required' ? '再認可する' : 'Googleに接続する'}
              </Button>
            )}
            {connection.state !== 'disconnected' && (
              <Button type="button" tone="dangerOutline" size="control" disabled={disabled || busy} onClick={() => setConfirming(true)}>
                接続を切断
              </Button>
            )}
          </div>
        </form>
      )}
      {confirming ? (
        <ConfirmDialog
          title="Googleアカウントを切断しますか"
          description="すべての作品の同期が止まります。Drive上のファイルと共有設定はGoogle側に残ります。未解決の外部変更はCodexiaに残ります。"
          confirmLabel="切断する"
          onClose={() => setConfirming(false)}
          onConfirm={() =>
            void run(async () => {
              await withFreshOwner(() => driveSyncApi.disconnect(), reauthenticate);
              onChanged();
            })
          }
        />
      ) : null}
    </section>
  );
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const ref = useShownModal();
  return (
    <Modal
      ref={ref}
      size="confirm"
      title={title}
      description={description}
      onClose={onClose}
      footer={
        <>
          <Button type="button" tone="outline" size="control" onClick={() => ref.current?.close()}>
            キャンセル
          </Button>
          <Button
            type="button"
            tone="dangerOutline"
            size="control"
            onClick={() => {
              onConfirm();
              ref.current?.close();
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {null}
    </Modal>
  );
}
