import type { PersistenceNavigationBlockReason, PersistenceSaveErrorKind } from '../application/persistence-save-machine';
import { EDITED_DURING_PROTECTION_MESSAGE } from '../application/recovery-read';

/** Display wording for the machine's typed error kinds. The machine never holds this text. */
export function saveErrorMessage(kind: PersistenceSaveErrorKind): string {
  switch (kind) {
    case 'journal-write-failed':
      return 'ブラウザーの回復記録を書き込めませんでした。入力はこのタブに残っていますが、復旧用の記録を作れていません。タブを閉じずに下書きを再保護してください。';
    case 'journal-quota-exceeded':
      return 'ブラウザーの保存領域がいっぱいです。入力はこのタブに残っていますが、復旧用の記録を作れていません。空き容量を確保し、下書きを再保護してください。';
    case 'other-tab':
      return '別タブに、より新しい回復下書きがあります。回復記録を上書きせず、この文書の自動保存を止めました。';
    case 'save-failed':
      return 'PostgreSQLへ保存できませんでした。回復下書きは保持しています。';
    case 'receipt-unreconciled':
      return 'PostgreSQLの保存結果を回復Journalへ照合できませんでした。下書きを保持して再確認してください。';
    case 'conflict':
      return 'PostgreSQL上のRevisionが先に更新されました。下書きはIndexedDBに残しています。';
    case 'conflict-journal-failed':
      return '確定した保存競合を回復Journalへ記録できませんでした。下書きを保持しています。';
    case 'conflict-head-unconfirmed':
      return '競合した最新Revisionを確認できません。下書きは保持しています。';
    case 'session-blocked':
      return '認証を確認できないため送信を止めました。再認証後に同じ操作で結果を確認します。回復下書きは保持しています。';
    case 'remote-revision-moved':
      return 'PostgreSQL上で別の端末が新しいRevisionを保存しました。現在のブラウザーDraftを保持しています。';
  }
}

/** Display wording for why a transition was refused. `superseded` is silent: a newer request owns the screen. */
export function navigationBlockMessage(reason: PersistenceNavigationBlockReason): string {
  switch (reason) {
    case 'ime-composing':
      return '日本語入力の変換が完了していません。変換を確定してから画面を切り替えてください。';
    case 'editor-unavailable':
      return '原稿エディタが初期化されていません。本文を保護するため、画面の切り替えを中止しました。';
    case 'other-tab':
      return '別タブに新しい回復記録があります。本文を保護できないため画面を切り替えませんでした。';
    case 'journal-failed':
      return 'ブラウザーの回復記録を書き込めませんでした。入力はこのタブに残っていますが、復旧用の記録を作れていません。画面を切り替えませんでした。';
    case 'journal-quota-exceeded':
      return 'ブラウザーの保存領域がいっぱいです。入力はこのタブに残っていますが、復旧用の記録を作れていません。空き容量を確保し、下書きを再保護してください。';
    case 'scratch-failed':
      return '作業メモを保護できませんでした。画面を切り替えませんでした。';
    case 'edited-during-protection':
      return EDITED_DURING_PROTECTION_MESSAGE;
    case 'superseded':
      return '';
  }
}
