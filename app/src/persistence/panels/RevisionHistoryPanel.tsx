import type { DocumentRevision, DocumentRevisionSummary } from '@codexia/persistence-contracts';
import { useWorkAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { formatDateTime } from '../../ui/date-time';
import { persistenceLabels } from '../labels';
import * as conflict from '../PersistenceConflict.css';
import * as revisionPanel from '../PersistenceRevisions.css';
import { RevisionDifference } from '../RevisionDifference';
import type { RevisionHistory } from '../useRevisionHistory';

const previewLength = 700;

/** The head of a Revision body, cut before a surrogate pair is split and marked when text follows. */
function revisionPreview(markdown: string): string {
  if (markdown.length <= previewLength) return markdown || '（空の原稿）';
  let end = previewLength;
  if ((markdown.charCodeAt(end) & 0xfc00) === 0xdc00) end += 1;
  return `${markdown.slice(0, end)}…`;
}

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
  requestRestore: (source: DocumentRevisionSummary) => void;
}) {
  const { canWrite } = useWorkAccess(current.projectId);
  return (
    <section className={`pg-revisions ${revisionPanel.section}`} aria-label={persistenceLabels.revisionHistory}>
      <h3>{persistenceLabels.revisionHistory}</h3>
      {history.revisions.map(revision => (
        <article key={revision.id} className={revisionPanel.item} data-revision-id={revision.id}>
          <p>
            {formatDateTime(revision.createdAt)} · {revision.id === current.id ? '現在' : '保存済み'}
          </p>
          <pre className={conflict.text}>{revisionPreview(revision.preview)}</pre>
          {revision.id !== current.id && <RevisionDifference previous={revision} current={current} />}
          {canWrite && revision.id !== current.id && (
            <Button
              tone="outline"
              size="control"
              type="button"
              className={conflict.action}
              data-ux-control="WRT-02.B"
              disabled={busy || restoring || dirty}
              onClick={() => requestRestore(revision)}
            >
              {persistenceLabels.restoreRevision}
            </Button>
          )}
        </article>
      ))}
      {Boolean(history.error) && <p role="alert">{history.error}</p>}
      {Boolean(history.loading) && (
        <p role="status">{history.revisions.length > 0 ? '古いRevision履歴を読み込んでいます。' : 'Revision履歴を読み込んでいます。'}</p>
      )}
      {Boolean(history.cursor) && (
        <Button
          tone="outline"
          size="control"
          type="button"
          className={conflict.action}
          disabled={busy || restoring || history.loading || dirty || hasConflict}
          onClick={history.loadMore}
        >
          {persistenceLabels.olderRevisions}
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
