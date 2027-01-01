import type { TextChange } from '@codexia/persistence-contracts';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { diffMark } from '../../ui/diff-mark.css';
import * as styles from './DocumentDiff.css';

export type DiffView = 'inline' | 'split' | 'final';

export const DIFF_VIEWS: readonly { view: DiffView; label: string }[] = [
  { view: 'inline', label: '原稿内の差分' },
  { view: 'split', label: '左右で比較' },
  { view: 'final', label: '完成形' },
];

interface Segment {
  /** 直前までの変更されない本文。 */
  kept: string;
  removed: string;
  inserted: string;
}

/** 基準本文の昇順・非重複の変更を、表示順の区間に分ける。 */
function segments(before: string, changes: readonly TextChange[]) {
  let offset = 0;
  const parts: Segment[] = [];
  for (const change of changes) {
    parts.push({
      kept: before.slice(offset, change.fromUtf16),
      removed: before.slice(change.fromUtf16, change.toUtf16),
      inserted: change.insert,
    });
    offset = change.toUtf16;
  }
  return { parts, rest: before.slice(offset) };
}

function Pane({ before, changes, side }: { before: string; changes: readonly TextChange[]; side: DiffView | 'before' }) {
  const { parts, rest } = segments(before, changes);
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: The manuscript scrolls, so keyboard users must be able to focus it (WCAG 2.1.1).
    <pre className={styles.text} tabIndex={0}>
      {parts.map((part, index) => (
        // 変更は提案内で不変のため、順番が識別子になる。
        // biome-ignore lint/suspicious/noArrayIndexKey: The change list of a ChangeSet is immutable.
        <span key={index}>
          {part.kept}
          <span data-change={index} className={styles.anchor}>
            {(side === 'inline' || side === 'before') && part.removed !== '' && <del className={diffMark.remove}>{part.removed}</del>}
            {side !== 'before' && part.inserted !== '' && <ins className={diffMark.add}>{part.inserted}</ins>}
            {side === 'final' && part.inserted === '' && <span className={styles.removedHere}>（削除位置）</span>}
          </span>
        </span>
      ))}
      {rest}
    </pre>
  );
}

/** 検証済みの基準本文へ提案の全変更を非破壊で投影する。本文・承認状態は変えない。 */
export function DocumentDiff({
  view,
  before,
  changes,
  label,
}: {
  view: DiffView;
  before: string;
  changes: readonly TextChange[];
  label: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(0);
  const reveal = (index: number) => {
    for (const anchor of container.current?.querySelectorAll(`[data-change="${index}"]`) ?? [])
      anchor.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  // 表示方式を切り替えても、確認していた変更箇所を保つ。
  const revealCurrent = useEffectEvent(() => {
    if (position > 0) reveal(position);
  });
  // view の変更そのものが再表示の要求である。
  useEffect(() => revealCurrent(), [view]);
  const move = (index: number) => {
    setPosition(index);
    reveal(index);
  };
  return (
    <section aria-label={label} ref={container}>
      {view === 'final' && <p className={styles.notice}>未適用の完成形です。原稿はまだ変わっていません。</p>}
      {changes.length > 1 && (
        <div className={styles.navigation}>
          <Button type="button" tone="outline" size="dense" disabled={position === 0} onClick={() => move(position - 1)}>
            前の変更
          </Button>
          <span aria-live="polite">
            変更 {position + 1} / {changes.length}
          </span>
          <Button type="button" tone="outline" size="dense" disabled={position >= changes.length - 1} onClick={() => move(position + 1)}>
            次の変更
          </Button>
          <div className={styles.ruler}>
            {changes.map((change, index) => (
              <button
                key={JSON.stringify([change.fromUtf16, change.toUtf16, change.insert])}
                type="button"
                className={styles.tick}
                aria-label={`変更${index + 1}へ移動`}
                aria-current={position === index}
                // biome-ignore lint/style/noInlineStyles: The tick position is measured from the manuscript at runtime.
                style={{ insetInlineStart: `${(change.fromUtf16 / Math.max(before.length, 1)) * 100}%` }}
                onClick={() => move(index)}
              />
            ))}
          </div>
        </div>
      )}
      {view === 'split' ? (
        <div className={styles.split}>
          <div>
            <h5 className={styles.heading}>変更前</h5>
            <Pane before={before} changes={changes} side="before" />
          </div>
          <div>
            <h5 className={styles.heading}>変更後（未適用）</h5>
            <Pane before={before} changes={changes} side="split" />
          </div>
        </div>
      ) : (
        <Pane before={before} changes={changes} side={view} />
      )}
    </section>
  );
}
