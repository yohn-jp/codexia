import { passkeyClient } from '@better-auth/passkey/client';
import { createAuthClient } from 'better-auth/react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { TextInput } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './console.css';
import {
  authorizeOwnerSetup,
  completeOwnerSetup,
  getOwnerSetupStatus,
  type OwnerSetupStatus,
  SETUP_TRANSACTION_HEADER,
  setOwnerSetupProfile,
} from './setup-client';

type Status = OwnerSetupStatus;
type Step = 'key' | 'profile' | 'passkey';

import { SetupError } from './setup-client';

export function ConsoleSetup({ consoleUrl, headingId }: { readonly consoleUrl: string; readonly headingId: string }) {
  const uniqueElementId = useId();
  const [status, setStatus] = useState<Status | 'checking' | 'unavailable'>('checking');
  const [step, setStep] = useState<Step>('key');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [keyError, setKeyError] = useState(false);
  const [busy, setBusy] = useState(false);
  const transaction = useRef<string>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const pending = useRef(false);
  const webAuthnSupported =
    window.isSecureContext && typeof window.PublicKeyCredential === 'function' && typeof navigator.credentials?.create === 'function';

  useEffect(() => {
    const abort = new AbortController();
    void getOwnerSetupStatus(fetch, abort.signal).then(setStatus, () => {
      if (!abort.signal.aborted) setStatus('unavailable');
    });
    return () => abort.abort();
  }, []);
  useEffect(() => {
    if (step !== 'key') heading.current?.focus();
  }, [step]);

  function clearTransaction() {
    transaction.current = undefined;
    setStep('key');
    setName('');
    setEmail('');
  }

  async function run(action: () => Promise<void>): Promise<void> {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    try {
      await action();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function refresh() {
    try {
      const state = await getOwnerSetupStatus();
      setStatus(state);
      const token = transaction.current;
      if (state.state === 'owner-enrolled' && token) {
        try {
          const result = await completeOwnerSetup(token);
          const data = result && typeof result === 'object' ? (result as { clientsReady?: unknown; sessionConfirmed?: unknown }) : {};
          setStatus({ ...state, clientsReady: data.clientsReady === true, sessionConfirmed: data.sessionConfirmed === true });
          if (data.clientsReady !== true) {
            setMessage('登録は完了しています。クライアントの準備状況を構築担当者に確認してください。');
          }
        } catch {
          if (!state.clientsReady) setMessage('登録は完了しています。クライアントの準備状況をもう一度確認してください。');
        }
      }
      return state.state;
    } catch {
      setStatus('unavailable');
      return 'unavailable';
    }
  }

  function submitKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const key = new FormData(form).get('setup-key');
    if (typeof key !== 'string') return;
    // Keep the raw key only for the immediate request. Never retain it in React state.
    form.reset();
    void run(async () => {
      setKeyError(false);
      try {
        transaction.current = await authorizeOwnerSetup(key.trim());
        setStep('profile');
      } catch (error) {
        if (error instanceof SetupError && (error.status === 400 || error.status === 403)) {
          setKeyError(true);
          setMessage('キーが無効、失効済み、または期限切れです。キーを確認し、必要なら構築担当者に再発行を依頼してください。');
        } else if (error instanceof SetupError && error.status === 429) {
          setMessage('続けて試行したため、一時的に制限しています。1分待って再試行してください。');
        } else setMessage('キーを確認できませんでした。接続を確認して再試行してください。');
      }
    });
  }

  function submitProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = transaction.current;
    if (!token) return;
    void run(async () => {
      try {
        transaction.current = await setOwnerSetupProfile({ name, email }, token);
        setStep('passkey');
      } catch (error) {
        if (error instanceof SetupError && error.status === 400) {
          setMessage('表示名と連絡先メールアドレスを確認してください。');
        } else if (error instanceof SetupError && (error.status === 403 || error.status === 409)) {
          const state = await refresh();
          if (state === 'setup-pending') {
            transaction.current = undefined;
            setStep('key');
            setMessage('登録の確認期限を過ぎました。初期登録キーをもう一度入力してください。');
          }
        } else setMessage('プロフィールを確認できませんでした。接続を確認して再試行してください。');
      }
    });
  }

  function createPasskey() {
    const token = transaction.current;
    if (!token || !webAuthnSupported) return;
    void run(async () => {
      let code: string | undefined;
      try {
        const setupAuth = createAuthClient({
          basePath: '/api/auth/codexia/setup',
          fetchOptions: {
            credentials: 'same-origin',
            cache: 'no-store',
            redirect: 'error',
            headers: { [SETUP_TRANSACTION_HEADER as string]: token },
            retry: 0,
          },
          plugins: [passkeyClient()],
        });
        const response = await setupAuth.passkey.addPasskey({ createSession: true });
        code = response.error && 'code' in response.error ? response.error.code : undefined;
      } catch {
        // A network failure can occur after PostgreSQL commits enrollment.
      }
      const state = await refresh();
      if (state !== 'setup-pending') return;
      if (code === 'REGISTRATION_CANCELLED' || code === 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY') {
        setMessage('パスキーの作成がキャンセルされたか、時間内に完了しませんでした。もう一度お試しください。');
      } else if (code === 'ERROR_INVALID_DOMAIN' || code === 'ERROR_INVALID_RP_ID') {
        setMessage('このURLではパスキーを作成できません。構築担当者へ連絡してください。');
      } else if (code === 'SETUP_CEREMONY_UNAVAILABLE') {
        setMessage('登録を再開するには、初期登録キーをもう一度入力してください。');
        transaction.current = undefined;
        setStep('key');
      } else {
        setMessage('パスキーの登録を確認できませんでした。端末の本人確認を確認して再試行してください。');
      }
    });
  }

  const current = typeof status === 'string' ? status : status.state;
  const headingText =
    current === 'setup-pending' && step === 'profile'
      ? '所有者プロフィール'
      : current === 'setup-pending' && step === 'passkey'
        ? 'パスキーを作成'
        : '初回所有者登録';

  return (
    <section className={styles.setup} aria-labelledby={headingId} aria-busy={busy}>
      <h1 id={headingId} ref={heading} tabIndex={-1} className={styles.heading}>
        {headingText}
      </h1>
      {current === 'checking' && (
        <p role="status" className={styles.lead}>
          登録状況を確認しています。
        </p>
      )}
      {current === 'unavailable' && (
        <p role="status" className={styles.lead}>
          登録状況を確認できません。接続を確認して再試行してください。
        </p>
      )}
      {current === 'waiting' && (
        <p role="status" className={styles.lead}>
          初回登録を準備しています。構築担当者からキーを受け取ったら更新してください。
        </p>
      )}
      {current === 'blocked' && (
        <p role="status" className={styles.lead}>
          この環境では初回登録を開始できません。復旧状況を構築担当者に確認してください。
        </p>
      )}
      {current === 'expired' && (
        <p role="status" className={styles.lead}>
          初期登録キーの有効期限が切れました。構築担当者に再発行を依頼してください。
        </p>
      )}
      {current === 'active' && (
        <p role="status" className={styles.lead}>
          初回登録は完了しています。パスキーでサインインして執筆を始められます。
        </p>
      )}
      {typeof status !== 'string' && status.state === 'owner-enrolled' && (
        <>
          <p role="status" className={styles.lead}>
            {status.clientsReady
              ? 'パスキーと OAuth クライアントの準備が完了しました。通常の機能はまだ利用できません。'
              : '所有者のパスキーを登録しました。OAuth クライアントの準備状況はまだ確認できていません。'}
          </p>
          <p className={styles.lead}>
            構築を担当している場合は、SSH 端末で Bootstrap を再開し、通常 Backend の有効化を確認してください。
            構築担当者が別にいる場合は、登録完了を伝えてください。
          </p>
          {Boolean(status.sessionConfirmed) && <p className={styles.lead}>このブラウザーで登録完了を確認しました。</p>}
        </>
      )}
      {current === 'setup-pending' && step === 'key' && (
        <>
          <p className={styles.lead}>初期登録キーと、画面ロックやセキュリティキーで本人確認できる端末をご用意ください。</p>
          {!webAuthnSupported && (
            <p role="status" className={styles.lead}>
              このブラウザーではパスキーを作成できません。対応ブラウザーまたは別の端末で開いてください。
            </p>
          )}
          <form className={styles.setupForm} onSubmit={submitKey} autoComplete="off">
            <label className={styles.setupLabel} htmlFor={`${uniqueElementId}-setup-key`}>
              初期登録キー
            </label>
            <TextInput
              id={`${uniqueElementId}-setup-key`}
              name="setup-key"
              type="password"
              disabled={busy || !webAuthnSupported}
              aria-describedby={`${uniqueElementId}-setup-key-note`}
              aria-invalid={keyError || undefined}
              required
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={43}
              onChange={() => {
                setKeyError(false);
                setMessage('');
              }}
            />
            <small id={`${uniqueElementId}-setup-key-note`} className={styles.setupHint}>
              構築担当者から受け取ったキーを貼り付けてください。有効期限は発行から24時間です。
            </small>
            <Button type="submit" className={styles.setupSubmit} disabled={busy || !webAuthnSupported}>
              キーを確認
            </Button>
          </form>
        </>
      )}
      {current === 'setup-pending' && step === 'profile' && (
        <>
          <p className={styles.lead}>管理コンソールで使用する表示名と連絡先メールアドレスを入力します。</p>
          <form className={styles.setupForm} onSubmit={submitProfile}>
            <label className={styles.setupLabel} htmlFor={`${uniqueElementId}-setup-name`}>
              表示名
            </label>
            <TextInput
              id={`${uniqueElementId}-setup-name`}
              autoComplete="name"
              required
              maxCodePoints={120}
              disabled={busy}
              value={name}
              onChange={event => setName(event.target.value)}
            />
            <label className={styles.setupLabel} htmlFor={`${uniqueElementId}-setup-email`}>
              連絡先メールアドレス
            </label>
            <TextInput
              id={`${uniqueElementId}-setup-email`}
              type="email"
              autoComplete="email"
              required
              maxLength={254}
              disabled={busy}
              value={email}
              onChange={event => setEmail(event.target.value)}
            />
            <div className={styles.formActions}>
              <Button type="submit" disabled={busy}>
                次へ
              </Button>
              <CommandButton command="CON-01.A" action="back-to-key" tone="quiet" disabled={busy} onRequest={clearTransaction}>
                キー入力へ戻る
              </CommandButton>
            </div>
          </form>
        </>
      )}
      {current === 'setup-pending' && step === 'passkey' && (
        <>
          <p className={styles.lead}>{name} さんのパスキーを登録します。ボタンを押し、ブラウザーの案内に沿って本人確認を行ってください。</p>
          <div className={styles.actions}>
            <Button type="button" disabled={busy} onClick={createPasskey}>
              パスキーを作成
            </Button>
            <CommandButton command="CON-01.A" action="back-to-key" tone="quiet" disabled={busy} onRequest={clearTransaction}>
              キー入力へ戻る
            </CommandButton>
          </div>
        </>
      )}
      {Boolean(message) && (
        <StatusMessage tone="error" frame="notice" role="alert">
          {message}
        </StatusMessage>
      )}
      {current !== 'setup-pending' && current !== 'checking' && (
        <div className={styles.actions}>
          {current !== 'active' && (
            <CommandButton
              command="CON-03.A"
              action="refresh-status"
              tone="quiet"
              disabled={busy}
              onRequest={() =>
                run(async () => {
                  await refresh();
                })
              }
            >
              登録状況を更新
            </CommandButton>
          )}
          {current === 'active' && (
            <a href="/desktop/" className={`codexia-console__link ${styles.link}`}>
              執筆を始める
            </a>
          )}
          {(current === 'active' || current === 'blocked') && (
            <a href={consoleUrl} className={`codexia-console__link ${styles.link}`}>
              管理コンソールへ
            </a>
          )}
        </div>
      )}
    </section>
  );
}
