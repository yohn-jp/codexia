import { type Change, presentableDiff } from '@codemirror/merge';
import type { DocumentRevision, DocumentRevisionSummary } from '@codexia/persistence-contracts';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { formatDateTime } from '../ui/date-time';
import { diffMark } from '../ui/diff-mark.css';
import * as conflict from './PersistenceConflict.css';
import * as diffStyle from './PersistenceRevisionDiff.css';

const contextLength = 48;

function DiffExcerpt({ text, from, to, variant }: { text: string; from: number; to: number; variant: 'add' | 'remove' }) {
  let start = Math.max(0, from - contextLength);
  let end = Math.min(text.length, to + contextLength);
  if (start > 0 && (text.charCodeAt(start) & 0xfc00) === 0xdc00) start -= 1;
  if (end < text.length && (text.charCodeAt(end) & 0xfc00) === 0xdc00) end += 1;
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: The excerpt scrolls, so keyboard users must be able to focus it (WCAG 2.1.1).
    <pre className={`${conflict.text} ${diffStyle.excerpt}`} tabIndex={0}>
      {start > 0 && '…'}
      {text.slice(start, from)}
      <mark className={variant === 'add' ? diffMark.add : diffMark.remove}>{text.slice(from, to) || '（なし）'}</mark>
      {text.slice(to, end)}
      {end < text.length && '…'}
    </pre>
  );
}

export function RevisionDifference({ previous, current }: { previous: DocumentRevisionSummary; current: DocumentRevision }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ pair: string; previousText: string; changes: readonly Change[] | null }>();
  const [failedPair, setFailedPair] = useState('');
  const pair = `${previous.id}/${current.id}`;
  const { projectId, documentId, id: previousId } = previous;
  const currentText = current.markdown;
  // The history list carries no bodies: the body of the previous Revision is read when its comparison is opened.
  useEffect(() => {
    if (!open) return;
    setResult(undefined);
    setFailedPair('');
    const controller = new AbortController();
    let task: number | undefined;
    api
      .persistenceDocument(projectId, documentId, controller.signal, previousId)
      .then(({ revision }) => {
        if (controller.signal.aborted) return;
        if (revision?.id !== previousId) throw new Error('The requested Revision was not returned');
        const previousText = revision.markdown;
        task = window.setTimeout(() => {
          try {
            const changes = presentableDiff(previousText, currentText, { scanLimit: 1000, timeout: 50 });
            setResult({ pair, previousText, changes });
          } catch {
            setResult({ pair, previousText, changes: null });
          }
        }, 0);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailedPair(pair);
      });
    return () => {
      controller.abort();
      window.clearTimeout(task);
    };
  }, [currentText, documentId, open, pair, previousId, projectId]);
  if (previous.sha256 === current.sha256) return null;
  const loaded = result?.pair === pair ? result : undefined;
  const comparison = failedPair === pair ? null : loaded?.changes;

  return (
    <details
      className={`pg-revision-difference ${diffStyle.difference}`}
      name="pg-revision-differences"
      onToggle={event => setOpen(event.currentTarget.open)}
    >
      <summary className={diffStyle.summary}>最新版との違い</summary>
      {Boolean(open) && (
        <section className="pg-revision-diff-preview" aria-label="原稿Revisionの比較">
          <dl className={`pg-revision-diff-metadata ${diffStyle.grid}`}>
            <div>
              <dt>以前のRevision</dt>
              <dd className={diffStyle.metadataValue}>
                <time dateTime={previous.createdAt}>{formatDateTime(previous.createdAt)}</time> <code>{previous.id}</code>
              </dd>
            </div>
            <div>
              <dt>現在のRevision</dt>
              <dd className={diffStyle.metadataValue}>
                <time dateTime={current.createdAt}>{formatDateTime(current.createdAt)}</time> <code>{current.id}</code>
              </dd>
            </div>
          </dl>
          {comparison === undefined && <p role="status">本文の違いを読み込んでいます。</p>}
          {comparison === null && <p role="alert">本文の違いを表示できませんでした。</p>}
          {comparison?.map(change => (
            <div key={`${change.fromA}/${change.fromB}`} className={`pg-revision-diff-hunk ${diffStyle.grid}`}>
              <div className={diffStyle.cell}>
                <h4 className={diffStyle.cellHeading}>以前の本文</h4>
                <DiffExcerpt text={loaded?.previousText ?? ''} from={change.fromA} to={change.toA} variant="remove" />
              </div>
              <div className={diffStyle.cell}>
                <h4 className={diffStyle.cellHeading}>最新版</h4>
                <DiffExcerpt text={current.markdown} from={change.fromB} to={change.toB} variant="add" />
              </div>
            </div>
          ))}
        </section>
      )}
    </details>
  );
}
