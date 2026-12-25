import type { EvidenceRole } from '@codexia/persistence-contracts';
import { useEffect, useState } from 'react';
import { api, type PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { Select } from '../ui/Field';
import { quoteSourceLabel, revealableEvidence } from './evidence-source';
import * as styles from './KnowledgeContextInspector.css';

const roles: Record<EvidenceRole, string> = {
  supports: '支持',
  contradicts: '反証',
  quotes: '引用',
  context: '文脈',
};

type EvidenceRows = Awaited<ReturnType<typeof api.persistenceAssertionEvidence>>['evidence'];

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
  const [read, setRead] = useState<{ version: object; rows: EvidenceRows | 'error' } | null>(null);
  const rows = read?.version === version ? read.rows : null;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.persistenceAssertionEvidence(projectId, assertionId, signal).then(
      result => {
        if (!signal.aborted) setRead({ version, rows: result.evidence });
      },
      () => {
        if (!signal.aborted) setRead({ version, rows: 'error' });
      },
    );
    return () => controller.abort();
  }, [open, projectId, assertionId, version]);

  return (
    <details
      open={open}
      onToggle={event => {
        onOpenChange(event.currentTarget.open);
        if (!event.currentTarget.open) setRead(null);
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
                    if (typeof role !== 'string' || !Object.hasOwn(roles, role)) return;
                    onLink(selected, role as EvidenceRole);
                  }}
                >
                  <p className={styles.guidance}>選択中の根拠「{selected.quote}」</p>
                  <label className={styles.field}>
                    根拠の役割
                    <Select name="role" required defaultValue="">
                      <option value="">選択してください</option>
                      {Object.entries(roles).map(([value, label]) => (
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
                      {roles[link.role]} · {documentLabels[evidence.anchor.documentId] ?? '文書名を確認できません'}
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
                    {roles[link.role]} · 参照先の根拠が見つかりません。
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
