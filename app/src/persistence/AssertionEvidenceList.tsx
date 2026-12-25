import type { EvidenceRole } from '@codexia/persistence-contracts';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { Select } from '../ui/Field';
import { quoteSourceLabel, revealableEvidence } from './evidence-source';
import * as styles from './KnowledgeContextInspector.css';

import { evidenceRoles, useAssertionEvidence } from './useAssertionEvidence';

export function AssertionEvidenceList({
  projectId,
  assertionId,
  documentLabels,
  version,
  open,
  onOpenChange,
  selected,
  busy,
  onLink,
  onOpenEvidence,
}: {
  projectId: string;
  assertionId: string;
  documentLabels: Record<string, string>;
  selected?: PersistenceAnchorView | undefined;
  busy: boolean;
  onLink: (item: PersistenceAnchorView, role: EvidenceRole) => void;
  /** A new value means the links or the quoted manuscript may have changed: what was read before is not shown. */
  version: object;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
}) {
  const { rows } = useAssertionEvidence(projectId, assertionId, version, open);

  return (
    <details
      open={open}
      onToggle={event => {
        onOpenChange(event.currentTarget.open);
      }}
    >
      <summary className={styles.technicalSummary}>関連する根拠を確認</summary>
      {open === true && (
        <>
          {rows === null && <p role="status">根拠を読み込んでいます。</p>}
          {rows === 'error' && <p role="alert">根拠を取得できませんでした。閉じて開き直すと再試行できます。</p>}
          {Array.isArray(rows) && (
            <>
              <p className={styles.guidance}>
                {rows.length === 0
                  ? '関連する根拠はありません。'
                  : rows.length >= 500
                    ? '取得上限の500件を表示しています。'
                    : `根拠 ${rows.length}件`}
              </p>
              {selected && rows.length < 500 && !rows.some(row => row.link.evidenceId === selected.anchor.id) && (
                <form
                  key={selected.anchor.id}
                  className={styles.form}
                  onSubmit={event => {
                    event.preventDefault();
                    const role = new FormData(event.currentTarget).get('role');
                    if (typeof role !== 'string' || !Object.hasOwn(evidenceRoles, role)) return;
                    onLink(selected, role as EvidenceRole);
                  }}
                >
                  <p className={styles.guidance}>選択中の根拠「{selected.quote}」</p>
                  <label className={styles.field}>
                    根拠の役割
                    <Select name="role" required defaultValue="">
                      <option value="">選択してください</option>
                      {Object.entries(evidenceRoles).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <Button type="submit" disabled={busy} className={styles.button}>
                    この命題に根拠を追加
                  </Button>
                </form>
              )}
              {rows.map(({ link, evidence }) =>
                evidence ? (
                  <div key={`${link.evidenceId}:${link.role}`} className={styles.item}>
                    <p className={styles.assertionSummary}>
                      {evidenceRoles[link.role]} · {documentLabels[evidence.anchor.documentId] ?? '文書名を確認できません'}
                    </p>
                    <Button
                      type="button"
                      tone="quiet"
                      size="compact"
                      className={`${styles.button} ${styles.quoteAction}`}
                      onClick={() => onOpenEvidence(evidence)}
                    >
                      {revealableEvidence(evidence) ? '根拠を原稿で確認' : '引用と位置を確認'}
                      {evidence.quote ? ` · ${evidence.quote}` : ''}
                    </Button>
                    <p className={styles.technicalText}>引用元 · {quoteSourceLabel(evidence.quoteSource)}</p>
                    <details className={styles.technical}>
                      <summary className={styles.technicalSummary}>根拠の識別情報</summary>
                      <p className={styles.technicalText}>
                        引用元Revision <code className={styles.inlineCode}>{evidence.quoteSource?.revisionId ?? '不明'}</code> · 根拠{' '}
                        <code className={styles.inlineCode}>{evidence.anchor.id}</code>
                      </p>
                    </details>
                  </div>
                ) : (
                  <p key={`${link.evidenceId}:${link.role}`} className={styles.guidance}>
                    {evidenceRoles[link.role]} · 参照先の根拠が見つかりません。
                  </p>
                ),
              )}
            </>
          )}
        </>
      )}
    </details>
  );
}
