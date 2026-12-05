import type { DocumentRevision } from '@codexia/persistence-contracts';
import { Button } from '../../ui/Button';
import * as conflict from '../PersistenceConflict.css';
import * as revisionPanel from '../PersistenceRevisions.css';
import { RevisionDifference } from '../RevisionDifference';
import type { RevisionHistory } from '../useRevisionHistory';

/**
 * The saved Revisions of the open document. The history is read by the Revision feature; a restore is only
 * requested here and confirmed by the workspace before the Coordinator performs it.
 */
export function RevisionHistoryPanel({
  history,
  current,
  busy,
  restoring,
  dirty,
  hasConflict,
  requestRestore,
}: {
  history: RevisionHistory;
  current: DocumentRevision;
  busy: boolean;
  restoring: boolean;
  dirty: boolean;
  hasConflict: boolean;
  requestRestore: (source: DocumentRevision) => void;
}) {
  return (
    <section className={`pg-revisions ${revisionPanel.section}`} aria-label="Revision履歴">
      <h3>Revision履歴</h3>
      {history.revisions.map(revision => (
        <article key={revision.id} className={revisionPanel.item} data-revision-id={revision.id}>
          <p>
            {new Date(revision.createdAt).toLocaleString()} · {revision.id === current.id ? '現在' : '保存済み'}
          </p>
          <pre className={conflict.text}>{revision.markdown.slice(0, 700) || '（空の原稿）'}</pre>
          {revision.id !== current.id && <RevisionDifference previous={revision} current={current} />}
          {revision.id !== current.id && (
            <Button
              tone="outline"
              size="control"
              type="button"
              className={conflict.action}
              data-ux-control="WRT-02.B"
              disabled={busy || restoring || dirty}
              onClick={() => requestRestore(revision)}
            >
              このRevisionを新しいRevisionとして復元
            </Button>
          )}
        </article>
      ))}
      {Boolean(history.error) && <p role="alert">{history.error}</p>}
      {Boolean(history.loading) && <p role="status">古いRevision履歴を読み込んでいます。</p>}
      {Boolean(history.cursor) && (
        <Button
          tone="outline"
          size="control"
          type="button"
          className={conflict.action}
          disabled={busy || restoring || history.loading || dirty || hasConflict}
          onClick={history.loadMore}
        >
          さらに古いRevisionを読む
        </Button>
      )}
      {history.error && history.revisions.length === 0 && (
        <Button tone="outline" size="control" type="button" className={conflict.action} disabled={history.loading} onClick={history.retry}>
          Revision履歴を再試行
        </Button>
      )}
    </section>
  );
}
