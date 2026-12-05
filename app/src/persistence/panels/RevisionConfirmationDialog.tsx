import type { RefObject } from 'react';
import { Button } from '../../ui/Button';
import * as revisionPanel from '../PersistenceRevisions.css';

/**
 * The confirmation of restoring a Revision or discarding the recovery draft. The dialog element is owned by the
 * workspace, which opens it; this shows the wording and reports the answer. The decision is not made here.
 */
export function RevisionConfirmationDialog({
  dialogRef,
  titleId,
  kind,
  onFinish,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  titleId: string;
  kind: 'discard' | 'restore' | undefined;
  onFinish: (confirmed: boolean) => void;
}) {
  return (
    <dialog
      ref={dialogRef}
      className={`pg-revision-confirmation ${revisionPanel.dialog}`}
      aria-labelledby={titleId}
      onClose={event => onFinish(event.currentTarget.returnValue === 'confirm')}
    >
      <h2 className={revisionPanel.dialogTitle} id={titleId}>
        {kind === 'discard' ? '回復Draftの破棄' : 'Revisionの復元'}
      </h2>
      <p>
        {kind === 'discard'
          ? 'このブラウザーの回復Draftを破棄し、PostgreSQLの最新版を開きます。'
          : '選んだ内容を新しいRevisionとして保存します。現在のRevisionも履歴に残ります。'}
      </p>
      <form className={revisionPanel.dialogActions} method="dialog">
        <Button tone="outline" size="control" type="submit" value="cancel" autoFocus>
          キャンセル
        </Button>
        <Button tone="outline" size="control" type="submit" value="confirm">
          {kind === 'discard' ? '回復Draftを破棄' : '新しいRevisionとして復元'}
        </Button>
      </form>
    </dialog>
  );
}
