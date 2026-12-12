import { useCallback, useEffect, useId, useRef, useState } from 'react';
import edgeRedirects from '../../../edge/frontend/static/_redirects?raw';
import { authClient } from '../auth-client';
import { type AuthMethodAvailability, fetchAuthMethodAvailability } from '../oauth-login';
import { IdentityManagementPanel } from '../settings/IdentityManagementPanel';
import { OwnerIdentityPanel } from '../settings/OwnerIdentityPanel';
import { Button } from '../ui/Button';
import { BackupConsole } from './BackupConsole';
import { ConsoleSetup } from './ConsoleSetup';
import * as styles from './console.css';
import { consumeConsoleReturnLocation, resolveConsoleReturnLocation } from './console-return';
import { checkOwnerSession, type OwnerSessionState } from './console-session';

const SECTIONS = [
  { path: '/console/security', title: 'セキュリティ', description: 'Passkeyとセッションを管理します。' },
  { path: '/console/identity', title: '連携ID', description: '外部IDプロバイダーとアプリのアクセスを確認します。' },
  { path: '/console/backups', title: 'バックアップ', description: '保管先と保全状況を確認します。' },
] as const;

type ConsoleRoute = 'home' | 'setup' | 'security' | 'identity' | 'backups' | 'not-found';
type ConsoleAccess = OwnerSessionState | 'checking';

// The console path set is defined once by the edge static redirects the app is served through.
const CONSOLE_PATHS = new Set(
  edgeRedirects
    .split('\n')
    .map(line => line.split(' ')[0] ?? '')
    .filter(path => path === '/console' || path.startsWith('/console/'))
    .map(path => path.replace(/\/$/u, '')),
);

const KNOWN_ROUTES = new Set<string>(['setup', ...SECTIONS.map(section => section.path.split('/')[2] ?? '')]);

function routeFor(pathname: string): ConsoleRoute {
  const path = pathname.replace(/\/$/u, '') || '/console';
  if (!CONSOLE_PATHS.has(path)) return 'not-found';
  const segment = path.split('/')[2];
  if (segment === undefined) return 'home';
  // A path the edge serves but this app has no screen for must not fall through to another screen.
  return KNOWN_ROUTES.has(segment) ? (segment as ConsoleRoute) : 'not-found';
}

function routeTitle(route: ConsoleRoute): string {
  if (route === 'home') return '管理コンソール';
  if (route === 'security') return 'セキュリティ';
  if (route === 'identity') return '連携ID';
  if (route === 'backups') return 'バックアップ';
  if (route === 'setup') return '初回所有者登録';
  return 'ページが見つかりません';
}

function hasAuthError(result: unknown): boolean {
  return Boolean(result && typeof result === 'object' && 'error' in result && (result as { error?: unknown }).error);
}

/** Keep the validated same-tab handoff while navigating among console pages. */
function consoleHref(path: string): string {
  try {
    const { id } = resolveConsoleReturnLocation(window.location.search, window.sessionStorage);
    return id ? `${path}?return=${encodeURIComponent(id)}` : path;
  } catch {
    return path;
  }
}

export function ConsoleEntry() {
  const uniqueElementId = useId();
  const route = routeFor(window.location.pathname);
  const [access, setAccess] = useState<ConsoleAccess>(route === 'setup' || route === 'not-found' ? 'unavailable' : 'checking');
  const [methods, setMethods] = useState<AuthMethodAvailability | null>(null);
  const [methodsFailed, setMethodsFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const requestSequence = useRef(0);
  const inspect = useCallback(async (): Promise<OwnerSessionState> => {
    const sequence = ++requestSequence.current;
    setAccess('checking');
    setMessage('');
    const result = await checkOwnerSession();
    if (sequence !== requestSequence.current) return result;
    setMethods(null);
    setMethodsFailed(false);
    setAccess(result);
    if (result === 'unauthorized' || (result === 'owner' && route === 'identity')) {
      try {
        const availability = await fetchAuthMethodAvailability((url, init) =>
          fetch(url, {
            ...init,
            redirect: 'error',
            signal: AbortSignal.timeout(5_000),
          }),
        );
        if (sequence === requestSequence.current) setMethods(availability);
      } catch {
        if (sequence === requestSequence.current) setMethodsFailed(true);
      }
    }
    return result;
  }, [route]);

  useEffect(() => {
    if (route === 'setup' || route === 'not-found') return;
    void inspect();
    return () => {
      requestSequence.current += 1;
    };
  }, [inspect, route]);

  async function signInWithPasskey(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await authClient.signIn.passkey();
      if (hasAuthError(result)) throw new Error('Passkeyでサインインできませんでした。');
      const status = await inspect();
      if (status === 'forbidden') setMessage('このアカウントには管理コンソールの権限がありません。');
      else if (status === 'unavailable') setMessage('認証状態を確認できません。接続を確認して再試行してください。');
      else if (status === 'unauthorized') setMessage('サインインを確認できません。もう一度お試しください。');
    } catch {
      setMessage('Passkeyでサインインできませんでした。キャンセルした場合は、そのまま再試行できます。');
    } finally {
      setBusy(false);
    }
  }

  async function signInWithProvider(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const callbackURL = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const result = await authClient.signIn.social({ provider: 'workspace-oidc', callbackURL });
      if (hasAuthError(result)) throw new Error('IDプロバイダーでのサインインを開始できませんでした。');
      const status = await inspect();
      if (status === 'forbidden') setMessage('このアカウントには管理コンソールの権限がありません。');
      else if (status === 'unavailable') setMessage('認証状態を確認できません。接続を確認して再試行してください。');
    } catch {
      setMessage('IDプロバイダーでのサインインを開始できませんでした。再試行してください。');
    } finally {
      setBusy(false);
    }
  }

  function returnToAuthoring(): void {
    try {
      const target = consumeConsoleReturnLocation(window.location.search, window.sessionStorage);
      window.location.assign(target);
    } catch {
      setMessage('執筆画面への戻り先を確認できませんでした。ブラウザーの戻る操作をお試しください。');
    }
  }

  if (route === 'setup')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <header className={styles.masthead}>
            <a className={styles.brand} href="/desktop/" aria-label="Codexiaへ戻る">
              Codexia
              <span className={styles.brandMark} aria-hidden="true">
                .
              </span>
            </a>
            <Button tone="quiet" type="button" className={styles.returnButton} onClick={returnToAuthoring}>
              執筆画面へ戻る
            </Button>
          </header>
          <ConsoleSetup consoleUrl={consoleHref('/console')} headingId={`${uniqueElementId}-console-title`} />
        </div>
      </main>
    );

  if (route === 'not-found')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <header className={styles.masthead}>
            <a className={styles.brand} href="/desktop/">
              Codexia
              <span className={styles.brandMark} aria-hidden="true">
                .
              </span>
            </a>
          </header>
          <section className={styles.panel}>
            <p className={styles.eyebrow}>404</p>
            <h1 id={`${uniqueElementId}-console-title`} className={styles.heading}>
              {routeTitle(route)}
            </h1>
            <p role="status" className={styles.lead}>
              指定された管理画面はありません。
            </p>
            <a className={`codexia-console__link ${styles.link}`} href={consoleHref('/console')}>
              コンソールへ戻る
            </a>
          </section>
        </div>
      </main>
    );

  if (access === 'checking')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <header className={styles.masthead}>
            <a className={styles.brand} href="/desktop/">
              Codexia
              <span className={styles.brandMark} aria-hidden="true">
                .
              </span>
            </a>
          </header>
          <section className={styles.panel}>
            <p className={styles.eyebrow}>OWNER-SESSION</p>
            <h1 id={`${uniqueElementId}-console-title`} className={styles.heading}>
              管理コンソール
            </h1>
            <p role="status" aria-live="polite" className={styles.lead}>
              所有者の認証状態を確認しています。
            </p>
          </section>
        </div>
      </main>
    );

  if (access === 'unavailable')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <header className={styles.masthead}>
            <a className={styles.brand} href="/desktop/">
              Codexia
              <span className={styles.brandMark} aria-hidden="true">
                .
              </span>
            </a>
            <Button tone="quiet" type="button" className={styles.returnButton} onClick={returnToAuthoring}>
              執筆画面へ戻る
            </Button>
          </header>
          <section className={styles.panel}>
            <p className={styles.eyebrow}>接続を確認</p>
            <h1 id={`${uniqueElementId}-console-title`} className={styles.heading}>
              管理コンソールを利用できません
            </h1>
            <p role="alert" className={styles.lead}>
              所有者セッションを確認できません。APIの接続状態を確認して、もう一度お試しください。
            </p>
            <div className={styles.actions}>
              <Button type="button" disabled={busy} onClick={() => void inspect()}>
                再試行
              </Button>
              <Button tone="quiet" type="button" onClick={returnToAuthoring}>
                執筆画面へ戻る
              </Button>
            </div>
          </section>
        </div>
      </main>
    );

  if (access === 'unauthorized')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <header className={styles.masthead}>
            <a className={styles.brand} href="/desktop/">
              Codexia
              <span className={styles.brandMark} aria-hidden="true">
                .
              </span>
            </a>
            <Button tone="quiet" type="button" className={styles.returnButton} onClick={returnToAuthoring}>
              執筆画面へ戻る
            </Button>
          </header>
          <section className={styles.signIn} aria-labelledby={`${uniqueElementId}-console-title`}>
            <p className={styles.eyebrow}>OWNER-SESSION</p>
            <h1 id={`${uniqueElementId}-console-title`} className={styles.heading}>
              所有者としてサインイン
            </h1>
            <p className={styles.lead}>
              管理画面へ入るには、登録済みのBetter Authセッションを確認します。作品用APIトークンは管理権限として使いません。
            </p>
            {Boolean(message) && (
              <p className={styles.alert} role="alert">
                {message}
              </p>
            )}
            {methodsFailed ? (
              <>
                <p role="alert" className={styles.lead}>
                  サインイン方法を読み込めません。APIの接続を確認してください。
                </p>
                <div className={styles.actionRow}>
                  <Button type="button" disabled={busy} onClick={() => void inspect()}>
                    再試行
                  </Button>
                </div>
              </>
            ) : methods ? (
              <div className={styles.actions}>
                {Boolean(methods.passkey) && (
                  <Button type="button" disabled={busy} onClick={() => void signInWithPasskey()}>
                    {busy ? '認証を確認しています…' : 'Passkeyでサインイン'}
                  </Button>
                )}
                {Boolean(methods.upstreamOidc) && (
                  <Button tone="quiet" type="button" disabled={busy} onClick={() => void signInWithProvider()}>
                    IDプロバイダーでサインイン
                  </Button>
                )}
              </div>
            ) : (
              <p role="status" className={styles.lead}>
                サインイン方法を確認しています。
              </p>
            )}
          </section>
        </div>
      </main>
    );

  if (access === 'forbidden')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <header className={styles.masthead}>
            <a className={styles.brand} href="/desktop/">
              Codexia
              <span className={styles.brandMark} aria-hidden="true">
                .
              </span>
            </a>
            <Button tone="quiet" type="button" className={styles.returnButton} onClick={returnToAuthoring}>
              執筆画面へ戻る
            </Button>
          </header>
          <section className={styles.panel}>
            <p className={styles.eyebrow}>403 · FORBIDDEN</p>
            <h1 id={`${uniqueElementId}-console-title`} className={styles.heading}>
              管理権限がありません
            </h1>
            <p role="alert" className={styles.lead}>
              このセッションは管理コンソールの所有者として確認されませんでした。管理情報は表示していません。
            </p>
            <div className={styles.actionRow}>
              <Button tone="quiet" type="button" onClick={returnToAuthoring}>
                執筆画面へ戻る
              </Button>
            </div>
          </section>
        </div>
      </main>
    );

  return (
    <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
      <div className={styles.wrap}>
        <header className={styles.masthead}>
          <a className={styles.brand} href="/desktop/" aria-label="Codexiaへ戻る">
            Codexia
            <span className={styles.brandMark} aria-hidden="true">
              .
            </span>
          </a>
          <div className={styles.mastheadActions}>
            <span className={styles.session} role="status">
              所有者セッションを確認済み
            </span>
            <Button tone="quiet" type="button" className={styles.returnButton} onClick={returnToAuthoring}>
              執筆画面へ戻る
            </Button>
          </div>
        </header>
        <div className={styles.layout}>
          <aside className={styles.sidebar} aria-label="管理メニュー">
            <p className={styles.eyebrow}>OWNER CONSOLE</p>
            <nav className={styles.sidebarNav} aria-label="管理コンソール">
              <a className={styles.sidebarLink} href={consoleHref('/console')} aria-current={route === 'home' ? 'page' : undefined}>
                ホーム
              </a>
              {SECTIONS.map(section => (
                <a
                  className={styles.sidebarLink}
                  key={section.path}
                  href={consoleHref(section.path)}
                  aria-current={route === section.path.slice('/console/'.length) ? 'page' : undefined}
                >
                  {section.title}
                </a>
              ))}
            </nav>
            <p className={styles.sidebarNote}>本人の認証と設定を行います。VMや本番環境の操作は提供しません。</p>
          </aside>
          <section className={styles.content} aria-labelledby={`${uniqueElementId}-console-title`}>
            <p className={styles.eyebrow}>CODEXIA · OWNER-SESSION</p>
            <h1 id={`${uniqueElementId}-console-title`} className={styles.heading}>
              {routeTitle(route)}
            </h1>
            {Boolean(message) && (
              <p className={styles.alert} role="alert">
                {message}
              </p>
            )}
            {route === 'home' ? (
              <>
                <p className={styles.lead}>本人の認証・連携先・バックアップの設定を管理します。</p>
                <nav className={styles.cards} aria-label="設定項目">
                  {SECTIONS.map(section => (
                    <a className={styles.card} key={section.path} href={consoleHref(section.path)}>
                      <span className={styles.cardTitle}>{section.title}</span>
                      <span>{section.description}</span>
                      <span className={styles.cardAction} aria-hidden="true">
                        開く →
                      </span>
                    </a>
                  ))}
                </nav>
              </>
            ) : route === 'security' ? (
              <IdentityManagementPanel placement="console" />
            ) : route === 'identity' ? (
              <div className="identity-management">
                {methodsFailed ? (
                  <>
                    <p role="alert">外部IDプロバイダーの設定を確認できませんでした。</p>
                    <Button tone="quiet" type="button" onClick={() => void inspect()}>
                      再試行
                    </Button>
                  </>
                ) : methods ? (
                  <OwnerIdentityPanel oidcConfigured={methods.upstreamOidc} headingLevel={2} />
                ) : (
                  <p>外部IDプロバイダーの設定を確認しています。</p>
                )}
              </div>
            ) : (
              <BackupConsole href={consoleHref} onReauthenticate={() => void inspect()} />
            )}
            <div className={styles.authActions}>
              <Button type="button" disabled={busy} onClick={() => void inspect()}>
                セッションを再確認
              </Button>
              <Button tone="quiet" type="button" onClick={returnToAuthoring}>
                執筆画面へ戻る
              </Button>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
