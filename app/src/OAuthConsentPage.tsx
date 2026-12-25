import { useEffect, useId, useState } from 'react';
import {
  canApproveOAuthConsent,
  loadOAuthConsentContext,
  type OAuthConsentContext,
  sameOriginOAuthContinuation,
  submitOAuthConsent,
} from './oauth-consent';
import brandMark from './oauth-favicon.svg';

const scopeDescriptions: Readonly<Record<string, string>> = {
  openid: 'Codexiaアカウントでサインインします。',
  email: 'アカウントのメールアドレスを確認します。',
  profile: 'アカウントのプロフィールを確認します。',
  offline_access: '再認証なしで利用を継続する更新トークンの発行を許可します。',
  'codexia:api': '作品データへのアクセスを要求します。各操作はサーバー側の作者権限と対象データの認可に従います。',
  'mcp:read': '割り当てられた作品の参照だけを許可します。',
  'mcp:compute': '割り当てられた作品に対する解析・計算を許可します。',
  'mcp:propose': '割り当てられた作品に対する変更提案を許可します。承認・適用は許可しません。',
};

/** Where the authorization result goes: the host for web clients, the whole URI for custom schemes. */
function redirectDestination(redirectUri: string): string {
  const url = URL.parse(redirectUri);
  return url?.protocol === 'https:' || url?.protocol === 'http:' ? url.host : redirectUri;
}

export function OAuthConsentPage() {
  const titleId = useId();
  const [context, setContext] = useState<OAuthConsentContext | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    void loadOAuthConsentContext()
      .then(value => {
        if (mounted) setContext(value);
      })
      .catch(() => {
        if (mounted) setMessage('認可内容を確認できません。');
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  async function decide(accept: boolean): Promise<void> {
    if (busy || (accept && (!context || !canApproveOAuthConsent(context)))) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await submitOAuthConsent(accept);
      window.location.assign(sameOriginOAuthContinuation(result.url, window.location.origin, context?.redirectUri));
    } catch {
      setMessage('認可を完了できませんでした。内容を保護したまま再試行してください。');
      setBusy(false);
    }
  }

  const approvable = context ? canApproveOAuthConsent(context) : false;
  return (
    <main className="pg-entry pg-desktop">
      <section className="pg-login" aria-labelledby={titleId}>
        <p className="brand">
          <img className="brand-mark" src={brandMark} alt="" width="28" height="28" />
          Codexia
        </p>
        <h1 id={titleId}>Codexia APIの利用を確認</h1>
        {loading ? (
          <p role="status">認可内容を確認しています。</p>
        ) : context?.clientName && approvable ? (
          <>
            <p>
              <strong>{context.clientName}</strong> がCodexia APIへのアクセスを求めています。
            </p>
            <p>
              許可後の戻り先: <strong>{redirectDestination(context.redirectUri)}</strong>
            </p>
            <ul>
              {context.requestedScopes.map(scope => (
                <li key={scope}>
                  {scope} — {scopeDescriptions[scope]}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p role="alert">登録済みクライアントまたは対応する権限を確認できません。許可は実行できません。</p>
        )}
        {message ? <p role="alert">{message}</p> : null}
        <button type="button" disabled={busy || loading || !approvable} onClick={() => void decide(true)}>
          {busy ? '処理しています…' : '許可して続ける'}
        </button>
        <button type="button" className="secondary" disabled={busy || loading} onClick={() => void decide(false)}>
          拒否して戻る
        </button>
        {!loading && !context ? (
          <>
            <p>接続元のアプリから接続をやり直してください。</p>
            <a href="/">トップへ戻る</a>
          </>
        ) : null}
      </section>
    </main>
  );
}
