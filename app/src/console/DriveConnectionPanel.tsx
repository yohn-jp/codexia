import { useCallback, useEffect, useEffectEvent, useId, useState } from 'react';
import { ApiError, requestErrorMessage } from '../api-error';
import { requireFreshOwnerPasskey } from '../settings/owner-reauthentication';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { formatDateTime } from '../ui/date-time';
import { TextInput } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './console.css';
import { CONNECTION_STATE_LABELS, type DriveAuthorization, type DriveConnection, driveConnectionApi } from './drive-connection-client';
import { GoogleOAuthGuide } from './GoogleOAuthGuide';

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
function DriveConnectionSection({
  connection,
  disabled,
  onChanged,
}: {
  connection: DriveConnection;
  disabled: boolean;
  onChanged: () => void;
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
        const result = await driveConnectionApi.pollAuthorization(flow.flowId, controller.signal);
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
        setError(requestErrorMessage(failure));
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
      setError(requestErrorMessage(failure));
    }
    setBusy(false);
  };

  const start = () =>
    run(async () => {
      const own = clientId.trim() && clientSecret.trim() ? { clientId: clientId.trim(), clientSecret: clientSecret.trim() } : {};
      setFlow(await withFreshOwner(() => driveConnectionApi.startAuthorization(own), requireFreshOwnerPasskey));
      setClientSecret('');
    });

  const cancel = (current: DriveAuthorization) =>
    run(async () => {
      setFlow(undefined);
      await driveConnectionApi.cancelAuthorization(current.flowId);
    });

  const clientFields = (
    <>
      <label className={styles.setupLabel}>
        OAuthクライアントID
        <TextInput value={clientId} onChange={event => setClientId(event.target.value)} maxCodePoints={512} autoComplete="off" />
      </label>
      <label className={styles.setupLabel}>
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
    <section className={styles.panel} aria-labelledby={`${id}-title`}>
      <h2 className={styles.panelHeading} id={`${id}-title`}>
        Googleアカウントの接続
      </h2>
      <p className={styles.setupHint}>この接続は全作品で共通です。公開する作品はマイライブラリで設定します。</p>
      <p className={styles.setupHint}>
        状態: {CONNECTION_STATE_LABELS[connection.state]}
        {connection.lastSuccessAt ? `（最終成功 ${formatDateTime(connection.lastSuccessAt)}）` : ''}
      </p>
      {connection.lastError ? <StatusMessage tone="error">{connection.lastError}</StatusMessage> : null}
      {connection.retryAt ? (
        <p className={styles.setupHint}>{formatDateTime(connection.retryAt)}まで、Googleへの要求を控えています。</p>
      ) : null}
      {error ? (
        <StatusMessage tone="error" role="alert">
          {error}
        </StatusMessage>
      ) : null}
      {flow ? (
        <div className={styles.setupForm}>
          <p className={styles.setupHint} role="status">
            <a className={styles.textLink} href={flow.verificationUrl} target="_blank" rel="noreferrer">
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
          className={styles.setupForm}
          onSubmit={event => {
            event.preventDefault();
            void start();
          }}
        >
          {connection.state !== 'active' &&
            (connection.clientConfigured ? (
              <details>
                <summary>自分のOAuthクライアントを使う</summary>
                <GoogleOAuthGuide />
                <div className={styles.setupForm}>{clientFields}</div>
              </details>
            ) : (
              <>
                <GoogleOAuthGuide />
                {clientFields}
              </>
            ))}
          {connection.state === 'active' && (
            <details>
              <summary>OAuthクライアントの準備手順</summary>
              <GoogleOAuthGuide />
            </details>
          )}
          <div className={styles.actions}>
            {connection.state !== 'active' && (
              <Button type="submit" tone="outline" size="control" disabled={disabled || busy || missingClient}>
                {connection.state === 'reauth_required' ? '再認可する' : 'Googleに接続する'}
              </Button>
            )}
            {connection.state !== 'disconnected' && (
              <CommandButton
                command="CON-23.B"
                action="open-disconnect"
                tone="dangerOutline"
                size="control"
                disabled={disabled || busy}
                onRequest={() => setConfirming(true)}
              >
                接続を切断
              </CommandButton>
            )}
          </div>
        </form>
      )}
      {confirming ? (
        <ConfirmDialog
          title="Googleアカウントを切断しますか"
          description="すべての作品の同期が止まります。Drive上のファイルと共有設定はGoogle側に残ります。"
          confirmLabel="切断する"
          onClose={() => setConfirming(false)}
          onConfirm={() =>
            void run(async () => {
              await withFreshOwner(() => driveConnectionApi.disconnect(), requireFreshOwnerPasskey);
              onChanged();
            })
          }
        />
      ) : null}
    </section>
  );
}

export function DriveConnectionPanel() {
  const [connection, setConnection] = useState<DriveConnection>();
  const [error, setError] = useState('');
  const reload = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await driveConnectionApi.connection(signal);
      if (signal?.aborted) return;
      setConnection(result);
      setError('');
    } catch (failure) {
      if (!signal?.aborted) setError(requestErrorMessage(failure));
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);
  return (
    <div className={styles.pageBody}>
      {Boolean(error) && (
        <StatusMessage tone="error" role="alert">
          {error}
        </StatusMessage>
      )}
      {Boolean(error) && (
        <CommandButton command="CON-23.A" action="reload" tone="outline" size="control" onRequest={() => reload()}>
          再読み込み
        </CommandButton>
      )}
      {!connection && !error && <p role="status">接続状態を確認しています。</p>}
      {connection ? <DriveConnectionSection connection={connection} disabled={Boolean(error)} onChanged={() => void reload()} /> : null}
    </div>
  );
}
