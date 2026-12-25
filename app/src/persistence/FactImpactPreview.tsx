import { useMemo } from 'react';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { quoteSourceLabel, revealableEvidence } from './evidence-source';
import { groupImpact } from './fact-impact';
import * as styles from './KnowledgeContextInspector.css';
import { evidenceRoles, useAssertionEvidence } from './useAssertionEvidence';

export function FactImpactPreview({
  projectId,
  assertionId,
  active,
  onRequest,
  evidenceVersion,
  documentLabels,
  onOpenEvidence,
  busy,
  onSave,
}: {
  projectId: string;
  assertionId: string;
  active: boolean;
  onRequest: () => void;
  evidenceVersion: object;
  documentLabels: Record<string, string>;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
  busy: boolean;
  onSave: () => void;
}) {
  const { rows, retry } = useAssertionEvidence(projectId, assertionId, evidenceVersion, active);
  const result = useMemo(() => (Array.isArray(rows) ? { ...groupImpact(rows), count: rows.length } : rows), [rows]);
  if (!result && active) return <p role="status">関連する本文を調べています。</p>;
  if (!result || result === 'error')
    return (
      <>
        {result === 'error' && <p role="alert">見直し候補を取得できませんでした。</p>}
        <Button type="button" className={styles.button} onClick={active ? retry : onRequest}>
          {result === 'error' ? '再試行' : '変更の影響を確認'}
        </Button>
      </>
    );

  return (
    <section aria-label="見直し候補" className={styles.section}>
      <p role="status" className={styles.assertionSummary}>
        見直し候補 · {result.documents.size}文書
      </p>
      <p className={styles.guidance}>この命題に直接結び付けた根拠だけを表示します。未登録の場面は含みません。</p>
      {result.count >= 500 && <p className={styles.guidance}>取得上限の500件を表示しています。</p>}
      {result.missing.length > 0 && <p className={styles.guidance}>参照先不明の根拠が{result.missing.length}件あります。</p>}
      {[...result.documents].map(([id, rows]) => (
        <details className={styles.item} key={id}>
          <summary>
            {documentLabels[id] ?? '文書名を確認できません'} · {rows.length}件
          </summary>
          {rows.map(({ link, evidence }) =>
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
              </div>
            ) : null,
          )}
        </details>
      ))}
      <p className={styles.guidance}>保存すると確定済みの命題を置き換え、候補に戻します。本文は変更しません。</p>
      <Button type="button" disabled={busy} className={styles.button} onClick={onSave}>
        変更を候補として保存
      </Button>
    </section>
  );
}
