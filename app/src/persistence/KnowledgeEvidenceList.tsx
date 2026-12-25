import { useId } from 'react';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { evidencePositionLabel, quoteSourceLabel } from './evidence-source';
import * as styles from './KnowledgeContextInspector.css';
import { knowledgeStatusLabel } from './knowledge-status-label';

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
          <p className={styles.kicker}>本文の根拠 · 最大500件</p>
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
        <p className={styles.empty}>この知識にリンクされた保存済み根拠はありません。</p>
      ) : (
        <ul className={styles.list}>
          {items.map(item => {
            const link = item.mentions.find(({ link: mention }) => mention.nodeId === nodeId)?.link;
            const path = documentLabels[item.anchor.documentId];
            const currentRevision = item.anchor.documentId === documentId && item.anchor.revisionId === revisionId;
            const source = item.quoteSource;
            const currentReference =
              currentRevision && clean && item.anchor.status === 'confirmed' && link?.status === 'confirmed' && !source?.historical;
            return (
              <li className={styles.evidence} data-selected={item.anchor.id === selectedEvidenceId} key={item.anchor.id}>
                <div className={styles.evidenceSource}>
                  <div className={styles.evidenceSourceCopy}>
                    <p className={styles.kicker}>{currentReference ? '現在の確定根拠' : '保存済み根拠'}</p>
                    <strong className={styles.evidenceTitle}>
                      {path ?? (documentsLoading ? '文書階層を照合中' : '文書名を取得できません')}
                    </strong>
                  </div>
                  <span className={styles.evidenceStatus}>根拠 · {knowledgeStatusLabel(item.anchor.status)}</span>
                </div>
                <blockquote className={styles.quote}>
                  {item.quote || '引用本文を取得できません。保存された位置とRevisionを確認してください。'}
                </blockquote>
                <dl className={styles.facts}>
                  <div className={styles.factRow}>
                    <dt className={styles.factTerm}>位置</dt>
                    <dd className={styles.factValue}>{evidencePositionLabel(item.anchor, documentId, revisionId, clean)}</dd>
                  </div>
                  <div className={styles.factRow}>
                    <dt className={styles.factTerm}>引用元</dt>
                    <dd className={styles.factValue}>{quoteSourceLabel(source)}</dd>
                  </div>
                  <div className={styles.factRow}>
                    <dt className={styles.factTerm}>知識リンク</dt>
                    <dd className={styles.factValue}>{link ? knowledgeStatusLabel(link.status) : '状態を確認できません'}</dd>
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
                  <summary className={styles.technicalSummary}>Revisionと根拠の識別情報</summary>
                  <dl className={styles.technicalList}>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>Document ID</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{item.anchor.documentId}</code>
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>Anchor ID</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{item.anchor.id}</code>
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>根拠位置のRevision ID</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{item.anchor.revisionId}</code>
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>根拠位置のUTF-16範囲</dt>
                      <dd className={styles.factValue}>
                        {item.anchor.status === 'orphaned' ? 'なし' : `${item.anchor.fromUtf16}–${item.anchor.toUtf16}`}
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>引用元のRevision ID</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{source?.revisionId ?? '不明'}</code>
                      </dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>引用元のUTF-16範囲</dt>
                      <dd className={styles.factValue}>{source ? `${source.fromUtf16}–${source.toUtf16}` : '不明'}</dd>
                    </div>
                    <div className={styles.factRow}>
                      <dt className={styles.factTerm}>引用hash</dt>
                      <dd className={styles.factValue}>
                        <code className={styles.inlineCode}>{source?.quoteSha256 ?? '不明'}</code>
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
