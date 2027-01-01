import { useActorRef, useSelector } from '@xstate/react';
import { type FormEvent, type Ref, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { fetchAuthMethodAvailability } from '../oauth-login';
import { Button } from '../ui/Button';
import type { CommandCandidate } from '../ui/command-contract';
import { formatDateTime } from '../ui/date-time';
import { TextInput } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './identity-management.css';
import * as ownerAuth from './owner-auth-client';
import { type BetterAuthSession, classifyAuthFailure, type PasskeyRecord } from './owner-auth-client';
import { createOwnerPasskeyReauthMachine } from './owner-passkey-reauth-machine';
import { outcomeWasUnconfirmed } from './owner-security-client';

type OwnerAccess =
  | { status: 'checking' }
  | { status: 'hidden' }
  | { status: 'unavailable'; reason: 'client' | 'session' }
  | { status: 'ready'; currentSessionToken: string };

function securityErrorMessage(error: unknown, fallback: string): string {
  switch (classifyAuthFailure(error)) {
    case 'reauth-required':
      return '認証の有効期限が切れているか、再認証が必要です。サインインし直してから再試行してください。';
    case 'last-passkey':
      return '最後のパスキーは削除できません。別のパスキーを追加してから再試行してください。';
    case 'cancelled':
      return 'パスキー登録はキャンセルされました。必要な場合はもう一度お試しください。';
    case 'already-registered':
      return 'この認証器には登録済みのパスキーがあります。既存の一覧を確認してください。';
    case 'insecure-context':
      return 'この接続ではパスキーを登録できません。安全な接続を確認してから再試行してください。';
    default:
      return fallback;
  }
}

async function mutationErrorMessage(error: unknown, fallback: string, reload: () => Promise<boolean>): Promise<string> {
  if (!outcomeWasUnconfirmed(error)) return securityErrorMessage(error, fallback);
  const refreshed = await reload();
  return refreshed
    ? '操作の応答を確認できませんでした。再取得した一覧で状態を確認してください。'
    : '操作の応答を確認できず、一覧も取得できませんでした。再試行する前にページを再読み込みしてください。';
}

function supportsPasskeyRegistration(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    'PublicKeyCredential' in window &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials) &&
    typeof navigator.credentials.create === 'function'
  );
}

async function isPasskeyAuthRuntimeAvailable(): Promise<boolean> {
  try {
    await fetchAuthMethodAvailability(fetch, AbortSignal.timeout(5_000));
    return true;
  } catch {
    return false;
  }
}

/** What the workspace needs to offer the dialog from command search. Nothing inside the dialog is exposed. */
export interface SecurityDialogHandle {
  available(): boolean;
  open(): boolean;
}

export function IdentityManagementPanel({
  placement,
  handle,
  command,
}: {
  placement: 'desktop' | 'console';
  handle?: Ref<SecurityDialogHandle>;
  /** The workspace's candidate for opening the dialog; the button requests it like command search does. */
  command?: () => CommandCandidate;
}) {
  const [access, setAccess] = useState<OwnerAccess>({ status: 'checking' });
  const [dialogOpen, setDialogOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [passkeys, setPasskeys] = useState<PasskeyRecord[]>([]);
  const [sessions, setSessions] = useState<BetterAuthSession[]>([]);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [capabilityLoading, setCapabilityLoading] = useState(true);
  const [newPasskeyName, setNewPasskeyName] = useState('');
  const [addingPasskey, setAddingPasskey] = useState(false);
  const [busyPasskeyId, setBusyPasskeyId] = useState<string | null>(null);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [revokingOtherSessions, setRevokingOtherSessions] = useState(false);
  const [confirmingOtherSessions, setConfirmingOtherSessions] = useState(false);
  const [passkeyError, setPasskeyError] = useState('');
  const [passkeyMessage, setPasskeyMessage] = useState('');
  const [sessionError, setSessionError] = useState('');
  const [sessionMessage, setSessionMessage] = useState('');
  const panelId = useId();
  const accessRef = useRef(access);
  useEffect(() => {
    accessRef.current = access;
  }, [access]);
  const reauthMachine = useMemo(
    () =>
      createOwnerPasskeyReauthMachine(async () => {
        const previousToken = accessRef.current.status === 'ready' ? accessRef.current.currentSessionToken : null;
        if (!previousToken) throw new Error('OWNER_SESSION_REQUIRED');
        try {
          const signedInToken = await ownerAuth.signInWithPasskey();
          const token = await ownerAuth.currentOwnerSessionToken();
          if (!token || token === previousToken || token !== signedInToken) {
            throw new TypeError('Better Auth did not confirm the new owner session');
          }
          setAccess(current => (current.status === 'ready' ? { ...current, currentSessionToken: token } : current));
        } catch (error) {
          const token = await ownerAuth.currentOwnerSessionToken().catch(() => null);
          if (!token) {
            setAccess({ status: 'unavailable', reason: 'session' });
          } else if (token !== previousToken) {
            setAccess(current => (current.status === 'ready' ? { ...current, currentSessionToken: token } : current));
            await loadSessions();
          }
          throw error;
        }
      }),
    [],
  );
  const reauthActor = useActorRef(reauthMachine);
  const reauthSnapshot = useSelector(reauthActor, snapshot => snapshot);
  const reauthenticating = reauthSnapshot.matches('authenticating');

  useEffect(() => {
    let active = true;
    void (async () => {
      // Check passkey capability before requesting the authenticated owner session.
      if (!(await isPasskeyAuthRuntimeAvailable())) {
        if (active) setAccess(placement === 'console' ? { status: 'unavailable', reason: 'client' } : { status: 'hidden' });
        return;
      }
      if (placement !== 'console') {
        try {
          const apiSession = await api.session();
          if (apiSession.authenticated !== true || apiSession.authorScope !== 'owner') {
            if (active) setAccess({ status: 'hidden' });
            return;
          }
        } catch {
          if (active) setAccess({ status: 'hidden' });
          return;
        }
      }
      try {
        const token = await ownerAuth.currentOwnerSessionToken();
        if (!token) {
          if (active) setAccess({ status: 'unavailable', reason: 'session' });
          return;
        }
        if (active) setAccess({ status: 'ready', currentSessionToken: token });
      } catch {
        if (active) setAccess({ status: 'unavailable', reason: 'session' });
      }
    })();
    return () => {
      active = false;
    };
  }, [placement]);

  const loadPasskeys = useCallback(async (): Promise<boolean> => {
    setPasskeyLoading(true);
    setPasskeyError('');
    try {
      setPasskeys(await ownerAuth.listPasskeys());
      return true;
    } catch (error) {
      setPasskeys([]);
      setPasskeyError(securityErrorMessage(error, 'パスキーの一覧を読み込めませんでした。再読み込みしてもう一度お試しください。'));
      return false;
    } finally {
      setPasskeyLoading(false);
    }
  }, []);

  const loadSessions = useCallback(async (): Promise<boolean> => {
    setSessionLoading(true);
    setSessionError('');
    try {
      setSessions(await ownerAuth.listSessions());
      return true;
    } catch (error) {
      setSessions([]);
      setSessionError(
        securityErrorMessage(error, 'セッションを読み込めませんでした。再認証が必要な場合は、サインインし直してから再試行してください。'),
      );
      return false;
    } finally {
      setSessionLoading(false);
    }
  }, []);

  useEffect(() => {
    if (reauthSnapshot.matches('success')) {
      void loadSessions();
      setPasskeyError('');
      setPasskeyMessage('パスキーで再認証しました。');
    } else if (reauthSnapshot.matches('cancelled') || reauthSnapshot.matches('failed')) {
      const cancelled = reauthSnapshot.matches('cancelled');
      setPasskeyError(
        cancelled
          ? 'パスキー認証の完了を確認できませんでした。認証状態を再確認してください。'
          : securityErrorMessage(reauthSnapshot.context.error, 'パスキーでの再認証を確認できませんでした。'),
      );
    }
  }, [loadSessions, reauthSnapshot]);

  const panelVisible = access.status === 'ready' && (placement !== 'desktop' || dialogOpen);
  useEffect(() => {
    if (!panelVisible) return;
    setCapabilityLoading(true);
    setPasskeySupported(supportsPasskeyRegistration());
    setCapabilityLoading(false);
    void loadPasskeys();
    void loadSessions();
  }, [panelVisible, loadPasskeys, loadSessions]);

  const addPasskey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAddingPasskey(true);
    setPasskeyError('');
    setPasskeyMessage('');
    try {
      await ownerAuth.addPasskey(newPasskeyName.trim());
      setNewPasskeyName('');
      const refreshed = await loadPasskeys();
      setPasskeyMessage(
        refreshed ? 'パスキーを追加しました。' : '追加は完了しましたが、一覧を更新できませんでした。ページを再読み込みしてください。',
      );
    } catch (error) {
      setPasskeyError(await mutationErrorMessage(error, 'パスキーを追加できませんでした。', loadPasskeys));
    } finally {
      setAddingPasskey(false);
    }
  };

  const renamePasskey = async (id: string, name: string): Promise<boolean> => {
    setBusyPasskeyId(id);
    setPasskeyError('');
    setPasskeyMessage('');
    try {
      await ownerAuth.renamePasskey(id, name);
      const refreshed = await loadPasskeys();
      setPasskeyMessage(
        refreshed
          ? 'パスキー名を変更しました。'
          : '名前の変更は完了しましたが、一覧を更新できませんでした。ページを再読み込みしてください。',
      );
      return true;
    } catch (error) {
      setPasskeyError(await mutationErrorMessage(error, 'パスキー名を変更できませんでした。', loadPasskeys));
      return false;
    } finally {
      setBusyPasskeyId(null);
    }
  };

  const deletePasskey = async (id: string): Promise<boolean> => {
    if (passkeys.length <= 1) {
      setPasskeyError('最後のパスキーは削除できません。別のパスキーを追加してから再試行してください。');
      return false;
    }
    setBusyPasskeyId(id);
    setPasskeyError('');
    setPasskeyMessage('');
    try {
      await ownerAuth.deletePasskey(id);
      const refreshed = await loadPasskeys();
      setPasskeyMessage(
        refreshed ? 'パスキーを削除しました。' : '削除は完了しましたが、一覧を更新できませんでした。ページを再読み込みしてください。',
      );
      return true;
    } catch (error) {
      setPasskeyError(await mutationErrorMessage(error, 'パスキーを削除できませんでした。', loadPasskeys));
      return false;
    } finally {
      setBusyPasskeyId(null);
    }
  };

  const revokeSession = async (session: BetterAuthSession): Promise<boolean> => {
    if (access.status !== 'ready' || session.token === access.currentSessionToken) return false;
    setBusySessionId(session.id);
    setSessionError('');
    setSessionMessage('');
    try {
      await ownerAuth.revokeSession(session.token);
      const refreshed = await loadSessions();
      setSessionMessage(
        refreshed
          ? 'セッションを終了しました。'
          : 'セッションは終了しましたが、一覧を更新できませんでした。ページを再読み込みしてください。',
      );
      return true;
    } catch (error) {
      setSessionError(await mutationErrorMessage(error, 'セッションを終了できませんでした。', loadSessions));
      return false;
    } finally {
      setBusySessionId(null);
    }
  };

  const revokeOtherSessions = async () => {
    setRevokingOtherSessions(true);
    setSessionError('');
    setSessionMessage('');
    try {
      await ownerAuth.revokeOtherSessions();
      const refreshed = await loadSessions();
      setConfirmingOtherSessions(false);
      setSessionMessage(
        refreshed
          ? '現在の端末以外のセッションを終了しました。'
          : '他のセッションは終了しましたが、一覧を更新できませんでした。ページを再読み込みしてください。',
      );
    } catch (error) {
      setSessionError(await mutationErrorMessage(error, '他のセッションを終了できませんでした。', loadSessions));
    } finally {
      setRevokingOtherSessions(false);
    }
  };

  const reauthenticateWithPasskey = async () => {
    if (access.status !== 'ready' || reauthenticating) return;
    setPasskeyError('');
    setPasskeyMessage('');
    reauthActor.send({ type: 'REAUTHENTICATE' });
  };

  const openDialog = () => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return false;
    dialog.showModal();
    setDialogOpen(true);
    return true;
  };
  useImperativeHandle(handle, () => ({ available: () => access.status === 'ready', open: openDialog }));

  if (access.status === 'hidden') return null;
  if (access.status === 'checking') return placement === 'console' ? <p role="status">認証状態を確認しています。</p> : null;
  if (access.status === 'unavailable') {
    const unavailableMessage =
      access.reason === 'session'
        ? '認証セッションを確認できません。サインインし直したあと、もう一度この画面を開いてください。'
        : '認証管理機能を利用できません。時間をおいてからページを再読み込みしてください。';
    return placement === 'desktop' ? (
      <p className={styles.unavailableInline} role="status">
        {unavailableMessage}
      </p>
    ) : (
      <section className={styles.unavailable} aria-labelledby={`${panelId}-unavailable`}>
        <h2 className={styles.heading({ level: 'h2' })} id={`${panelId}-unavailable`}>
          認証とセキュリティ
        </h2>
        <p className={styles.unavailableText}>{unavailableMessage}</p>
      </section>
    );
  }

  // Closing is refused while anything inside the modal is writing or re-authenticating.
  const busy = reauthenticating || addingPasskey || busyPasskeyId !== null || busySessionId !== null || revokingOtherSessions;
  const headingLevel = placement === 'console' ? 'h2' : 'h3';
  const SectionHeading = headingLevel;
  const currentSessionListed = sessions.some(session => session.token === access.currentSessionToken);
  const otherSessions = sessions.filter(session => session.token !== access.currentSessionToken);

  const content = (
    <div className={styles.content}>
      <section className={styles.section} aria-labelledby={`${panelId}-passkeys`}>
        <SectionHeading className={styles.heading({ level: headingLevel })} id={`${panelId}-passkeys`}>
          パスキー
        </SectionHeading>
        <p className={styles.intro}>追加・改名・削除には最近のサインインが必要です。</p>
        {passkeySupported && passkeys.length > 0 && (
          <Button
            tone="quiet"
            type="button"
            disabled={reauthenticating || addingPasskey || busyPasskeyId !== null || busySessionId !== null || revokingOtherSessions}
            onClick={() => void reauthenticateWithPasskey()}
          >
            {reauthenticating ? '再認証しています…' : 'パスキーで再認証'}
          </Button>
        )}
        <div className={styles.addForm}>
          <h4 className={styles.heading({ level: 'h4' })} id={`${panelId}-add-passkey-title`}>
            パスキーを追加
          </h4>
          {passkeySupported ? (
            <form
              className="identity-management__add-form-fields"
              aria-labelledby={`${panelId}-add-passkey-title`}
              onSubmit={event => void addPasskey(event)}
            >
              <label className={styles.fieldLabel} htmlFor={`${panelId}-new-passkey-name`}>
                名前（任意）
              </label>
              <div className={styles.formRow}>
                <TextInput
                  className={styles.formRowInput}
                  id={`${panelId}-new-passkey-name`}
                  name="passkeyName"
                  type="text"
                  autoComplete="off"
                  maxCodePoints={80}
                  placeholder="例：MacBook Pro、セキュリティキー"
                  disabled={reauthenticating || addingPasskey || busyPasskeyId !== null}
                  value={newPasskeyName}
                  onChange={event => setNewPasskeyName(event.target.value)}
                />
                <Button
                  tone="primary"
                  className={styles.formRowButton}
                  type="submit"
                  disabled={reauthenticating || addingPasskey || busyPasskeyId !== null || capabilityLoading}
                >
                  {addingPasskey ? '認証器を確認中…' : 'パスキーを追加'}
                </Button>
              </div>
            </form>
          ) : null}
          {capabilityLoading ? (
            <p className={styles.hint} role="status">
              このブラウザーの対応状況を確認しています。
            </p>
          ) : null}
          {!capabilityLoading && !passkeySupported ? (
            <p className={styles.hint}>パスキー登録には、安全な接続とWebAuthn対応ブラウザーが必要です。</p>
          ) : null}
        </div>
        {passkeyError ? (
          <StatusMessage tone="error" className={styles.errorBox} role="alert">
            {passkeyError}
          </StatusMessage>
        ) : null}
        {passkeyMessage ? (
          <StatusMessage tone="neutral" className={styles.messageBox} role="status">
            {passkeyMessage}
          </StatusMessage>
        ) : null}
        {passkeyLoading ? (
          <div className={styles.loading} role="status" aria-label="パスキーを読み込んでいます">
            <span aria-hidden="true" className={styles.skeletonBar} />
            <span aria-hidden="true" className={styles.skeletonBarShort} />
          </div>
        ) : passkeyError && passkeys.length === 0 ? null : passkeys.length === 0 ? (
          <p className={styles.empty}>登録済みのパスキーはありません。追加すると、次回からパスキーでサインインできます。</p>
        ) : (
          <ul className={styles.list} aria-label="登録済みのパスキー">
            {passkeys.map(passkey => (
              <PasskeyRow
                key={passkey.id}
                passkey={passkey}
                canDelete={passkeys.length > 1}
                disabled={reauthenticating || busyPasskeyId !== null || addingPasskey}
                busy={busyPasskeyId === passkey.id}
                onRename={renamePasskey}
                onDelete={deletePasskey}
              />
            ))}
          </ul>
        )}
      </section>

      <section className={styles.section} aria-labelledby={`${panelId}-sessions`}>
        <SectionHeading className={`${styles.heading({ level: headingLevel })} ${styles.sessionsHeading}`} id={`${panelId}-sessions`}>
          セッション
        </SectionHeading>
        {sessionError ? (
          <StatusMessage tone="error" className={styles.errorBox} role="alert">
            {sessionError}
          </StatusMessage>
        ) : null}
        {sessionMessage ? (
          <StatusMessage tone="neutral" className={styles.messageBox} role="status">
            {sessionMessage}
          </StatusMessage>
        ) : null}
        {sessionLoading ? (
          <div className={styles.loading} role="status" aria-label="セッションを読み込んでいます">
            <span aria-hidden="true" className={styles.skeletonBar} />
            <span aria-hidden="true" className={styles.skeletonBarShort} />
          </div>
        ) : sessionError && sessions.length === 0 ? null : sessions.length === 0 ? (
          <p className={styles.empty}>有効なセッションはありません。</p>
        ) : (
          <>
            {!currentSessionListed ? (
              <p className={styles.hint}>現在のセッションを判定できないため、個別の終了操作を無効にしています。</p>
            ) : null}
            {otherSessions.length > 0 &&
              (confirmingOtherSessions ? (
                // biome-ignore lint/a11y/useSemanticElements: This groups confirmation actions, not form fields.
                <div className={styles.inlineConfirm} role="group" aria-labelledby={`${panelId}-revoke-other`}>
                  <p className={styles.confirmText} id={`${panelId}-revoke-other`}>
                    現在のセッションを残して、ほかのセッションを終了しますか？
                  </p>
                  <div className={styles.actions}>
                    <Button
                      tone="quiet"
                      className={styles.actionButton}
                      type="button"
                      disabled={revokingOtherSessions}
                      onClick={() => setConfirmingOtherSessions(false)}
                    >
                      キャンセル
                    </Button>
                    <Button
                      tone="dangerOutline"
                      className={styles.actionButton}
                      type="button"
                      disabled={reauthenticating || revokingOtherSessions || busySessionId !== null}
                      onClick={() => void revokeOtherSessions()}
                    >
                      {revokingOtherSessions ? '終了しています…' : '他のセッションを終了する'}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  tone="quiet"
                  type="button"
                  disabled={reauthenticating || busySessionId !== null}
                  onClick={() => setConfirmingOtherSessions(true)}
                >
                  他のすべてのセッションを終了
                </Button>
              ))}
            <ul className={styles.list} aria-label="有効なセッション">
              {sessions.map(session => (
                <SessionRow
                  key={session.id}
                  session={session}
                  current={session.token === access.currentSessionToken}
                  currentSessionKnown={currentSessionListed}
                  disabled={reauthenticating || busySessionId !== null || revokingOtherSessions}
                  busy={busySessionId === session.id}
                  onRevoke={revokeSession}
                />
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );

  if (placement === 'console') return <div className={styles.root}>{content}</div>;

  return (
    <div className={styles.root}>
      <Button tone="chrome" size="dense" type="button" onClick={() => void (command ? command().request() : openDialog())}>
        認証・セキュリティ
      </Button>
      {/* Outside the account disclosure: a dialog inside a closed one is not rendered, and search opens it from elsewhere. */}
      {createPortal(
        <Modal
          ref={dialogRef}
          className={styles.dialog}
          size="settings"
          title="認証とセキュリティ"
          dismiss={busy ? 'none' : 'request'}
          onClose={() => setDialogOpen(false)}
          headerActions={
            <Button tone="quiet" type="button" autoFocus disabled={busy} onClick={() => dialogRef.current?.close()}>
              閉じる
            </Button>
          }
        >
          {content}
        </Modal>,
        document.body,
      )}
    </div>
  );
}

function PasskeyRow({
  passkey,
  canDelete,
  disabled,
  busy,
  onRename,
  onDelete,
}: {
  passkey: PasskeyRecord;
  canDelete: boolean;
  disabled: boolean;
  busy: boolean;
  onRename(id: string, name: string): Promise<boolean>;
  onDelete(id: string): Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [name, setName] = useState(passkey.name ?? '');
  const renameInputRef = useRef<HTMLInputElement>(null);
  const rowId = useId();
  const displayName = passkey.name?.trim() || '名前未設定のパスキー';
  const deviceLabel =
    passkey.deviceType === 'multiDevice'
      ? '複数端末で利用できる認証器'
      : passkey.deviceType === 'singleDevice'
        ? '単一デバイス型認証器'
        : '認証器の種類は不明';
  const backupLabel =
    passkey.backedUp === true ? 'バックアップ済み' : passkey.backedUp === false ? 'バックアップなし' : 'バックアップ状態は不明';

  const submitRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem('passkeyName');
    const nextName = name.trim();
    if (!nextName) {
      if (input instanceof HTMLInputElement) {
        input.setCustomValidity('名前を入力してください。');
        input.reportValidity();
      }
      return;
    }
    if (input instanceof HTMLInputElement) input.setCustomValidity('');
    if (await onRename(passkey.id, nextName)) setEditing(false);
  };

  const confirmDelete = async () => {
    if (!canDelete) return;
    if (await onDelete(passkey.id)) setConfirmingDelete(false);
  };

  useEffect(() => {
    if (!canDelete) setConfirmingDelete(false);
  }, [canDelete]);

  useEffect(() => {
    if (editing) renameInputRef.current?.focus();
  }, [editing]);

  return (
    <li className={styles.listItem}>
      <div className={styles.itemMain}>
        <h4 className={styles.heading({ level: 'h4' })}>{displayName}</h4>
        <p className={styles.meta}>
          {deviceLabel} · {backupLabel}
        </p>
        {passkey.createdAt ? <p className={styles.meta}>登録日：{formatDateTime(passkey.createdAt)}</p> : null}
      </div>
      {!editing && !confirmingDelete ? (
        <div className={styles.actions}>
          <Button
            tone="quiet"
            className={styles.actionButton}
            type="button"
            disabled={disabled}
            aria-label={`${displayName}の名前を変更`}
            onClick={() => setEditing(true)}
          >
            名前を変更
          </Button>
          <Button
            tone="dangerOutline"
            className={styles.actionButton}
            type="button"
            disabled={disabled || !canDelete}
            aria-label={`${displayName}を削除`}
            onClick={() => setConfirmingDelete(true)}
          >
            削除
          </Button>
        </div>
      ) : null}
      {!canDelete && !editing && !confirmingDelete ? (
        <p className={styles.hint}>最後のパスキーは削除できません。別のパスキーを追加してから削除してください。</p>
      ) : null}
      {editing ? (
        <form
          className="identity-management__inline-form"
          aria-labelledby={`${rowId}-rename-title`}
          onSubmit={event => void submitRename(event)}
        >
          <h5 className={styles.heading({ level: 'h5' })} id={`${rowId}-rename-title`}>
            パスキー名を変更
          </h5>
          <label className={styles.fieldLabel} htmlFor={`${rowId}-name`}>
            新しい名前
          </label>
          <TextInput
            ref={renameInputRef}
            id={`${rowId}-name`}
            name="passkeyName"
            type="text"
            maxCodePoints={80}
            required
            value={name}
            onChange={event => {
              setName(event.target.value);
              event.currentTarget.setCustomValidity('');
            }}
          />
          <div className={styles.actions}>
            <Button tone="primary" className={styles.actionButton} type="submit" disabled={disabled}>
              保存
            </Button>
            <Button
              tone="quiet"
              className={styles.actionButton}
              type="button"
              disabled={disabled}
              onClick={() => {
                setName(passkey.name ?? '');
                setEditing(false);
              }}
            >
              キャンセル
            </Button>
          </div>
        </form>
      ) : null}
      {confirmingDelete && canDelete ? (
        // biome-ignore lint/a11y/useSemanticElements: This groups confirmation actions, not form fields.
        <div className={styles.inlineConfirm} role="group" aria-labelledby={`${rowId}-delete-title`}>
          <p className={styles.confirmText} id={`${rowId}-delete-title`}>
            {displayName}を削除しますか？
          </p>
          <div className={styles.actions}>
            <Button
              tone="quiet"
              className={styles.actionButton}
              type="button"
              disabled={disabled}
              onClick={() => setConfirmingDelete(false)}
            >
              キャンセル
            </Button>
            <Button
              tone="dangerOutline"
              className={styles.actionButton}
              type="button"
              disabled={disabled || !canDelete}
              onClick={() => void confirmDelete()}
            >
              {busy ? '削除しています…' : '削除する'}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function SessionRow({
  session,
  current,
  currentSessionKnown,
  disabled,
  busy,
  onRevoke,
}: {
  session: BetterAuthSession;
  current: boolean;
  currentSessionKnown: boolean;
  disabled: boolean;
  busy: boolean;
  onRevoke(session: BetterAuthSession): Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState(false);
  const rowId = useId();
  const canRevoke = currentSessionKnown && !current;
  const confirm = async () => {
    if (await onRevoke(session)) setConfirming(false);
  };

  return (
    <li className={styles.listItem}>
      <div className={styles.itemMain}>
        <h4 className={styles.heading({ level: 'h4' })}>{current ? 'この端末' : 'セッション'}</h4>
        {session.userAgent ? (
          <p className={styles.userAgentText}>{session.userAgent}</p>
        ) : (
          <p className={styles.meta}>デバイス情報はありません</p>
        )}
        {session.createdAt ? <p className={styles.meta}>開始：{formatDateTime(session.createdAt)}</p> : null}
        {session.updatedAt ? <p className={styles.meta}>最終更新：{formatDateTime(session.updatedAt)}</p> : null}
        {session.expiresAt ? <p className={styles.meta}>有効期限：{formatDateTime(session.expiresAt)}</p> : null}
      </div>
      {canRevoke && !confirming ? (
        <div className={styles.actions}>
          <Button
            tone="dangerOutline"
            className={styles.actionButton}
            type="button"
            disabled={disabled}
            aria-label={`セッションを終了: ${session.userAgent ?? formatDateTime(session.updatedAt ?? session.createdAt)}`}
            onClick={() => setConfirming(true)}
          >
            セッションを終了
          </Button>
        </div>
      ) : null}
      {canRevoke && confirming ? (
        // biome-ignore lint/a11y/useSemanticElements: This groups confirmation actions, not form fields.
        <div className={styles.inlineConfirm} role="group" aria-labelledby={`${rowId}-revoke-title`}>
          <p className={styles.confirmText} id={`${rowId}-revoke-title`}>
            このセッションを終了しますか？
          </p>
          <div className={styles.actions}>
            <Button tone="quiet" className={styles.actionButton} type="button" disabled={disabled} onClick={() => setConfirming(false)}>
              キャンセル
            </Button>
            <Button tone="dangerOutline" className={styles.actionButton} type="button" disabled={disabled} onClick={() => void confirm()}>
              {busy ? '終了しています…' : '終了する'}
            </Button>
          </div>
        </div>
      ) : null}
      {current ? <p className={styles.currentLabel}>現在の端末</p> : null}
    </li>
  );
}
