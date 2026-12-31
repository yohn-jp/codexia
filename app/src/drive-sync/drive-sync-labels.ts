import { messageOf } from '../application/error-message';
import type { DriveConnection, DriveFileState, DriveLink } from './drive-sync-client';

export const FILE_STATE_LABELS: Record<DriveFileState, string> = {
  synced: '同期済み',
  pending_upload: 'Driveへ未送信',
  awaiting_approval: '外部変更の承認待ち',
  conflict: '競合',
  upload_blocked: '上書きを停止中',
  remote_renamed: 'Drive側で名前変更',
  check_pending: 'Drive側の確認待ち',
  detached: '同期対象外',
  remote_deleted: 'Drive側で削除',
  remote_moved: 'Drive側で移動',
  unsupported: '取り込めない形式',
  permission_lost: '権限がありません',
  failed: '同期に失敗',
  send_unknown: '送信結果が不明',
  unexplained: '説明できない変化',
};

const FILE_STATE_HINTS: Partial<Record<DriveFileState, string>> = {
  check_pending: 'Drive側の変更を検出しました。本文の比較が終わるまで送信しません。',
  upload_blocked:
    '上書きの受入確認前と、却下した外部の変更がDriveに残っている場合は、Driveのファイルを上書きしません。Codexiaの版は保存されています。',
  send_unknown:
    '送信がDriveに反映されていません。遅れて反映される可能性があるため、この文書の送信を止めています。反映を確認できるか、新しいファイルへ作り直すまで再開しません。',
  unexplained: '本文は確認しましたが、送信では説明できない変化がありました。Driveの版の履歴を確認してください。',
  permission_lost: 'ファイルを参照できません。Codexiaの原稿は削除していません。',
  remote_deleted: 'Codexiaの原稿は削除していません。',
  remote_moved: 'Codexiaの原稿は変更していません。',
  unsupported: 'Codexiaの原稿は変更していません。',
};

export const fileStateHint = (state: DriveFileState): string | undefined => FILE_STATE_HINTS[state];

export const CONNECTION_STATE_LABELS: Record<DriveConnection['state'], string> = {
  disconnected: '未接続',
  active: '接続中',
  reauth_required: '再認可が必要',
};

/** The one state shown for a whole work, most urgent first. */
export function workStateLabel(connection: DriveConnection, link: DriveLink | undefined): string {
  if (!link) return '未設定';
  if (connection.state !== 'active') return connection.state === 'reauth_required' ? '認可が失効' : '未接続';
  if (link.paused) return '停止中';
  if (link.counts.conflict > 0) return '競合あり';
  if (link.counts.awaitingApproval > 0) return '外部変更の承認待ち';
  if (link.counts.attention > 0) return '要確認';
  if (link.counts.pendingUpload > 0) return '未送信あり';
  return link.counts.synced === link.counts.total ? '同期済み' : '同期中';
}

export function failureText(error: unknown): string {
  if (error && typeof error === 'object' && 'status' in error && error.status === 409) {
    const detail = error instanceof Error ? `（${error.message}）` : '';
    return `表示した後に状態が変わったため、操作は確定していません。最新の状態を確認してください。${detail}`;
  }
  return messageOf(error);
}
