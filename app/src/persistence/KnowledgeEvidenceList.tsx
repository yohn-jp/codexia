import { useId } from 'react';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import * as styles from './KnowledgeContextInspector.css';

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    proposed: '候補',
    confirmed: '確認済み',
    ambiguous: '曖昧',
    candidate: '候補',
    needs_review: '要確認',
    orphaned: '孤立',
    stale: '古い状態',
    rejected: '却下',
    retired: '退役',
  };
  return `${status} · ${labels[status] ?? '状態を確認'}`;
}

function revisionLabel(item: PersistenceAnchorView, documentId?: string, revisionId?: string, clean = false): string {
  if (item.anchor.documentId !== documentId || item.anchor.revisionId !== revisionId) return '過去または別文書の保存済みRevision';
  return clean ? '表示中の保存済みRevision' : '保存済みRevision · 原稿に未保存の変更あり';
}

export function KnowledgeEvidenceList({
  nodeId,
  items,
  documentLabels,
  documentsLoading,
  documentsError,
  documentId,
  revisionId,
  clean,
  selectedEvidenceId,
  onOpenEvidence,
}: {
  nodeId: string;
  items: PersistenceAnchorView[];
  documentLabels: Readonly<Record<string, string>>;
  documentsLoading: boolean;
  documentsError: string;
  documentId?: string;
  revisionId?: string;
  clean: boolean;
  selectedEvidenceId: string;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
}) {
  const uniqueElementId = useId();
  return (
    <section className={styles.section} aria-labelledby={`${uniqueElementId}-kci-evidence-heading`}>
      <div className={styles.sectionHeading}>
        <div className={styles.headingCopy}>
          <p className={styles.kicker}>Text Anchor · 最大500件</p>
          <h4 id={`${uniqueElementId}-kci-evidence-heading`} className={styles.headingTitle}>
            根拠・引用
          </h4>
        </div>
        <span className={styles.count}>{items.length}件</span>
      </div>
      {Boolean(documentsLoading) && (
        <p className={styles.loading} role="status">
          文書階層を照合しています。
        </p>
      )}
      {Boolean(documentsError) && (
        <p className={styles.statusNote}>文書階層を取得できませんでした。文書IDとRevisionを使って照合できます。</p>
      )}
      {items.length === 0 ? (
        <p className={styles.empty}>このKnowledgeにリンクされた保存済み根拠はありません。</p>
      ) : (
        <ul className={styles.list}>
          {items.map(item => {
            const link = item.mentions.find(({ link: mention }) => mention.nodeId === nodeId)?.link;
            const path = documentLabels[item.anchor.documentId];
            const currentRevision = item.anchor.documentId === documentId && item.anchor.revisionId === revisionId;
            const currentReference = currentRevision && clean && item.anchor.status === 'confirmed' && link?.status === 'confirmed';
            return (
              <li className={styles.evidence} data-selected={item.anchor.id === selectedEvidenceId} key={item.anchor.id}>
                <div className={styles.evidenceSource}>
                  <div className={styles.evidenceSourceCopy}>
                    <p className={styles.kicker}>{currentReference ? '現在の確定根拠' : '保存済み根拠'}</p>
                    <strong className={styles.evidenceTitle}>
                      {path ?? (documentsLoading ? '文書階層を照合中' : '文書名を取得できません')}
                    </strong>
                  </div>
                  <span className={styles.evidenceStatus}>Anchor · {statusLabel(item.anchor.status)}</span>
                </div>
                <blockquote className={styles.quote}>
                  {item.quote || '引用本文を取得できません。保存された位置とRevisionを確認してください。'}
                </blockquote>
                <dl className={styles.facts}>
                  <div className={styles.factRow}>
                    <dt className={styles.factTerm}>位置</dt>
                    <dd className={styles.factValue}>{revisionLabel(item, documentId, revisionId, clean)}</dd>
                  </div>
                  <div className={styles.factRow}>
                    <dt className={styles.factTerm}>Knowledgeリンク</dt>
                    <dd className={styles.factValue}>{link ? statusLabel(link.status) : '状態を確認できません'}</dd>
                  </div>
                </dl>
                {item.anchor.id === selectedEvidenceId && <p className={styles.selectedNote}>原稿の根拠選択で選ばれています。</p>}
                <Button
                  type="button"
                  tone="quiet"
                  size="compact"
                  className={`${styles.button} ${styles.quoteAction}`}
                  data-ux-control="KNO-02.A"
                  onClick={() => onOpenEvidence(item)}
                >
                  {currentReference ? '現在の原稿で位置を確認' : '引用と位置を確認'}
                </Button>
                <details className={`${styles.technical} ${styles.technicalFull}`}>
                  <summary className={styles.technicalSummary}>RevisionとAnchorの識別情報</summary>
                  <dl className={styles.technicalList}>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>Document ID</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{item.anchor.documentId}</code>
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>Revision ID</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{item.anchor.revisionId}</code>
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>Anchor ID</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{item.anchor.id}</code>
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>UTF-16範囲</dt>
                      <dd className={styles.factValue}>
                        {item.anchor.fromUtf16}–{item.anchor.toUtf16}
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>引用hash</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{item.anchor.quoteSha256}</code>
                      </dd>
                    </div>
                  </dl>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
