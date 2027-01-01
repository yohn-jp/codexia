import { useEffect, useId, useState } from 'react';
import { authClient } from './auth-client';
import brandMark from './oauth-favicon.svg';
import {
  type AuthMethodAvailability,
  continueOAuthLogin,
  continuePasskeyLogin,
  fetchAuthMethodAvailability,
  hasSignedOAuthPrompt,
  invitationToken,
  oauthConsentContinuationURL,
  startInvitationSignIn,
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
  const invitation = invitationToken(window.location.hash);
  // The provider round trip returns here with `error` when the signed-in identity was not admitted.
  const refused = new URLSearchParams(window.location.search).has('error');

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

  async function acceptInvitation(): Promise<void> {
    if (busy || !invitation) return;
    setBusy(true);
    setMessage('');
    try {
      window.location.assign(await startInvitationSignIn(invitation));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '招待を利用できません。');
      setBusy(false);
    }
  }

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
      await continueOAuthLogin(authClient, window.location.search);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'サインインを開始できませんでした。');
      setBusy(false);
    }
  }

  if (invitation) {
    return (
      <main className="pg-entry pg-desktop">
        <section className="pg-login" aria-labelledby={titleId}>
          <p className="brand">
            <img className="brand-mark" src={brandMark} alt="" width="28" height="28" />
            Codexia
          </p>
          <h1 id={titleId}>Codexiaへの招待</h1>
          <p>招待を受け取った本人のアカウントで、組織またはサービスのIDプロバイダーにサインインしてください。</p>
          {message ? <p role="alert">{message}</p> : null}
          <button type="button" disabled={busy} onClick={() => void acceptInvitation()}>
            {busy ? '認証を開始しています…' : signInLabels.identityProvider}
          </button>
          <a href="/">トップへ戻る</a>
        </section>
      </main>
    );
  }

  return (
    <main className="pg-entry pg-desktop">
      <section className="pg-login" aria-labelledby={titleId}>
        <p className="brand">
          <img className="brand-mark" src={brandMark} alt="" width="28" height="28" />
          Codexia
        </p>
        <h1 id={titleId}>Codexiaへサインイン</h1>
        {refused ? <p role="alert">このアカウントではサインインできません。招待と利用状態を管理者に確認してください。</p> : null}
        {validPrompt ? (
          <p>サインイン後、要求されたCodexia APIアクセスの確認へ進みます。</p>
        ) : (
          <p role="alert">認証リクエストを確認できません。Codexiaからサインインをやり直してください。</p>
        )}
        {message ? <p role="alert">{message}</p> : null}
        {methodsFailed ? (
          <>
            <p role="alert">サインイン方法を読み込めません。ページを再読み込みしてください。</p>
            <button type="button" onClick={() => window.location.reload()}>
              ページを再読み込み
            </button>
          </>
        ) : null}
        {!validPrompt ? null : session.isPending ? (
          <p role="status">サインイン状態を確認しています…</p>
        ) : session.data ? (
          <p role="status">認証後のアクセス確認へ進んでいます…</p>
        ) : (
          methods && (
            <>
              <button type="button" disabled={busy} onClick={() => void signInWithPasskey()}>
                {busy ? '認証を開始しています…' : signInLabels.passkey}
              </button>
              {methods.oidc ? (
                <button type="button" className="secondary" disabled={busy} onClick={() => void signInWithProvider()}>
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
