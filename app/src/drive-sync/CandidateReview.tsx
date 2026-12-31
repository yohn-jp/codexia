import { presentableDiff } from '@codemirror/merge';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../ui/Button';
import { formatDateTime } from '../ui/date-time';
import { diffMark } from '../ui/diff-mark.css';
import { Modal, useShownModal } from '../ui/Modal';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './drive-sync.css';
import { type DriveCandidate, driveSyncApi } from './drive-sync-client';
import { failureText } from './drive-sync-labels';

const CONTEXT = 48;

function Excerpt({ label, text, from, to, mark }: { label: string; text: string; from: number; to: number; mark: string }) {
  let start = Math.max(0, from - CONTEXT);
  let end = Math.min(text.length, to + CONTEXT);
  if (start > 0 && (text.charCodeAt(start) & 0xfc00) === 0xdc00) start -= 1;
  if (end < text.length && (text.charCodeAt(end) & 0xfc00) === 0xdc00) end += 1;
  return (
    <div>
      <p className={styles.hint}>{label}</p>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The excerpt scrolls, so keyboard users must be able to focus it (WCAG 2.1.1). */}
      <pre className={styles.text} tabIndex={0}>
        {start > 0 && '…'}
        {text.slice(start, from)}
        <mark className={mark}>{text.slice(from, to) || '（なし）'}</mark>
        {text.slice(to, end)}
        {end < text.length && '…'}
      </pre>
    </div>
  );
}

/** Approval or rejection of an external change that does not conflict. Conflicts belong to `ConflictResolver`. */
export function CandidateReview({
  projectId,
  candidateId,
  disabled,
  onConflict,
  onClose,
}: {
  projectId: string;
  candidateId: string;
  disabled: boolean;
  onConflict: () => void;
  onClose: () => void;
}) {
  const ref = useShownModal();
  const [candidate, setCandidate] = useState<DriveCandidate>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setCandidate(undefined);
    driveSyncApi
      .candidate(projectId, candidateId, controller.signal)
      .then(next => {
        if (controller.signal.aborted) return;
        if (next.kind === 'conflict' && next.status === 'pending') onConflict();
        else setCandidate(next);
      })
      .catch(failure => {
        if (!controller.signal.aborted) setError(failureText(failure));
      });
    return () => controller.abort();
  }, [attempt, candidateId, onConflict, projectId]);

  const result = candidate ? (candidate.merged ?? candidate.external) : '';
  const changes = useMemo(
    () => (candidate ? presentableDiff(candidate.current.markdown, result, { scanLimit: 1000, timeout: 200 }) : []),
    [candidate, result],
  );

  const decide = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      ref.current?.close();
    } catch (failure) {
      setError(failureText(failure));
      setAttempt(value => value + 1);
    }
    setBusy(false);
  };
  const pending = candidate?.status === 'pending';

  return (
    <Modal
      ref={ref}
      size="settings"
      dismiss={busy ? 'none' : 'request'}
      title={candidate ? `外部変更の確認: ${candidate.title}` : '外部変更の確認'}
      description="承認すると新しいRevisionとして確定します。取り込まない場合も、この操作でDriveのファイルは書き換えません。"
      onClose={onClose}
      footer={
        <>
          <Button type="button" tone="outline" size="control" disabled={busy} onClick={() => ref.current?.close()}>
            閉じる
          </Button>
          <Button
            type="button"
            tone="dangerOutline"
            size="control"
            disabled={busy || disabled || !pending}
            onClick={() => void decide(() => driveSyncApi.reject(projectId, candidateId))}
          >
            取り込まない
          </Button>
          <Button
            type="button"
            tone="outline"
            size="control"
            disabled={busy || disabled || !pending}
            onClick={() => {
              if (!candidate) return;
              void decide(() =>
                driveSyncApi.apply(projectId, candidateId, {
                  expectedRevisionId: candidate.current.revisionId,
                  markdown: result,
                }),
              );
            }}
          >
            承認して反映
          </Button>
        </>
      }
    >
      <div className={styles.section}>
        {error ? (
          <StatusMessage tone="error" role="alert">
            {error}
          </StatusMessage>
        ) : null}
        {!candidate && !error && <p role="status">外部変更を読み込んでいます。</p>}
        {candidate ? (
          <>
            <p className={styles.hint}>検出: {formatDateTime(candidate.detectedAt)}</p>
            {!pending && <p role="status">この外部変更は処理済みです。</p>}
            {changes.length === 0 && <p className={styles.hint}>現在の本文との違いはありません。</p>}
            {changes.map(change => (
              <div className={styles.compare} key={`${change.fromA}/${change.fromB}`}>
                <Excerpt
                  label="Codexiaの現在の本文"
                  text={candidate.current.markdown}
                  from={change.fromA}
                  to={change.toA}
                  mark={diffMark.remove}
                />
                <Excerpt label="反映後の本文" text={result} from={change.fromB} to={change.toB} mark={diffMark.add} />
              </div>
            ))}
            <details>
              <summary>反映後の全文</summary>
              <pre className={styles.text}>{result}</pre>
            </details>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
