import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Modal, useShownModal } from '../../ui/Modal';
import { StatusMessage } from '../../ui/StatusMessage';
import { ChangeCard } from './ChangeCard';
import * as styles from './ConflictResolver.css';
import { chosen, type Segment } from './merge';
import { useConflictResolution } from './useConflictResolution';

const CONTEXT_LINES = 2;

const context = (segment: Segment | undefined, edge: 'head' | 'tail') => {
  if (segment?.type !== 'same') return '';
  return (edge === 'head' ? segment.lines.slice(0, CONTEXT_LINES) : segment.lines.slice(-CONTEXT_LINES)).join('\n');
};

export interface ConflictResolverProps {
  projectId: string;
  candidateId: string;
  onClose(): void;
}

/** Drive の外部本文と Codexia の確定本文を、共通祖先と比べて統合し、利用者が明示的に確定する。 */
export function ConflictResolver(props: ConflictResolverProps) {
  return <Resolver key={`${props.projectId}/${props.candidateId}`} {...props} />;
}

function Resolver({ projectId, candidateId, onClose }: ConflictResolverProps) {
  const dialog = useShownModal();
  const [showBase, setShowBase] = useState(true);
  const resolution = useConflictResolution(projectId, candidateId, () => dialog.current?.close());
  const { candidate, segments, override, busy } = resolution;
  const pending = candidate?.status === 'pending';
  let number = 0;

  return (
    <Modal
      ref={dialog}
      className={styles.wide}
      dismiss={busy ? 'none' : 'request'}
      title={candidate ? `Driveとの違いを解決：${candidate.title}` : 'Driveとの違いを解決'}
      description="確定するまで原稿は変わりません。確定すると、下の全文が新しいRevisionになります。"
      onClose={onClose}
      footer={
        <>
          <Button type="button" tone="outline" disabled={busy} onClick={() => dialog.current?.close()}>
            閉じる
          </Button>
          <Button type="button" disabled={!resolution.ready || busy} onClick={() => void resolution.apply()}>
            {busy ? '確定しています…' : 'この本文で確定'}
          </Button>
        </>
      }
    >
      {candidate || resolution.error ? null : <StatusMessage role="status">差分を読み込んでいます。</StatusMessage>}
      {resolution.error ? (
        <>
          <StatusMessage role="alert" tone="error" frame="notice">
            {resolution.error}
          </StatusMessage>
          <Button type="button" tone="outline" size="compact" disabled={busy} onClick={resolution.reload}>
            再読み込み
          </Button>
        </>
      ) : null}
      {resolution.notice ? (
        <StatusMessage role="status" frame="notice">
          {resolution.notice}
        </StatusMessage>
      ) : null}
      {candidate && !pending ? (
        <StatusMessage role="status" frame="notice">
          この外部本文はすでに処理されています。同期の状態を確認してください。
        </StatusMessage>
      ) : null}
      {candidate && pending ? (
        <>
          <div className={styles.summary}>
            <p role="status">
              {override
                ? '全文を直接編集しています。'
                : resolution.unresolved
                  ? `未選択の競合が${resolution.unresolved}件あります。`
                  : '全文を確認して確定してください。'}
            </p>
            {candidate.base ? (
              <label>
                <input type="checkbox" checked={showBase} onChange={event => setShowBase(event.target.checked)} /> 共通祖先を表示
              </label>
            ) : (
              <p>共通祖先がないため、違いはすべて選択してください。</p>
            )}
          </div>
          {segments.map((segment, index) => {
            if (segment.type === 'same') return null;
            number += 1;
            return (
              <ChangeCard
                key={segment.key}
                number={number}
                change={segment}
                choice={chosen(segment, resolution.choices)}
                before={context(segments[index - 1], 'tail')}
                after={context(segments[index + 1], 'head')}
                showBase={showBase}
                disabled={busy || Boolean(override)}
                onChoose={choice => resolution.choose(segment.key, choice)}
              />
            );
          })}
          <section className={styles.preview} aria-label="統合後の全文">
            <h3 className={styles.heading}>統合後の全文{resolution.unresolved && !override ? '（未選択の箇所はCodexiaの本文）' : ''}</h3>
            {resolution.staleOverride ? (
              <>
                <StatusMessage role="alert" tone="error" frame="notice">
                  直接編集した全文は、更新前の内容を元にしています。上の差分を確認し、この全文を使うか、編集を破棄してください。
                </StatusMessage>
                <Button type="button" tone="outline" size="compact" onClick={resolution.acceptOverride}>
                  この全文を使う
                </Button>
              </>
            ) : null}
            {override ? (
              <textarea
                className={styles.editor}
                aria-label="統合後の全文を編集"
                rows={20}
                value={override.markdown}
                disabled={busy}
                onChange={event => resolution.editWhole(event.target.value)}
              />
            ) : (
              <pre className={styles.text}>{resolution.markdown}</pre>
            )}
            <div className={styles.choices}>
              {override ? (
                <Button type="button" tone="outline" size="compact" disabled={busy} onClick={resolution.discardOverride}>
                  直接編集を破棄して差分の選択に戻る
                </Button>
              ) : (
                <Button
                  type="button"
                  tone="outline"
                  size="compact"
                  disabled={busy || resolution.unresolved > 0}
                  onClick={() => resolution.editWhole(resolution.markdown)}
                >
                  全文を直接編集
                </Button>
              )}
            </div>
          </section>
        </>
      ) : null}
    </Modal>
  );
}
