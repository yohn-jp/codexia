import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api, type PersistenceStatus } from '../api';
import { ApiError } from '../api-error';
import { markApiSessionConfirmed } from '../api-transport';
import { authClient } from '../auth-client';
import { CONSOLE_NAVIGATION_REQUEST } from '../console/console-navigation';
import { createConsoleReturnLocation } from '../console/console-return';
import { type AuthMethodAvailability, fetchAuthMethodAvailability } from '../oauth-login';
import { Button } from '../ui/Button';
import {
  createWorkspaceAuthoringCoordinator,
  receiveSessionInvalidation,
  type WorkspaceAuthoringCoordinator,
} from './authoring-composition';
import { entry, eyebrow, login, loginLink, loginText, loginTitle, navError, navErrorText, workspaceFrame } from './PersistenceEntry.css';
import { PersistenceWorkspace } from './PersistenceWorkspace';

type EntryState = 'checking' | 'signed-out' | 'database' | 'failed';

export function PersistenceEntry() {
  const uniqueElementId = useId();
  const [state, setState] = useState<EntryState>('checking');
  const [authMethods, setAuthMethods] = useState<AuthMethodAvailability | null>(null);
  const [authMethodsFailed, setAuthMethodsFailed] = useState(false);
  const [authorScope, setAuthorScope] = useState('owner');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pageWasHiddenRef = useRef(false);
  const workspaceScopeRef = useRef<string | null>(null);
  const inspectSequenceRef = useRef(0);
  // The coordinator of the mounted author scope. It is the single place that protects the open manuscript.
  const coordinatorRef = useRef<WorkspaceAuthoringCoordinator | null>(null);
  const registerCoordinator = useCallback((coordinator: WorkspaceAuthoringCoordinator | null) => {
    coordinatorRef.current = coordinator;
  }, []);
  const [sessionBlocked, setSessionBlockedState] = useState(false);
  // The one place a blocked session is decided: the coordinator stops writing and the view is hidden together.
  const setSessionBlocked = useCallback((blocked: boolean) => {
    coordinatorRef.current?.setSessionBlocked(blocked);
    setSessionBlockedState(blocked);
  }, []);
  const reconfirmingRef = useRef(false);
  const [consoleNavigationError, setConsoleNavigationError] = useState('');

  const inspect = useCallback(async () => {
    const sequence = ++inspectSequenceRef.current;
    reconfirmingRef.current = true;
    if (workspaceScopeRef.current !== null) setSessionBlocked(true);
    setBusy(true);
    setMessage('');
    let versionChecked = false;
    try {
      await api.version();
      if (sequence !== inspectSequenceRef.current) return;
      versionChecked = true;
      const session = await api.session();
      const persistence: PersistenceStatus = await api.persistenceStatus();
      if (!persistence.available || persistence.provider !== 'postgres') {
        throw new Error('PostgreSQL保存基盤が利用できません。');
      }
      if (!session.authorScope || !session.ownerId) {
        throw new Error('このアカウントには原稿編集権限がありません。');
      }
      if (sequence !== inspectSequenceRef.current) return;
      const scope = session.ownerId;
      if (workspaceScopeRef.current !== null && workspaceScopeRef.current !== scope)
        throw new Error('認証された作者が変わりました。現在の下書きを保護してから再読み込みしてください。');
      workspaceScopeRef.current = scope;
      markApiSessionConfirmed();
      setAuthorScope(scope);
      setSessionBlocked(false);
      setState('database');
    } catch (error) {
      if (sequence !== inspectSequenceRef.current) return;
      if (workspaceScopeRef.current !== null) {
        // Do not destroy the current editor or expose it to a different author.
        setSessionBlocked(true);
        setMessage(error instanceof Error ? error.message : '認証またはPostgreSQL接続を確認できませんでした。');
        return;
      }
      if (versionChecked && error instanceof ApiError && error.status === 401) {
        setState('signed-out');
      } else {
        setState('failed');
        setMessage(error instanceof Error ? error.message : 'Codexia APIに接続できませんでした。');
      }
    } finally {
      if (sequence === inspectSequenceRef.current) {
        setBusy(false);
        reconfirmingRef.current = false;
      }
    }
  }, [setSessionBlocked]);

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
    const requestNavigation = () => {
      setConsoleNavigationError('');
      void (async () => {
        if (!(await protectBeforeAuthTransition('管理コンソールへの移動'))) {
          setConsoleNavigationError('入力を保護できないため管理コンソールへの移動を停止しました。接続と保存状態を確認してください。');
          return;
        }
        try {
          const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
          window.location.assign(createConsoleReturnLocation(currentPath, window.sessionStorage));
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
          throw new Error('Passkeyでサインインできませんでした。');
        }
        await inspect();
      } else {
        const callbackURL = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        const result = await authClient.signIn.social({ provider: 'workspace-oidc', callbackURL });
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
        <div inert={sessionBlocked} hidden={sessionBlocked} className={workspaceFrame[sessionBlocked ? 'blocked' : 'open']}>
          <AuthoringScope
            key={authorScope}
            authorScope={authorScope}
            sessionBlocked={sessionBlocked}
            registerCoordinator={registerCoordinator}
            onSignOut={() => void signOutOwnerSession()}
          />
        </div>
        {Boolean(consoleNavigationError) && (
          <div className={navError} role="alert">
            <p className={navErrorText}>{consoleNavigationError}</p>
            <Button type="button" tone="quiet" onClick={() => setConsoleNavigationError('')}>
              閉じる
            </Button>
          </div>
        )}
        {Boolean(sessionBlocked) && (
          <main className={entry}>
            <section className={login} aria-labelledby={`${uniqueElementId}-pg-recheck-title`}>
              <h1 className={loginTitle} id={`${uniqueElementId}-pg-recheck-title`}>
                認証・接続を再確認してください
              </h1>
              <p className={loginText} role="alert">
                {message}
              </p>
              <p className={loginText}>編集中の原稿は現在の画面に保持しています。認証と接続を確認するまで編集を停止します。</p>
              <button type="button" disabled={busy} onClick={() => void inspect()}>
                再試行
              </button>
              <button type="button" disabled={busy} onClick={() => void startSignIn('passkey')}>
                Passkeyで再認証
              </button>
              {Boolean(authMethods?.upstreamOidc) && (
                <button type="button" disabled={busy} onClick={() => void startSignIn('oidc')}>
                  IDプロバイダーで再認証
                </button>
              )}
              <button type="button" disabled={busy} onClick={() => void signOutOwnerSession()}>
                ログアウトを再試行
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void (async () => {
                    if (!coordinatorRef.current || !(await coordinatorRef.current.protectTransition()).allowed) {
                      setMessage('入力を保護できないため再読み込みを停止しました。接続を再確認してください。');
                      return;
                    }
                    window.location.reload();
                  })()
                }
              >
                下書きを保護して再読み込み
              </button>
            </section>
          </main>
        )}
      </>
    );
  if (state === 'checking')
    return (
      <main className={entry}>
        <p role="status">PostgreSQL保存基盤を確認しています。</p>
      </main>
    );
  if (state === 'failed')
    return (
      <main className={entry}>
        <section className={login} aria-labelledby={`${uniqueElementId}-pg-entry-title`}>
          <p className={eyebrow}>Codexia</p>
          <h1 className={loginTitle} id={`${uniqueElementId}-pg-entry-title`}>
            PostgreSQLへ接続できません
          </h1>
          <p className={loginText} role="alert">
            {message}
          </p>
          <button type="button" disabled={busy} onClick={() => void inspect()}>
            再試行
          </button>
          <button type="button" disabled={busy} onClick={() => window.location.reload()}>
            ページを再読み込み
          </button>
          <a className={loginLink} href="/">
            画面選択へ戻る
          </a>
        </section>
      </main>
    );
  return (
    <main className={entry}>
      <section className={login} aria-labelledby={`${uniqueElementId}-pg-sign-in-title`}>
        <p className={eyebrow}>Codexia</p>
        <h1 className={loginTitle} id={`${uniqueElementId}-pg-sign-in-title`}>
          Codexiaへサインイン
        </h1>
        <p className={loginText}>Passkeyまたは設定済みのIDプロバイダーでサインインします。</p>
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
            <button type="button" disabled={busy} onClick={() => void startSignIn('passkey')}>
              {busy ? '認証を開始しています…' : 'Passkeyでサインイン'}
            </button>
            {Boolean(authMethods.upstreamOidc) && (
              <button type="button" disabled={busy} onClick={() => void startSignIn('oidc')}>
                IDプロバイダーでサインイン
              </button>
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
          画面選択へ戻る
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
  // discarded or repeated never leaves a running actor behind. The workspace mounts once it exists.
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
  return <PersistenceWorkspace coordinator={coordinator} sessionBlocked={sessionBlocked} onSignOut={onSignOut} />;
}
