import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { TextInput } from '../ui/Field';
import { Modal } from '../ui/Modal';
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
  if (error instanceof OwnerSecurityRequestError) return `操作できませんでした（${error.code ?? error.status}）。`;
  return '操作できませんでした。';
}

/** A command whose response was lost. The refetched summary names the last operation the server committed. */
interface UnconfirmedCommand {
  readonly type: OwnerOidcCommand['type'];
  readonly operationId: string;
}

function unconfirmedText(command: UnconfirmedCommand, summary: OwnerOidcSummary): string {
  if (summary.operationId !== command.operationId) return '操作の反映を確認できませんでした。状態を再取得して確認してください。';
  // The provider URL and its state cookie travelled only in the lost response.
  if (command.type === 'link') return '本人確認の開始は記録されましたが、移動できませんでした。もう一度本人確認を実行してください。';
  return '応答は届きませんでしたが、操作が反映されたことを確認しました。';
}

/** A command that takes a provider away, confirmed against its issuer before it is sent. */
type Removal = { type: 'disable' } | { type: 'remove'; target: 'candidate' | 'active' };

function removalText(command: Removal, summary: OwnerOidcSummary): { label: string; hint: string } {
  if (command.type === 'disable') {
    return { label: '無効化', hint: `${summary.active?.issuer} を無効化します。このプロバイダーではサインインできなくなります。` };
  }
  if (command.target === 'candidate') return { label: '候補を削除', hint: `${summary.candidate?.issuer} の候補を削除します。` };
  return { label: '設定を削除', hint: `${summary.active?.issuer} の設定を削除します。` };
}

export function OwnerOidcPanel({ onBusyChange }: { onBusyChange?: (busy: boolean) => void }) {
  const id = useId();
  const [summary, setSummary] = useState<OwnerOidcSummary | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  const [message, setMessage] = useState('');
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedCommand | null>(null);
  const [confirming, setConfirming] = useState<Removal | null>(null);
  const stageDialog = useRef<HTMLDialogElement>(null);

  const reload = async (failureMessage = '管理プロバイダーの状態を読み込めませんでした。') => {
    try {
      setSummary(await fetchOwnerOidc());
    } catch {
      setSummary(null);
      setMessage(failureMessage);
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
    setUnconfirmed(null);
    setConfirming(null);
    try {
      await requireFreshOwnerPasskey();
    } catch {
      setMessage('パスキー認証を完了できませんでした。変更していません。');
      setBusy(false);
      return;
    }
    const operationId = crypto.randomUUID();
    let outcome = '操作は完了しました。';
    try {
      const url = await runOwnerOidcCommand(command, { operationId, revision: summary.revision });
      if (url) {
        window.location.assign(url);
        return;
      }
    } catch (error) {
      if (outcomeWasUnconfirmed(error)) {
        outcome = '操作の応答を確認できませんでした。';
        setUnconfirmed({ type: command.type, operationId });
      } else {
        outcome = failureText(error);
        setMessage(outcome);
      }
    }
    await reload(`${outcome}状態を更新できませんでした。`);
    setBusy(false);
  }

  if (!summary) {
    return message ? (
      <>
        <StatusMessage tone="error" className={styles.errorBox} role="alert">
          {message}
        </StatusMessage>
        <CommandButton
          command="CON-20.A"
          action="reload"
          tone="quiet"
          onRequest={() => {
            setMessage('');
            return reload();
          }}
        >
          再読み込み
        </CommandButton>
      </>
    ) : (
      <p className={styles.hint} role="status">
        管理プロバイダーを確認しています。
      </p>
    );
  }

  const { active, candidate, status } = summary;
  const verificationTarget = candidate ?? (summary.disabled ? active : null);
  const removal = confirming && removalText(confirming, summary);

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
          <CommandButton
            command="CON-20.A"
            action="open-remove-candidate"
            tone="quiet"
            disabled={busy}
            onRequest={() => setConfirming({ type: 'remove', target: 'candidate' })}
          >
            候補を削除
          </CommandButton>
        )}
        {Boolean(active && !summary.disabled) && (
          <CommandButton
            command="CON-20.A"
            action="open-disable"
            tone="dangerOutline"
            disabled={busy}
            onRequest={() => setConfirming({ type: 'disable' })}
          >
            無効化
          </CommandButton>
        )}
        {Boolean(active && summary.disabled) && (
          <CommandButton
            command="CON-20.A"
            action="open-remove-active"
            tone="dangerOutline"
            disabled={busy}
            onRequest={() => setConfirming({ type: 'remove', target: 'active' })}
          >
            設定を削除
          </CommandButton>
        )}
      </div>
      {confirming != null && removal != null && (
        <ConfirmDialog
          title={removal.label}
          description={`パスキーで再認証した後、${removal.hint}`}
          confirmLabel={`パスキーで認証して${removal.label}`}
          onClose={() => setConfirming(null)}
          onConfirm={() => void run(confirming)}
        />
      )}
      {summary.allowedOrigins.length > 0 && (
        <>
          <CommandButton
            command="CON-20.A"
            action="open-stage"
            tone={active || candidate ? 'outline' : undefined}
            disabled={busy}
            onRequest={() => stageDialog.current?.showModal()}
          >
            {active || candidate ? '設定を変更' : 'ログイン方式を設定'}
          </CommandButton>
          <Modal
            ref={stageDialog}
            size="form"
            title="ログイン方式の設定"
            onClose={() => {
              const secret = stageDialog.current?.querySelector<HTMLInputElement>('input[name="clientSecret"]');
              if (secret) secret.value = '';
            }}
            footer={
              <>
                <CommandButton command="CON-20.A" action="cancel-stage" tone="quiet" onRequest={() => stageDialog.current?.close()}>
                  キャンセル
                </CommandButton>
                <Button type="submit" form={`${id}-stage-form`} disabled={busy}>
                  候補を登録
                </Button>
              </>
            }
          >
            <form
              className={styles.providerForm}
              id={`${id}-stage-form`}
              onSubmit={event => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                const value = (name: string) => String(form.get(name) ?? '').trim();
                // The write-only secret does not stay on screen once it has been read.
                const secret = event.currentTarget.elements.namedItem('clientSecret');
                if (secret instanceof HTMLInputElement) secret.value = '';
                stageDialog.current?.close();
                void run({ type: 'stage', issuer: value('issuer'), clientId: value('clientId'), clientSecret: value('clientSecret') });
              }}
            >
              <p className={styles.meta}>
                プロバイダー側のコールバックURLには {summary.callbackURL} を登録します。許可された接続先:{' '}
                {summary.allowedOrigins.join('、')}
              </p>
              <label htmlFor={`${id}-issuer`}>Issuer URL</label>
              <TextInput id={`${id}-issuer`} name="issuer" type="url" required />
              <label htmlFor={`${id}-client`}>クライアントID</label>
              <TextInput id={`${id}-client`} name="clientId" required autoComplete="off" />
              <label htmlFor={`${id}-secret`}>クライアントシークレット</label>
              <TextInput id={`${id}-secret`} name="clientSecret" type="password" required minLength={16} autoComplete="new-password" />
            </form>
          </Modal>
        </>
      )}
      {Boolean(message) && (
        <p className={styles.intro} role="status">
          {message}
        </p>
      )}
      {unconfirmed ? (
        <>
          <p className={styles.intro} role="status">
            {unconfirmedText(unconfirmed, summary)}
          </p>
          {summary.operationId !== unconfirmed.operationId && (
            <Button tone="quiet" type="button" disabled={busy} onClick={() => void reload()}>
              状態を再取得
            </Button>
          )}
        </>
      ) : null}
    </>
  );
}
