import type { ChangeSet } from '@codexia/persistence-contracts';
import { Button } from '../../ui/Button';
import { persistenceLabels } from '../labels';
import * as styles from '../NativeChangeSetReview.css';
import type { NativeReviewAction } from '../native-review-machine';

/** ChangeSet全体への承認・却下・適用。部分承認の操作は持たない。 */
export function ChangeSetDecision({
  status,
  canWrite,
  busy,
  needsRefresh,
  applyBlocked,
  decisionBlocked,
  approveBlocked,
  onAction,
}: {
  status: ChangeSet['status'];
  canWrite: boolean;
  busy: boolean;
  needsRefresh: boolean;
  applyBlocked?: string | undefined;
  decisionBlocked?: string | undefined;
  /** 承認と適用だけを止める理由。却下はできる。 */
  approveBlocked?: string | undefined;
  onAction: (action: NativeReviewAction) => void;
}) {
  const disabled = !canWrite || busy || needsRefresh;
  return (
    <div className={styles.actions}>
      {status === 'proposed' && (
        <>
          <p className={styles.actionsNote}>
            {decisionBlocked ?? approveBlocked ?? '承認後も正本は変わりません。適用前に同じ提案の内容とversionを再確認します。'}
          </p>
          <Button
            tone="outline"
            size="control"
            type="button"
            data-ux-control="REV-02.A"
            disabled={disabled || Boolean(decisionBlocked ?? approveBlocked)}
            onClick={() => onAction('approve')}
          >
            {!canWrite ? '閲覧専用' : busy ? '処理中…' : persistenceLabels.approve}
          </Button>
          <button
            type="button"
            className={styles.rejectAction}
            data-ux-control="REV-02.A"
            disabled={disabled || Boolean(decisionBlocked)}
            onClick={() => onAction('reject')}
          >
            却下する
          </button>
        </>
      )}
      {status === 'approved' && (
        <>
          <p className={styles.actionsNote}>
            {decisionBlocked ?? approveBlocked ?? applyBlocked ?? '承認済みです。適用まではPostgreSQLの正本は変更されません。'}
          </p>
          <Button
            tone="outline"
            size="control"
            type="button"
            data-ux-control="REV-02.A"
            disabled={disabled || Boolean(applyBlocked) || Boolean(decisionBlocked ?? approveBlocked)}
            onClick={() => onAction('apply')}
          >
            {!canWrite ? '閲覧専用' : busy ? '適用結果を照合中…' : persistenceLabels.applyApproved}
          </Button>
        </>
      )}
    </div>
  );
}
