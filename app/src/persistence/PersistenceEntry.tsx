import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api, type PersistenceStatus } from '../api';
import { ApiError } from '../api-error';
import { markApiSessionConfirmed } from '../api-transport';
import { authClient } from '../auth-client';
import { CONSOLE_NAVIGATION_REQUEST, consoleDestination } from '../console/console-navigation';
import { createConsoleReturnLocation } from '../console/console-return';
import { type AuthMethodAvailability, fetchAuthMethodAvailability, startOidcSignIn } from '../oauth-login';
import { type SessionPrincipal, SessionPrincipalContext } from '../session-access';
import { signInLabels } from '../sign-in-labels';
import { BrandMark } from '../ui/BrandMark';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { useRetryFocus } from '../ui/use-retry-focus';
import {
  createWorkspaceAuthoringCoordinator,
  receiveSessionInvalidation,
  type WorkspaceAuthoringCoordinator,
} from './authoring-composition';
import { DesktopRouter } from './DesktopRouter';
import { persistenceLabels } from './labels';
import {
  brand,
  entry,
  login,
  loginDetail,
  loginLink,
  loginText,
  loginTitle,
  navError,
  navErrorText,
  workspaceFrame,
} from './PersistenceEntry.css';

type EntryState = 'checking' | 'signed-out' | 'database' | 'failed';
type ObservedFailure = 'persistence-unavailable' | 'authority';

/** What the author is told when the entry check fails: the cause that was actually observed, never a guess. */
interface EntryFailure {
  title: string;
  message: string;
  /** The server's own wording, shown only as a secondary technical note. */
  detail?: string;
}

function describeFailure(observed: ObservedFailure | undefined, error: unknown): EntryFailure {
  const detail = error instanceof Error ? error.message : undefined;
  if (error instanceof ApiError && error.status === 403)
    return {
      title: 'アクセスが拒否されました',
      message: 'この環境へのアクセスが許可されませんでした。管理者にアクセス条件を確認してください。',
      detail: `HTTP 403 — ${error.message}`,
    };
  if (observed === 'authority')
    return {
      title: '原稿を編集する権限がありません',
      message: 'このアカウントには原稿の編集権限がありません。管理者に権限を確認してください。',
    };
  if (observed === 'persistence-unavailable' || (error instanceof ApiError && error.code === 'PERSISTENCE_UNAVAILABLE'))
    return {
      title: '保存先へ接続できません',
      message: '保存基盤が利用できません。接続を確認して再試行してください。',
      detail,
    };
  return { title: 'Codexiaサーバーへ接続できません', message: 'ネットワークまたはサーバーの状態を確認して、再試行してください。', detail };
}

export function PersistenceEntry() {
  const uniqueElementId = useId();
  const [state, setState] = useState<EntryState>('checking');
  const [authMethods, setAuthMethods] = useState<AuthMethodAvailability | null>(null);
  const [authMethodsFailed, setAuthMethodsFailed] = useState(false);
  const [authorScope, setAuthorScope] = useState('owner');
  const [principal, setPrincipal] = useState<SessionPrincipal>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState<EntryFailure | null>(null);
  const pageWasHiddenRef = useRef(false);
  const workspaceScopeRef = useRef<string | null>(null);
  const inspectSequenceRef = useRef(0);
  // The coordinator of the mounted author scope. It is the single place that protects the open manuscript.
  const coordinatorRef = useRef<WorkspaceAuthoringCoordinator | null>(null);
  const registerCoordinator = useCallback((coordinator: WorkspaceAuthoringCoordinator | null) => {
    coordinatorRef.current = coordinator;
  }, []);
  const [sessionBlocked, setSessionBlockedState] = useState(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  // Hiding the workspace takes the focus from the author. It goes back to where it was once the session is confirmed.
  const concealedFocusRef = useRef<HTMLElement | null>(null);
  // The one place a blocked session is decided: the coordinator stops writing and the view is hidden together.
  const setSessionBlocked = useCallback((blocked: boolean) => {
    const focused = document.activeElement;
    if (blocked && focused instanceof HTMLElement && workspaceRef.current?.contains(focused)) concealedFocusRef.current = focused;
    coordinatorRef.current?.setSessionBlocked(blocked);
    setSessionBlockedState(blocked);
  }, []);
  const reconfirmingRef = useRef(false);
  const [consoleNavigationError, setConsoleNavigationError] = useState('');
  const { heading, request: focusAfterRetry } = useRetryFocus(!busy);

  const inspect = useCallback(async () => {
    const sequence = ++inspectSequenceRef.current;
    reconfirmingRef.current = true;
    if (workspaceScopeRef.current !== null) setSessionBlocked(true);
    setBusy(true);
    setMessage('');
    let versionChecked = false;
    let observed: ObservedFailure | undefined;
    try {
      // The three checks are sent together; their answers are judged in this order.
      const [version, sessionRead, persistenceRead] = await Promise.allSettled([api.version(), api.session(), api.persistenceStatus()]);
      if (sequence !== inspectSequenceRef.current) return;
      if (version.status === 'rejected') throw version.reason;
      versionChecked = true;
      if (sessionRead.status === 'rejected') throw sessionRead.reason;
      if (persistenceRead.status === 'rejected') throw persistenceRead.reason;
      const session = sessionRead.value;
      const persistence: PersistenceStatus = persistenceRead.value;
      if (!persistence.available || persistence.provider !== 'postgres') {
        observed = 'persistence-unavailable';
        throw new Error('保存基盤が利用できません。');
      }
      if (!session.authorScope) {
        observed = 'authority';
        throw new Error('このアカウントには原稿編集権限がありません。');
      }
      if (sequence !== inspectSequenceRef.current) return;
      // Drafts, journals and resume positions are kept per person, so an additional user has their own scope.
      const scope = session.userId;
      if (workspaceScopeRef.current !== null && workspaceScopeRef.current !== scope)
        throw new Error('認証された作者が変わりました。現在の下書きを保護してから再読み込みしてください。');
      workspaceScopeRef.current = scope;
      markApiSessionConfirmed();
      setPrincipal(session.principal);
      setAuthorScope(scope);
      setSessionBlocked(false);
      setState('database');
    } catch (error) {
      if (sequence !== inspectSequenceRef.current) return;
      if (workspaceScopeRef.current !== null) {
        // Do not destroy the current editor or expose it to a different author.
        setSessionBlocked(true);
        setMessage(error instanceof Error ? error.message : '認証または保存基盤への接続を確認できませんでした。');
        return;
      }
      if (versionChecked && error instanceof ApiError && error.status === 401) {
        setState('signed-out');
      } else {
        setState('failed');
        setFailure(describeFailure(observed, error));
      }
    } finally {
      if (sequence === inspectSequenceRef.current) {
        setBusy(false);
        reconfirmingRef.current = false;
      }
    }
  }, [setSessionBlocked]);

  // A passive effect: the manuscript below has become editable, and so focusable, by the time this runs.
  useEffect(() => {
    if (sessionBlocked) return;
    const concealed = concealedFocusRef.current;
    concealedFocusRef.current = null;
    if (concealed?.isConnected && document.activeElement === document.body) concealed.focus({ preventScroll: true });
  }, [sessionBlocked]);

  useEffect(() => {
    void inspect();
    const hide = () => {
      pageWasHiddenRef.current = true;
    };
    const resume = (event: PageTransitionEvent) => {
      if (!pageWasHiddenRef.current && !event.persisted) return;
      pageWasHiddenRef.current = false;
      void inspect();
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', resume);
    return () => {
      inspectSequenceRef.current += 1;
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', resume);
    };
  }, [inspect]);

  useEffect(() => {
    if (state !== 'signed-out' && !sessionBlocked) return;
    let active = true;
    setAuthMethods(null);
    setAuthMethodsFailed(false);
    void fetchAuthMethodAvailability()
      .then(methods => {
        if (active) setAuthMethods(methods);
      })
      .catch(() => {
        if (active) setAuthMethodsFailed(true);
      });
    return () => {
      active = false;
    };
  }, [state, sessionBlocked]);

  // Authentication loss observed by the typed API transport reaches the coordinator through this one receiver.
  useEffect(
    () =>
      receiveSessionInvalidation({
        coordinator: () => coordinatorRef.current,
        reconfirming: () => reconfirmingRef.current,
        block: () => setSessionBlocked(true),
        reconfirm: () => void inspect(),
      }),
    [inspect, setSessionBlocked],
  );

  const protectBeforeAuthTransition = useCallback(async (action: string): Promise<boolean> => {
    if (workspaceScopeRef.current === null) return true;
    try {
      if (coordinatorRef.current && (await coordinatorRef.current.protectTransition()).allowed) return true;
    } catch {
      // An unavailable local journal must never permit an auth transition.
    }
    setMessage(`入力を保護できないため${action}を停止しました。接続と保存状態を確認してください。`);
    return false;
  }, []);

  useEffect(() => {
    const requestNavigation = (event: Event) => {
      const destination = consoleDestination(event);
      setConsoleNavigationError('');
      void (async () => {
        if (!(await protectBeforeAuthTransition('管理コンソールへの移動'))) {
          setConsoleNavigationError('入力を保護できないため管理コンソールへの移動を停止しました。接続と保存状態を確認してください。');
          return;
        }
        try {
          const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
          window.location.assign(createConsoleReturnLocation(currentPath, window.sessionStorage, undefined, destination));
        } catch {
          setConsoleNavigationError('下書きは保護しましたが、戻り先を保存できないためコンソールへの移動を停止しました。');
        }
      })();
    };
    window.addEventListener(CONSOLE_NAVIGATION_REQUEST, requestNavigation);
    return () => window.removeEventListener(CONSOLE_NAVIGATION_REQUEST, requestNavigation);
  }, [protectBeforeAuthTransition]);

  async function startSignIn(method: 'passkey' | 'oidc'): Promise<void> {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (!(await protectBeforeAuthTransition('サインイン'))) {
        setBusy(false);
        return;
      }
      if (method === 'passkey') {
        const result = await authClient.signIn.passkey();
        if (result && typeof result === 'object' && 'error' in result && result.error) {
          throw new Error('パスキーでサインインできませんでした。');
        }
        await inspect();
      } else {
        const callbackURL = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        const result = await startOidcSignIn(authClient, callbackURL);
        if (result && typeof result === 'object' && 'error' in result && result.error) {
          throw new Error('IDプロバイダーでのサインインを開始できませんでした。');
        }
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'サインインを開始できませんでした。');
      setBusy(false);
    }
  }

  async function signOutOwnerSession(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (!(await protectBeforeAuthTransition('ログアウト'))) return;
      reconfirmingRef.current = true;
      setSessionBlocked(true);
      const result = await authClient.signOut();
      if (result.error) throw new Error('サーバー側セッションの終了を確認できませんでした。');
      workspaceScopeRef.current = null;
      setSessionBlocked(false);
      setState('signed-out');
    } catch (error) {
      setMessage(`サーバー側セッションを終了できませんでした。${error instanceof Error ? ` ${error.message}` : ''}`);
    } finally {
      reconfirmingRef.current = false;
      setBusy(false);
    }
  }

  if (state === 'database')
    return (
      <>
        <div
          ref={workspaceRef}
          inert={sessionBlocked}
          hidden={sessionBlocked}
          className={workspaceFrame[sessionBlocked ? 'blocked' : 'open']}
        >
          <SessionPrincipalContext.Provider value={principal}>
            <AuthoringScope
              key={authorScope}
              authorScope={authorScope}
              sessionBlocked={sessionBlocked}
              registerCoordinator={registerCoordinator}
              onSignOut={() => void signOutOwnerSession()}
            />
          </SessionPrincipalContext.Provider>
        </div>
        {Boolean(consoleNavigationError) && (
          <div className={navError} role="alert">
            <p className={navErrorText}>{consoleNavigationError}</p>
            <CommandButton
              command="ENTRY-01.A"
              action="dismiss-navigation-error"
              tone="quiet"
              onRequest={() => setConsoleNavigationError('')}
            >
              閉じる
            </CommandButton>
          </div>
        )}
        {Boolean(sessionBlocked) && (
          <main className={entry}>
            <section className={login} aria-labelledby={`${uniqueElementId}-pg-recheck-title`}>
              <h1 className={loginTitle} id={`${uniqueElementId}-pg-recheck-title`}>
                {persistenceLabels.recheckSession}
              </h1>
              <p className={loginText} role="alert">
                {message}
              </p>
              <p className={loginText}>編集中の原稿は現在の画面に保持しています。認証と接続を確認するまで編集を停止します。</p>
              <CommandButton command="ENTRY-01.A" action="reconfirm-session" disabled={busy} onRequest={() => inspect()}>
                再試行
              </CommandButton>
              <Button type="button" disabled={busy} onClick={() => void startSignIn('passkey')}>
                パスキーで再認証
              </Button>
              {Boolean(authMethods?.oidc) && (
                <Button type="button" tone="outline" disabled={busy} onClick={() => void startSignIn('oidc')}>
                  IDプロバイダーで再認証
                </Button>
              )}
              <Button type="button" tone="outline" disabled={busy} onClick={() => void signOutOwnerSession()}>
                ログアウトを再試行
              </Button>
              <CommandButton
                command="ENTRY-01.A"
                action="protected-reload"
                tone="outline"
                disabled={busy}
                onRequest={async () => {
                  if (!coordinatorRef.current || !(await coordinatorRef.current.protectTransition()).allowed) {
                    setMessage('入力を保護できないため再読み込みを停止しました。接続を再確認してください。');
                    return;
                  }
                  window.location.reload();
                }}
              >
                下書きを保護して再読み込み
              </CommandButton>
            </section>
          </main>
        )}
      </>
    );
  if (state === 'checking')
    return (
      <main className={entry}>
        <p role="status">保存基盤を確認しています。</p>
      </main>
    );
  if (state === 'failed')
    return (
      <main className={entry}>
        <section className={login} aria-labelledby={`${uniqueElementId}-pg-entry-title`}>
          <EntryBrand />
          <h1 className={loginTitle} id={`${uniqueElementId}-pg-entry-title`} ref={heading} tabIndex={-1}>
            {failure?.title}
          </h1>
          <p className={loginText} role="alert">
            {failure?.message}
          </p>
          {Boolean(failure?.detail) && <p className={loginDetail}>{failure?.detail}</p>}
          <CommandButton
            command="ENTRY-01.A"
            action="retry-entry"
            disabled={busy}
            onRequest={() => {
              focusAfterRetry();
              return inspect();
            }}
          >
            再試行
          </CommandButton>
          <CommandButton
            command="ENTRY-01.A"
            action="reload-page"
            tone="outline"
            disabled={busy}
            onRequest={() => window.location.reload()}
          >
            ページを再読み込み
          </CommandButton>
          <a className={loginLink} href="/">
            トップへ戻る
          </a>
        </section>
      </main>
    );
  return (
    <main className={entry}>
      <section className={login} aria-labelledby={`${uniqueElementId}-pg-sign-in-title`}>
        <EntryBrand />
        <h1 className={loginTitle} id={`${uniqueElementId}-pg-sign-in-title`} ref={heading} tabIndex={-1}>
          Codexiaへサインイン
        </h1>
        <p className={loginText}>パスキーまたは設定済みのIDプロバイダーでサインインします。</p>
        {Boolean(message) && (
          <p className={loginText} role="alert">
            {message}
          </p>
        )}
        {Boolean(authMethodsFailed) && (
          <p className={loginText} role="alert">
            サインイン方法を読み込めません。接続を確認して再試行してください。
          </p>
        )}
        {authMethods ? (
          <>
            <Button type="button" disabled={busy} onClick={() => void startSignIn('passkey')}>
              {busy ? '認証を開始しています…' : signInLabels.passkey}
            </Button>
            {Boolean(authMethods.oidc) && (
              <Button type="button" tone="outline" disabled={busy} onClick={() => void startSignIn('oidc')}>
                {signInLabels.identityProvider}
              </Button>
            )}
          </>
        ) : (
          !authMethodsFailed && (
            <p className={loginText} role="status">
              サインイン方法を確認しています。
            </p>
          )
        )}
        <a className={loginLink} href="/">
          トップへ戻る
        </a>
      </section>
    </main>
  );
}

/**
 * Composition Root for one author scope: creates the Authoring Coordinator when the scope mounts and disposes it with the scope.
 * A different author is a different scope and gets a new coordinator; the previous one is disposed first, so its
 * text, recovery records and in-flight results never reach the new author. Recovery data stays in the journal.
 */
function AuthoringScope({
  authorScope,
  sessionBlocked,
  registerCoordinator,
  onSignOut,
}: {
  authorScope: string;
  sessionBlocked: boolean;
  registerCoordinator: (coordinator: WorkspaceAuthoringCoordinator | null) => void;
  onSignOut: () => void;
}) {
  // The coordinator starts its actor, so it is created, registered and disposed in one effect: a render that is
  // discarded or repeated never leaves a running actor behind. The screens mount once it exists.
  const [coordinator, setCoordinator] = useState<WorkspaceAuthoringCoordinator | null>(null);
  useEffect(() => {
    const created = createWorkspaceAuthoringCoordinator(authorScope);
    setCoordinator(created);
    registerCoordinator(created);
    return () => {
      registerCoordinator(null);
      created.dispose();
      setCoordinator(null);
    };
  }, [authorScope, registerCoordinator]);
  if (!coordinator) return null;
  return <DesktopRouter coordinator={coordinator} sessionBlocked={sessionBlocked} onSignOut={onSignOut} />;
}

function EntryBrand() {
  return (
    <p className={brand}>
      <BrandMark />
      Codexia
    </p>
  );
}
