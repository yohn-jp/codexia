import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import edgeRedirects from '../../../edge/frontend/static/_redirects?raw';
import { authClient } from '../auth-client';
import { type AuthMethodAvailability, fetchAuthMethodAvailability, startOidcSignIn } from '../oauth-login';
import { IdentityManagementPanel } from '../settings/IdentityManagementPanel';
import { McpClientPanel } from '../settings/McpClientPanel';
import { MembersPanel } from '../settings/MembersPanel';
import { OwnerIdentityPanel } from '../settings/OwnerIdentityPanel';
import { OwnerOidcPanel } from '../settings/OwnerOidcPanel';
import { signInLabels } from '../sign-in-labels';
import { BrandMark } from '../ui/BrandMark';
import { Button } from '../ui/Button';
import { DesktopLink } from '../ui/DesktopLink';
import { StatusMessage } from '../ui/StatusMessage';
import { useCommand } from '../ui/use-command';
import { useRetryFocus } from '../ui/use-retry-focus';
import { BackupConsole } from './BackupConsole';
import { ConsoleHome } from './ConsoleHome';
import { ConsoleSetup } from './ConsoleSetup';
import * as styles from './console.css';
import { CONSOLE_RETURN_FALLBACK, consumeConsoleReturnLocation, resolveConsoleReturnLocation } from './console-return';
import { CONSOLE_SECTIONS } from './console-sections';
import { checkOwnerSession, type OwnerSessionState } from './console-session';
import { DriveConnectionPanel } from './DriveConnectionPanel';
import { consoleLabels } from './labels';

type ConsoleRoute = 'home' | 'setup' | 'security' | 'members' | 'identity' | 'mcp' | 'consents' | 'drive-sync' | 'backups' | 'not-found';
type ConsoleAccess = OwnerSessionState | 'checking';

// The console path set is defined once by the edge static redirects the app is served through.
const CONSOLE_PATHS = new Set(
  edgeRedirects
    .split('\n')
    .map(line => line.split(' ')[0] ?? '')
    .filter(path => path === '/console' || path.startsWith('/console/'))
    .map(path => path.replace(/\/$/u, '')),
);

const KNOWN_ROUTES = new Set<string>(['setup', ...CONSOLE_SECTIONS.map(section => section.path.split('/')[2] ?? '')]);

function routeFor(pathname: string): ConsoleRoute {
  const path = pathname.replace(/\/$/u, '') || '/console';
  if (!CONSOLE_PATHS.has(path)) return 'not-found';
  const segment = path.split('/')[2];
  if (segment === undefined) return 'home';
  // A path the edge serves but this app has no screen for must not fall through to another screen.
  return KNOWN_ROUTES.has(segment) ? (segment as ConsoleRoute) : 'not-found';
}

function routeTitle(route: ConsoleRoute): string {
  if (route === 'home') return consoleLabels.title;
  const section = CONSOLE_SECTIONS.find(candidate => candidate.path === `/console/${route}`);
  if (section) return section.title;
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

export function ConsoleEntry({ helpHref }: { helpHref: (article: string, returnTarget: string) => string }) {
  const uniqueElementId = useId();
  const route = routeFor(window.location.pathname);
  const [access, setAccess] = useState<ConsoleAccess>(route === 'setup' || route === 'not-found' ? 'unavailable' : 'checking');
  const [methods, setMethods] = useState<AuthMethodAvailability | null>(null);
  const [methodsFailed, setMethodsFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const requestSequence = useRef(0);
  const { heading, request: focusAfterRetry } = useRetryFocus(access !== 'checking');
  const inspect = useCallback(async (): Promise<OwnerSessionState> => {
    const sequence = ++requestSequence.current;
    setAccess('checking');
    setMessage('');
    const result = await checkOwnerSession();
    if (sequence !== requestSequence.current) return result;
    setMethods(null);
    setMethodsFailed(false);
    setAccess(result);
    if (result === 'unauthorized') {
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
  }, []);

  useEffect(() => {
    if (route === 'setup' || route === 'not-found') return;
    void inspect();
    return () => {
      requestSequence.current += 1;
    };
  }, [inspect, route]);

  // Both the Console action and the backup error recovery request the same owner session check.
  const retry = useCommand({
    id: 'CON-00.A',
    action: 'recheck-session',
    label: 'セッションを再確認',
    blocked: busy || access === 'checking' ? '現在は実行できません。' : null,
    request: async () => {
      focusAfterRetry();
      await inspect();
    },
  });

  async function signInWithPasskey(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await authClient.signIn.passkey();
      if (hasAuthError(result)) throw new Error('パスキーでサインインできませんでした。');
      const status = await inspect();
      if (status === 'forbidden') setMessage('このアカウントには管理コンソールの権限がありません。');
      else if (status === 'unavailable') setMessage('認証状態を確認できません。接続を確認して再試行してください。');
      else if (status === 'unauthorized') setMessage('サインインを確認できません。もう一度お試しください。');
    } catch {
      setMessage('パスキーでサインインできませんでした。キャンセルした場合は、そのまま再試行できます。');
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
      const result = await startOidcSignIn(authClient, callbackURL);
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

  if (route === 'setup')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <ConsoleMasthead />
          <ConsoleSetup consoleUrl={consoleHref('/console')} headingId={`${uniqueElementId}-console-title`} />
        </div>
      </main>
    );

  if (route === 'not-found')
    return (
      <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
        <div className={styles.wrap}>
          <ConsoleMasthead />
          <section className={styles.panel}>
            <h1 id={`${uniqueElementId}-console-title`} ref={heading} tabIndex={-1} className={styles.heading}>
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
          <ConsoleMasthead />
          <section className={styles.panel}>
            <h1 id={`${uniqueElementId}-console-title`} ref={heading} tabIndex={-1} className={styles.heading}>
              {consoleLabels.title}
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
          <ConsoleMasthead />
          <section className={styles.panel}>
            <h1 id={`${uniqueElementId}-console-title`} ref={heading} tabIndex={-1} className={styles.heading}>
              管理コンソールを利用できません
            </h1>
            <p role="alert" className={styles.lead}>
              所有者セッションを確認できません。APIの接続状態を確認して、もう一度お試しください。
            </p>
            <div className={styles.actions}>
              <Button type="button" disabled={busy} onClick={retry}>
                再試行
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
          <ConsoleMasthead />
          <section className={styles.signIn} aria-labelledby={`${uniqueElementId}-console-title`}>
            <h1 id={`${uniqueElementId}-console-title`} ref={heading} tabIndex={-1} className={styles.heading}>
              所有者としてサインイン
            </h1>
            <p className={styles.lead}>
              管理画面へ入るには、所有者のサインイン状態を確認します。作品用のAPIトークンは管理権限として使いません。
            </p>
            {Boolean(message) && (
              <StatusMessage tone="error" frame="notice" role="alert">
                {message}
              </StatusMessage>
            )}
            {methodsFailed ? (
              <>
                <p role="alert" className={styles.lead}>
                  サインイン方法を読み込めません。APIの接続を確認してください。
                </p>
                <div className={styles.actionRow}>
                  <Button type="button" disabled={busy} onClick={retry}>
                    再試行
                  </Button>
                </div>
              </>
            ) : methods ? (
              <div className={styles.actions}>
                {Boolean(methods.passkey) && (
                  <Button type="button" disabled={busy} onClick={() => void signInWithPasskey()}>
                    {busy ? '認証を確認しています…' : signInLabels.passkey}
                  </Button>
                )}
                {Boolean(methods.oidc) && (
                  <Button tone="quiet" type="button" disabled={busy} onClick={() => void signInWithProvider()}>
                    {signInLabels.identityProvider}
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
          <ConsoleMasthead />
          <section className={styles.panel}>
            <h1 id={`${uniqueElementId}-console-title`} ref={heading} tabIndex={-1} className={styles.heading}>
              管理権限がありません
            </h1>
            <p role="alert" className={styles.lead}>
              このセッションは管理コンソールの所有者として確認されませんでした。管理情報は表示していません。
            </p>
          </section>
        </div>
      </main>
    );

  return (
    <main className={styles.root} aria-labelledby={`${uniqueElementId}-console-title`}>
      <div className={styles.wrap}>
        <ConsoleMasthead ownerConfirmed />
        <div className={styles.layout}>
          <aside className={styles.sidebar} aria-label="管理メニュー">
            <nav className={styles.sidebarNav} aria-label={consoleLabels.title}>
              <a className={styles.sidebarLink} href={consoleHref('/console')} aria-current={route === 'home' ? 'page' : undefined}>
                ホーム
              </a>
              {CONSOLE_SECTIONS.map(section => (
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
          </aside>
          <section className={styles.content} aria-labelledby={`${uniqueElementId}-console-title`}>
            <h1 id={`${uniqueElementId}-console-title`} ref={heading} tabIndex={-1} className={styles.heading}>
              {routeTitle(route)}
            </h1>
            {Boolean(message) && (
              <StatusMessage tone="error" frame="notice" role="alert">
                {message}
              </StatusMessage>
            )}
            {route === 'home' ? (
              <ConsoleHome href={consoleHref} />
            ) : route === 'security' ? (
              <div className={styles.pageBody}>
                <IdentityManagementPanel placement="console" />
              </div>
            ) : route === 'members' ? (
              <div className={`identity-management ${styles.pageBody}`}>
                <MembersPanel identityHref={consoleHref('/console/identity')} />
              </div>
            ) : route === 'identity' ? (
              <div className={`identity-management ${styles.pageBody}`}>
                <section>
                  <h2>外部IDプロバイダー</h2>
                  <OwnerOidcPanel />
                </section>
              </div>
            ) : route === 'mcp' ? (
              <div className={`identity-management ${styles.pageBody}`}>
                <McpClientPanel
                  helpLink={
                    <ConsoleHelpLink href={helpHref('external-and-local-ai', consoleReturnTarget('preview'))}>
                      外部AIの利用ガイド
                    </ConsoleHelpLink>
                  }
                />
              </div>
            ) : route === 'consents' ? (
              <div className={`identity-management ${styles.pageBody}`}>
                <OwnerIdentityPanel headingLevel={2} showOidc={false} />
              </div>
            ) : route === 'drive-sync' ? (
              <DriveConnectionPanel />
            ) : (
              <BackupConsole
                href={consoleHref}
                onReauthenticate={retry}
                helpLink={
                  <ConsoleHelpLink href={helpHref('save-and-recovery', consoleReturnTarget('preview'))}>
                    保存・復旧の利用ガイド
                  </ConsoleHelpLink>
                }
              />
            )}
            <div className={styles.authActions}>
              <Button type="button" tone="outline" disabled={busy} onClick={retry}>
                セッションを再確認
              </Button>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}

function consoleReturnTarget(action: 'preview' | 'consume'): string {
  try {
    const search = window.location.search;
    const storage = window.sessionStorage;
    return action === 'consume' ? consumeConsoleReturnLocation(search, storage) : resolveConsoleReturnLocation(search, storage).target;
  } catch {
    return CONSOLE_RETURN_FALLBACK;
  }
}

function ConsoleHelpLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <DesktopLink
      className={styles.link}
      href={href}
      onNavigate={path => {
        consoleReturnTarget('consume');
        window.location.assign(path);
      }}
    >
      {children}
    </DesktopLink>
  );
}

function ConsoleMasthead({ ownerConfirmed = false }: { ownerConfirmed?: boolean }) {
  const [returnError, setReturnError] = useState(false);

  // The brand link and the button are two entries of the one return operation.
  const returnToAuthoring = useCommand({
    id: 'CON-00.A',
    action: 'return-to-authoring',
    label: '執筆画面へ戻る',
    request: () => {
      try {
        window.location.assign(consoleReturnTarget('consume'));
      } catch {
        setReturnError(true);
      }
    },
  });

  return (
    <>
      <header className={styles.masthead}>
        <a
          className={styles.brand}
          href={consoleReturnTarget('preview')}
          aria-label="Codexiaへ戻る"
          onClick={event => {
            // Native modified clicks do not consume a one-tab handoff.
            if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            event.preventDefault();
            returnToAuthoring();
          }}
        >
          <BrandMark />
          <span>
            Codexia
            <span className={styles.brandMark} aria-hidden="true">
              .
            </span>
          </span>
        </a>
        <div className={styles.mastheadActions}>
          {Boolean(ownerConfirmed) && (
            <span className={styles.session} role="status">
              本人認証済み
            </span>
          )}
          <Button tone="quiet" type="button" className={styles.returnButton} onClick={returnToAuthoring}>
            執筆画面へ戻る
          </Button>
        </div>
      </header>
      {Boolean(returnError) && (
        <StatusMessage tone="error" frame="notice" role="alert">
          執筆画面へ移動できませんでした。ブラウザーの戻る操作をお試しください。
        </StatusMessage>
      )}
    </>
  );
}
