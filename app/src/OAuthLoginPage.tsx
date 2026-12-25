import { useEffect, useId, useState } from 'react';
import { authClient } from './auth-client';
import brandMark from './oauth-favicon.svg';
import {
  type AuthMethodAvailability,
  continueOAuthLogin,
  continuePasskeyLogin,
  fetchAuthMethodAvailability,
  hasSignedOAuthPrompt,
  oauthConsentContinuationURL,
} from './oauth-login';
import { signInLabels } from './sign-in-labels';

export function OAuthLoginPage() {
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [methods, setMethods] = useState<AuthMethodAvailability | null>(null);
  const [methodsFailed, setMethodsFailed] = useState(false);
  const session = authClient.useSession();
  const validPrompt = hasSignedOAuthPrompt(window.location.search);

  useEffect(() => {
    let active = true;
    void fetchAuthMethodAvailability()
      .then(availability => {
        if (active) setMethods(availability);
      })
      .catch(() => {
        if (active) setMethodsFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!session.data || !validPrompt) return;
    window.location.replace(oauthConsentContinuationURL(window.location.search));
  }, [session.data, validPrompt]);

  async function signInWithPasskey(): Promise<void> {
    if (busy || !validPrompt) return;
    setBusy(true);
    setMessage('');
    try {
      await continuePasskeyLogin(authClient, window.location.search);
      window.location.replace(oauthConsentContinuationURL(window.location.search));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'パスキーでサインインできませんでした。');
      setBusy(false);
    }
  }

  async function signInWithProvider(): Promise<void> {
    if (busy || !validPrompt) return;
    setBusy(true);
    setMessage('');
    try {
      await continueOAuthLogin(authClient, window.location.search, methods?.managedOidc === true);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'サインインを開始できませんでした。');
      setBusy(false);
    }
  }

  return (
    <main className="pg-entry pg-desktop">
      <section className="pg-login" aria-labelledby={titleId}>
        <p className="brand">
          <img className="brand-mark" src={brandMark} alt="" width="28" height="28" />
          Codexia
        </p>
        <h1 id={titleId}>Codexiaへサインイン</h1>
        {validPrompt ? (
          <p>サインイン後、要求されたCodexia APIアクセスの確認へ進みます。</p>
        ) : (
          <p role="alert">認証リクエストを確認できません。Codexiaからサインインをやり直してください。</p>
        )}
        {message ? <p role="alert">{message}</p> : null}
        {methodsFailed ? <p role="alert">サインイン方法を読み込めません。ページを再読み込みしてください。</p> : null}
        {session.isPending ? (
          <p role="status">サインイン状態を確認しています…</p>
        ) : session.data ? (
          <p role="status">認証後のアクセス確認へ進んでいます…</p>
        ) : (
          methods && (
            <>
              <button type="button" disabled={busy || !validPrompt} onClick={() => void signInWithPasskey()}>
                {busy ? '認証を開始しています…' : signInLabels.passkey}
              </button>
              {methods.upstreamOidc || methods.managedOidc ? (
                <button type="button" className="secondary" disabled={busy || !validPrompt} onClick={() => void signInWithProvider()}>
                  {signInLabels.identityProvider}
                </button>
              ) : null}
            </>
          )
        )}
        <a href="/">トップへ戻る</a>
      </section>
    </main>
  );
}
