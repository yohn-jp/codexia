import { messageOf } from '../application/error-message';
import type { DriveConnection, DriveFileState, DriveLink } from './drive-sync-client';

export const FILE_STATE_LABELS: Record<DriveFileState, string> = {
  synced: '同期済み',
  pending: '反映待ち',
  failed: '同期に失敗',
};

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
  if (link.counts.failed > 0) return '失敗あり';
  if (link.counts.pending > 0) return '反映待ちあり';
  return link.counts.synced === link.counts.total ? '同期済み' : '同期中';
}

export function failureText(error: unknown): string {
  if (error && typeof error === 'object' && 'status' in error && error.status === 409) {
    const detail = error instanceof Error ? `（${error.message}）` : '';
    return `表示した後に状態が変わったため、操作は確定していません。最新の状態を確認してください。${detail}`;
  }
  return messageOf(error);
}
