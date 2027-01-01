import type { ReactNode } from 'react';
import { ApiError } from '../api-error';
import { CommandButton } from '../ui/CommandButton';
import { StatusMessage } from '../ui/StatusMessage';
import { BackupPasskeyError } from './backup-actions';
import * as styles from './backup-console.css';

const root = '/console/backups';
export type BackupHref = (path: string) => string;

export function backupQuery(href: BackupHref, page: 'history', params: { run?: string; cursor?: string }) {
  const url = new URL(href(`${root}/${page}`), window.location.origin);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.pathname + url.search;
}

const errorMessages: Readonly<Record<string, string>> = {
  BACKUP_DESTINATION_NOT_ALLOWED: '許可された保存先と一致しません。運用担当者に保存先の設定を確認してください。',
  BACKUP_EXECUTOR_UNAVAILABLE: 'バックアップ実行サービスを確認できません。',
  BACKUP_MAINTENANCE_WINDOW_CLOSED: '指定した保守時間帯は利用できません。',
  BACKUP_OPERATION_IN_PROGRESS: '別のバックアップ操作が進行中です。履歴で状態を確認してください。',
  BACKUP_REQUIRED_PROTECTION: '必須の遠隔保全を無効化できません。',
  BACKUP_PROBE_NOT_FOUND: '接続検証を確認できません。',
  BACKUP_RUN_NOT_FOUND: '指定された実行を確認できません。',
  BACKUP_OPERATION_NOT_FOUND: '受付結果を確認できません。同じ要求の状態を再確認してください。',
  BACKUP_PROBE_REQUIRED: '現在の設定案に対して接続検証をやり直してください。',
  BACKUP_CREDENTIAL_REQUIRED: '保存先で使用する資格情報を入力してください。',
  BACKUP_CREDENTIAL_UNAVAILABLE: '実行サービスがこの保存先の資格情報を利用できません。',
  BACKUP_RETENTION_UNVERIFIED: '要求した保持条件を保存先で確認できませんでした。',
  BACKUP_REQUEST_REUSED: '同じ要求 ID に対して異なる入力は使用できません。',
  BACKUP_GOOGLE_DRIVE_SETUP_DISABLED: 'Google Drive を保存先にする新規・変更の設定は停止しています。別の保存先を設定してください。',
  BACKUP_RESTIC_PASSWORD_REQUIRED: 'Restic 復旧パスワードは空白を含まない半角 32 文字以上で入力してください。',
  BACKUP_RECOVERY_PASSWORD_CONFIRMATION_REQUIRED: '復旧パスワードをVM外へ安全に保管したことを確認してください。',
  BACKUP_SFTP_HOST_KEY_CONFIRMATION_REQUIRED: 'SSHホスト鍵fingerprintを独立した信頼経路で照合してください。',
  BACKUP_SFTP_ADDRESS_NOT_ALLOWED:
    'この接続先は内部ネットワークのアドレスのため、Console から接続できません。ホスト鍵を手入力し、用意済みの専用秘密鍵を使ってください。',
  BACKUP_SFTP_UNREACHABLE: 'SSH サーバーに接続できません。ホスト名、ポート、サーバーの稼働状態を確認してください。',
  BACKUP_SFTP_HOST_KEY_MISMATCH:
    'サーバーのホスト鍵が承認した鍵と一致しません。認証情報は送信していません。独立した信頼経路で確認してください。',
  BACKUP_SFTP_AUTH_FAILED: 'SSH の認証に失敗しました。ユーザー名とパスワード、または秘密鍵を確認してください。',
  BACKUP_SFTP_REGISTRATION_UNSUPPORTED:
    'このサーバーでは公開鍵を自動登録できません。「公開鍵を自分で登録する」を選んでください。既存の鍵は変更していません。',
  BACKUP_SFTP_KEY_VERIFICATION_FAILED:
    '公開鍵は追記しましたが、新しい鍵で接続できません。サーバーの鍵認証の設定を確認し、追記した codexia-backup の行は不要なら削除してください。',
  BACKUP_SFTP_STORAGE_UNAVAILABLE: '保存先ディレクトリに書き込めません。権限と空き容量を確認してください。',
  BACKUP_RATE_LIMITED: '短時間に操作が集中しました。1分ほど待ってから、もう一度実行してください。',
  BACKUP_EXECUTOR_KEY_UNAVAILABLE: 'バックアップ実行サービスの暗号鍵を確認できません。',
};

function backupErrorText(error: unknown): string {
  if (error instanceof BackupPasskeyError) return 'パスキーでの再認証を確認できませんでした。操作を送信する前に再認証してください。';
  if (!(error instanceof ApiError)) return '接続または結果を確認できません。通信を確認して状態を再取得してください。';
  const known = Object.hasOwn(errorMessages, error.code) ? errorMessages[error.code] : undefined;
  if (known !== undefined) return known;
  switch (error.status) {
    case 401:
      return '所有者セッションが失効しました。サインインしてください。';
    case 403:
      return '所有者セッションまたは操作の権限を確認できませんでした。';
    case 404:
      return '指定されたバックアップの情報を確認できません。';
    case 409:
      return '現在の保全状態では操作を受け付けられません。状態を更新してください。';
    case 412:
      return '別の操作で設定案が更新されました。最新の設定を確認してください。';
    case 422:
      return '設定値を受理できませんでした。保存先と許可された設定を確認してください。';
    case 429:
      return '要求が多すぎます。状態を確認してから操作してください。';
    default:
      return 'バックアップサービスまたは確認結果が利用できません。通信を確認して状態を再取得してください。導入直後で未設定の場合は、VMで sudo -u codexia -H /usr/bin/codexia-bootstrap enable-backup を実行します。';
  }
}

export function BackupFeedback({ error, busy, onReauthenticate }: { error: unknown; busy?: boolean; onReauthenticate: () => void }) {
  return (
    <>
      <div role="status">{busy ? '処理しています…' : ''}</div>
      {error ? (
        <div className={styles.feedback}>
          <StatusMessage tone="error" frame="notice" role="alert">
            {backupErrorText(error)}
          </StatusMessage>
          {error instanceof ApiError && (error.status === 401 || error.status === 403) && (
            <CommandButton command="CON-30.A" action="reauthenticate" tone="quiet" onRequest={onReauthenticate}>
              所有者セッションを再確認
            </CommandButton>
          )}
        </div>
      ) : null}
    </>
  );
}

export function BackupDetails({ items }: { items: ReadonlyArray<readonly [string, ReactNode]> }) {
  return (
    <dl className={styles.details}>
      {items.map(([label, value]) => (
        <div key={label} className={styles.detailRow}>
          <dt className={styles.term}>{label}</dt>
          <dd className={styles.value}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const stateLabels: Readonly<Record<string, string>> = {
  QUEUED: '受付済み',
  RUNNING: '実行中',
  UNKNOWN: '結果未確認',
  FAILED: '失敗',
  BLOCKED: '停止',
  REMOTE_VERIFIED: '遠隔暗号文の照合済み',
  PASSED: '接続検証に合格',
  APPLIED: '設定反映済み',
};
export const backupStateLabel = (state: string) => (Object.hasOwn(stateLabels, state) ? stateLabels[state] : '未確認');
export const backupValue = (value: string) => <code>{value}</code>;
const formatTime = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
export const backupTime = (time: string) => <time dateTime={time}>{formatTime.format(new Date(time))} UTC</time>;

export function BackupRefresh({ refresh, disabled }: { refresh: () => void; disabled?: boolean }) {
  return (
    <CommandButton command="CON-30.A" action="refresh" tone="quiet" disabled={disabled} onRequest={refresh}>
      状態を更新
    </CommandButton>
  );
}

export function backupRecoveryStateLabel(status: string | undefined) {
  return status === 'DRILL_PASSED'
    ? '最新の保全点で合格'
    : status === 'stale'
      ? '以前の保全点の記録。最新の保全点は未確認'
      : status === 'partial'
        ? '確認が一部未完了'
        : '未確認';
}
