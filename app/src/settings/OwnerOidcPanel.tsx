import { useEffect, useId, useState } from 'react';
import { Button } from '../ui/Button';
import { TextInput } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './identity-management.css';
import { requireFreshOwnerPasskey } from './owner-reauthentication';
import {
  fetchOwnerOidc,
  type OwnerOidcCommand,
  type OwnerOidcSummary,
  OwnerSecurityRequestError,
  outcomeWasUnconfirmed,
  runOwnerOidcCommand,
} from './owner-security-client';

const STATUS_TEXT: Record<OwnerOidcSummary['status'], string> = {
  unavailable: '運用者が許可した接続先の範囲外のため、管理プロバイダーは使えません。',
  unconfigured: '管理プロバイダーは未登録です。',
  staged: '候補を登録しました。所有者としての確認が必要です。',
  verified: '候補の確認が完了しました。有効化するまでサインインには使いません。',
  active: '有効です。このプロバイダーでサインインできます。',
  disabled: '無効です。このプロバイダーではサインインできません。',
};

function failureText(error: unknown): string {
  if (outcomeWasUnconfirmed(error)) return '操作結果を確認できませんでした。表示を再取得して状態を確認してください。';
  if (error instanceof OwnerSecurityRequestError) return `操作できませんでした（${error.code ?? error.status}）。`;
  return 'パスキー認証を完了できませんでした。変更していません。';
}

export function OwnerOidcPanel() {
  const id = useId();
  const [summary, setSummary] = useState<OwnerOidcSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const reload = async () => {
    try {
      setSummary(await fetchOwnerOidc());
    } catch {
      setSummary(null);
      setMessage('管理プロバイダーの状態を読み込めませんでした。');
    }
  };

  useEffect(() => {
    void reload();
    if (new URLSearchParams(window.location.search).has('error')) setMessage('プロバイダーでの確認に失敗しました。');
  }, []);

  async function run(command: OwnerOidcCommand) {
    if (!summary || busy) return;
    setBusy(true);
    setMessage('');
    try {
      await requireFreshOwnerPasskey();
      const url = await runOwnerOidcCommand(command, summary.revision);
      if (url) {
        window.location.assign(url);
        return;
      }
    } catch (error) {
      setMessage(failureText(error));
    }
    await reload();
    setBusy(false);
  }

  if (!summary) {
    return message ? (
      <>
        <StatusMessage tone="error" className={styles.errorBox} role="alert">
          {message}
        </StatusMessage>
        <Button tone="quiet" type="button" onClick={() => void reload()}>
          再読み込み
        </Button>
      </>
    ) : (
      <p className={styles.hint} role="status">
        管理プロバイダーを確認しています。
      </p>
    );
  }

  const { active, candidate, status } = summary;
  const verificationTarget = candidate ?? (summary.disabled ? active : null);

  return (
    <>
      <p className={styles.intro}>{STATUS_TEXT[status]}</p>
      {[active, candidate].map(
        (provider, index) =>
          provider && (
            <p className={styles.meta} key={index === 0 ? 'active' : 'candidate'}>
              {index === 0 ? '現在' : '候補'}: {provider.issuer}（{provider.clientId}）
            </p>
          ),
      )}
      <div className={styles.providerActions}>
        {Boolean(verificationTarget && !verificationTarget.verified) && (
          <Button type="button" disabled={busy} onClick={() => void run({ type: 'link' })}>
            プロバイダーで本人確認
          </Button>
        )}
        {Boolean(verificationTarget?.verified) && (
          <Button type="button" disabled={busy} onClick={() => void run({ type: 'activate' })}>
            有効化
          </Button>
        )}
        {Boolean(candidate) && (
          <Button tone="quiet" type="button" disabled={busy} onClick={() => void run({ type: 'remove', target: 'candidate' })}>
            候補を削除
          </Button>
        )}
        {Boolean(active && !summary.disabled) && (
          <Button tone="dangerOutline" type="button" disabled={busy} onClick={() => void run({ type: 'disable' })}>
            無効化
          </Button>
        )}
        {Boolean(active && summary.disabled) && (
          <Button tone="dangerOutline" type="button" disabled={busy} onClick={() => void run({ type: 'remove', target: 'active' })}>
            設定を削除
          </Button>
        )}
      </div>
      {summary.allowedOrigins.length > 0 && (
        <form
          className={styles.providerForm}
          onSubmit={event => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const value = (name: string) => String(form.get(name) ?? '').trim();
            void run({ type: 'stage', issuer: value('issuer'), clientId: value('clientId'), clientSecret: value('clientSecret') });
          }}
        >
          <p className={styles.meta}>
            プロバイダー側のコールバックURLには {summary.callbackURL} を登録します。許可された接続先: {summary.allowedOrigins.join('、')}
          </p>
          <label htmlFor={`${id}-issuer`}>Issuer URL</label>
          <TextInput id={`${id}-issuer`} name="issuer" type="url" required />
          <label htmlFor={`${id}-client`}>クライアントID</label>
          <TextInput id={`${id}-client`} name="clientId" required autoComplete="off" />
          <label htmlFor={`${id}-secret`}>クライアントシークレット</label>
          <TextInput id={`${id}-secret`} name="clientSecret" type="password" required minLength={16} autoComplete="new-password" />
          <Button type="submit" disabled={busy}>
            {busy ? '確認中…' : '候補を登録'}
          </Button>
        </form>
      )}
      {Boolean(message) && (
        <p className={styles.intro} role="status">
          {message}
        </p>
      )}
    </>
  );
}
