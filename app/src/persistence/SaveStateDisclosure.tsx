import { useSelector } from '@xstate/react';
import { useId, useSyncExternalStore } from 'react';
import {
  type PersistenceSaveProjection,
  persistenceSaveProjectionEqual,
  selectPersistenceSaveProjection,
} from '../application/persistence-save-machine';
import { getStorageProtection, subscribeStorageProtection } from '../storage/journal';
import { Button } from '../ui/Button';
import type { CommandCandidate } from '../ui/command-contract';
import { formatDateTime } from '../ui/date-time';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import * as noticeStyle from './PersistenceNotice.css';
import * as saveState from './PersistenceSaveState.css';
import { saveErrorMessage } from './saveMessages';

/**
 * The disclosure of what is protected where, and the alert for a failed save. They show the machine's full
 * projection, whose `protection` changes with every keystroke (pending until the journal write completes), so they
 * subscribe to it themselves. The Workspace around them reads a projection that does not carry that distinction.
 * Presentation only: the machine's projection, the revision, the journal and the pending save remain authoritative.
 */

interface CoordinatorProps {
  coordinator: WorkspaceAuthoringCoordinator;
}

function useSaveProjection(coordinator: WorkspaceAuthoringCoordinator): PersistenceSaveProjection {
  return useSelector(coordinator.actor, selectPersistenceSaveProjection, persistenceSaveProjectionEqual);
}

function saveProtectionLabel(projection: PersistenceSaveProjection, pendingSave: boolean): string {
  if (projection.protection === 'failed') return 'この入力はまだ保護されていません';
  if (projection.protection === 'other-tab') return '別タブの下書きを確認してください';
  if (projection.conflictRevisionId !== undefined) return '別の版と競合しています';
  if (projection.save === 'failed') return pendingSave ? '保存結果を確認できません' : '作品への保存を確認できません';
  const stored = projection.protection === 'protected';
  if (projection.save === 'saving') {
    if (!projection.dirty) return '作品への保存を確認中';
    return stored ? '保存中・追加入力はブラウザーに記録済み' : '保存中・追加入力を保護中';
  }
  if (projection.dirty) return stored ? 'このブラウザーに下書きあり' : 'この入力を保護中';
  return projection.save === 'saved' && stored ? '作品に保存済み' : '保存状態を確認中';
}

type DesktopDurability = 'draft' | 'saving' | 'uncertain' | 'saved';

function desktopDurabilityFor(projection: PersistenceSaveProjection | null): DesktopDurability | undefined {
  if (!projection) return undefined;
  if (
    projection.conflictRevisionId !== undefined ||
    projection.error !== null ||
    projection.save === 'failed' ||
    projection.protection === 'failed' ||
    projection.protection === 'other-tab'
  )
    return 'uncertain';
  if (projection.save === 'saving') return 'saving';
  if (projection.dirty) return 'draft';
  return projection.save === 'saved' && projection.protection === 'protected' ? 'saved' : 'uncertain';
}

function StorageProtectionNote() {
  const { protection, capacityLow } = useSyncExternalStore(subscribeStorageProtection, getStorageProtection);
  const text =
    protection === 'persistent'
      ? 'ブラウザーはこの端末の下書きを永続保存として扱います。ただしブラウザーデータの削除までは防げません。'
      : protection === 'best-effort'
        ? 'ブラウザーは永続保存を許可していません。容量不足やブラウザーデータの削除でこの端末の下書きが失われる場合があります。作品への保存は別に行われます。'
        : protection === 'unsupported'
          ? 'このブラウザーは永続保存の要求に対応していません。この端末の下書きは削除される場合があります。作品への保存は別に行われます。'
          : null;
  if (text === null && !capacityLow) return null;
  return (
    <>
      {text === null ? null : <p className={saveState.detailText}>{text}</p>}
      {capacityLow ? (
        <p className={saveState.detailText}>
          このブラウザーのこのサイトの保存領域が上限に近づいています（端末全体の空き容量ではありません）。下書きの記録に失敗する前に、このサイトのデータを整理してください。
        </p>
      ) : null}
    </>
  );
}

export function SaveStateDisclosure({
  coordinator,
  revisionCreatedAt,
  evidenceLoading,
}: CoordinatorProps & { revisionCreatedAt: string; evidenceLoading: boolean }) {
  const detailId = useId();
  const saveProjection = useSaveProjection(coordinator);
  const pendingSaveForDisplay = saveProjection.operationPending;
  const hasConflict = saveProjection.conflictRevisionId !== undefined;
  return (
    <div className={`pg-save-state ${saveState.root}`} data-state={desktopDurabilityFor(saveProjection)}>
      <button
        type="button"
        // biome-ignore lint/suspicious/noUnknownAttribute: React 19 and its types use popoverTarget for native popovertarget.
        popoverTarget={detailId}
        className={saveState.summary}
        aria-live={
          saveProjection.error || hasConflict || saveProjection.protection === 'failed' || saveProjection.protection === 'other-tab'
            ? 'off'
            : saveProjection.save === 'saved' && !saveProjection.dirty && saveProjection.protection === 'protected'
              ? 'polite'
              : 'off'
        }
      >
        {saveProtectionLabel(saveProjection, Boolean(pendingSaveForDisplay))}
        {Boolean(evidenceLoading) && (
          <span role="status" className="pg-evidence-pending">
            {' '}
            · 根拠を確認中
          </span>
        )}
      </button>
      <div id={detailId} popover="auto" className={`pg-save-state-detail ${saveState.detail}`}>
        <p className={saveState.detailText}>
          この端末:{' '}
          {saveProjection.protection === 'protected'
            ? saveProjection.dirty
              ? '現在の編集をこのブラウザーに記録しました。'
              : 'この原稿に未保存の変更はありません'
            : saveProjection.protection === 'pending'
              ? '現在の編集をこのブラウザーに記録しています。'
              : saveProjection.protection === 'other-tab'
                ? '別タブに下書きがあります'
                : '現在の編集の回復記録を確認できません。画面を開いたままエラーを確認してください。'}
        </p>
        <p className={saveState.detailText}>
          サーバー:{' '}
          {hasConflict
            ? '作品に別の版が保存されています。原稿の比較を確認してください。'
            : saveProjection.dirty
              ? '直前に確認した版は作品に保存されています。'
              : saveProjection.save === 'saved'
                ? 'PostgreSQLへの保存を確認しました'
                : '開いた版を表示しています。'}
        </p>
        <p className={saveState.detailText}>
          確認した版の保存日時 <time dateTime={revisionCreatedAt}>{formatDateTime(revisionCreatedAt)}</time>
        </p>
        {Boolean(pendingSaveForDisplay) && (
          <p className={saveState.detailText}>
            {saveProjection.save === 'failed' ? '今回の保存結果を確認できません。' : '今回の保存結果を確認しています。'}
            送信後の入力は今回の保存に含まれません。
            {saveProjection.save === 'failed' &&
              saveProjection.dirty &&
              saveProjection.protection === 'protected' &&
              !hasConflict &&
              '保存を再試行すると同じ操作の結果を確かめます。'}
          </p>
        )}
        {saveProjection.save === 'failed' &&
          !pendingSaveForDisplay &&
          !hasConflict &&
          saveProjection.protection !== 'failed' &&
          saveProjection.protection !== 'other-tab' && (
            <p className={saveState.detailText}>現在の編集を作品に保存できませんでした。エラーを確認してから再試行してください。</p>
          )}
        {saveProjection.protection === 'failed' && (
          <p className={saveState.detailText}>
            このタブを閉じないでください。下書きの記録に失敗しています。空き容量などを確認し、下書きを再保護してください。
          </p>
        )}
        {saveProjection.protection === 'protected' && saveProjection.dirty && (
          <p className={saveState.detailText}>このブラウザーに記録した後続入力は、別端末からはまだ開けません。</p>
        )}
        <StorageProtectionNote />
        {saveProjection.explicitSaveRequired && !hasConflict && !pendingSaveForDisplay && (
          <p className={saveState.detailText}>復旧した下書きを作品に反映するには「今すぐ保存」を選んでください。</p>
        )}
      </div>
    </div>
  );
}

export function SaveFailureAlert({
  coordinator,
  saveFailureDetail,
  sessionBlocked,
  onRetryProtection,
}: CoordinatorProps & {
  saveFailureDetail: { identity: { projectId: string; documentId: string }; message: string } | null;
  sessionBlocked: boolean;
  onRetryProtection: () => void;
}) {
  const saveProjection = useSaveProjection(coordinator);
  const saveFailureText =
    saveProjection.error === 'save-failed' &&
    saveFailureDetail &&
    saveFailureDetail.identity.projectId === saveProjection.identity?.projectId &&
    saveFailureDetail.identity.documentId === saveProjection.identity?.documentId
      ? saveFailureDetail.message
      : saveProjection.error
        ? saveErrorMessage(saveProjection.error)
        : '';
  if (!saveProjection.error) return null;
  return (
    <div className={`pg-alert ${noticeStyle.alert}`} role="alert">
      <p>{saveFailureText}</p>
      {saveProjection.dirty && (saveProjection.error === 'journal-write-failed' || saveProjection.error === 'journal-quota-exceeded') && (
        <Button
          tone="outline"
          size="control"
          type="button"
          data-ux-control="REC-01.A"
          disabled={saveProjection.protection === 'pending' || sessionBlocked}
          onClick={onRetryProtection}
        >
          {saveProjection.protection === 'pending' ? '下書きを再保護中…' : '下書きを再保護'}
        </Button>
      )}
    </div>
  );
}

/**
 * Whether a manual save would be accepted is the machine's answer, and it changes with every keystroke until the
 * journal write completes. The button reads it itself, so the Workspace does not render for it.
 */
export function ManualSaveButton({
  coordinator,
  className,
  command,
}: CoordinatorProps & { className: string; command: () => CommandCandidate }) {
  useSaveProjection(coordinator);
  const candidate = command();
  return (
    <button
      className={className}
      type="button"
      data-ux-control="WRT-01.A"
      data-ux-control-alias="REC-01.B"
      onClick={() => void command().request()}
      disabled={candidate.admission().kind !== 'available'}
    >
      {candidate.label}
    </button>
  );
}
