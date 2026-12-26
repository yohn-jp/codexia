import { reviewBasis } from '@codexia/contracts/fact-review';
import type { Assertion } from '@codexia/persistence-contracts';
import { useMemo } from 'react';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { quoteSourceLabel, revealableEvidence } from './evidence-source';
import { FactReview } from './FactReview';
import { groupImpact } from './fact-impact';
import { type Review, reviewState, reviewsByEvidence } from './fact-review';
import * as styles from './KnowledgeContextInspector.css';
import { evidenceRoles, useAssertionEvidence } from './useAssertionEvidence';
import { useFactReviews } from './useFactReviews';

export function FactImpactPreview({
  proposition,
  projectId,
  assertionId,
  active,
  onRequest,
  evidenceVersion,
  documentLabels,
  onOpenEvidence,
  busy,
  onSave,
  unsaved,
}: {
  proposition: Assertion['proposition'];
  projectId: string;
  assertionId: string;
  active: boolean;
  onRequest: () => void;
  evidenceVersion: object;
  documentLabels: Record<string, string>;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
  busy: boolean;
  /** Receives the decisions on the unsaved change that still match what the review shows. */
  onSave?: (reviews: Review[], reviewsVersion: number | null) => void;
  /** Present for a change that is not saved yet: its decisions stay with the draft. */
  unsaved?: { reviews: readonly Review[]; version: number | null; record: (review: Review, version: number | null) => void };
}) {
  const {
    entries,
    digest,
    version,
    save,
    saving,
    error,
    readFailed,
    retry: retryReviews,
  } = useFactReviews(projectId, assertionId, proposition, active, evidenceVersion);
  const history = useMemo(() => reviewsByEvidence(entries), [entries]);
  const { rows, retry } = useAssertionEvidence(projectId, assertionId, evidenceVersion, active);
  const result = useMemo(() => {
    if (!Array.isArray(rows)) return rows;
    const candidates = rows.map(({ link, evidence }) => {
      const basis = digest && evidence && revealableEvidence(evidence) ? reviewBasis(digest, link.role, evidence.anchor) : null;
      const draft = unsaved?.reviews.find(review => review.evidenceId === link.evidenceId);
      return { link, evidence, review: reviewState(history.get(link.evidenceId) ?? [], basis, draft) };
    });
    const decided = candidates.flatMap(({ link, review }) => {
      const current = unsaved?.reviews.find(item => item.evidenceId === link.evidenceId);
      return current && review.current === current ? [current] : [];
    });
    return { ...groupImpact(candidates), count: candidates.length, decided };
  }, [rows, digest, history, unsaved?.reviews]);
  const record = unsaved ? (review: Review) => unsaved.record(review, version) : save;
  const disabled = busy || saving;
  if (!result && active) return <p role="status">関連する本文を調べています。</p>;
  if (!result || result === 'error')
    return (
      <>
        {result === 'error' && <p role="alert">見直し候補を取得できませんでした。</p>}
        <Button type="button" className={styles.button} onClick={active ? retry : onRequest}>
          {result === 'error' ? '再試行' : onSave ? '変更の影響を確認' : '保存済みの設定を見直す'}
        </Button>
      </>
    );

  if (digest === undefined)
    return readFailed ? (
      <>
        <p role="alert">判断を読み込めませんでした。</p>
        <Button type="button" className={styles.button} onClick={retryReviews}>
          再試行
        </Button>
      </>
    ) : (
      <p role="status">判断を読み込んでいます。</p>
    );

  return (
    <section aria-label="見直し候補" className={styles.section}>
      <p role="status" className={styles.assertionSummary}>
        見直し候補 · {result.documents.size}文書
      </p>
      <p className={styles.guidance}>この命題に直接結び付けた根拠だけを表示します。未登録の場面は含みません。</p>
      <p className={styles.guidance}>
        {unsaved ? '変更案への判断は、変更を保存すると記録します。' : '判断は作品とともに保存します。'}
        設定や根拠の内容が変わると再確認が必要です。
      </p>
      {Boolean(error) && <p role="alert">{error}</p>}
      {result.count >= 500 && <p className={styles.guidance}>取得上限の500件を表示しています。</p>}
      {result.missing.length > 0 && <p className={styles.guidance}>参照先不明の根拠が{result.missing.length}件あります。</p>}
      {result.missing.map(({ link, review }) => (
        <div key={link.evidenceId} className={styles.item}>
          <p>{evidenceRoles[link.role]} · 参照先不明</p>
          <FactReview evidenceId={link.evidenceId} review={review} disabled={disabled} save={record} />
        </div>
      ))}
      {[...result.documents].map(([id, rows]) => (
        <details className={styles.item} key={id}>
          <summary>
            {documentLabels[id] ?? '文書名を確認できません'} · {rows.length}件
            {` · 未確認・要修正 ${rows.filter(row => row.review.pending).length}件`}
          </summary>
          {rows.map(({ link, evidence, review }) =>
            evidence ? (
              <div key={link.evidenceId}>
                <p className={styles.guidance}>
                  {evidenceRoles[link.role]} · {quoteSourceLabel(evidence.quoteSource)}
                </p>
                <Button
                  type="button"
                  tone="quiet"
                  className={`${styles.button} ${styles.quoteAction}`}
                  onClick={() => onOpenEvidence(evidence)}
                >
                  {revealableEvidence(evidence) ? '原稿を開く' : '引用と位置を確認'} · {evidence.quote || '引用なし'}
                </Button>
                <FactReview evidenceId={link.evidenceId} review={review} disabled={disabled} save={record} />
              </div>
            ) : null,
          )}
        </details>
      ))}
      {onSave !== undefined && (
        <>
          <p className={styles.guidance}>保存すると確定済みの命題を置き換え、候補に戻します。本文は変更しません。</p>
          <Button type="button" disabled={busy} className={styles.button} onClick={() => onSave(result.decided, unsaved?.version ?? null)}>
            変更を候補として保存
          </Button>
        </>
      )}
    </section>
  );
}
