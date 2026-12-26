import type { Assertion } from '@codexia/persistence-contracts';
import { useState } from 'react';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { TextInput } from '../ui/Field';
import { FactImpactPreview } from './FactImpactPreview';
import { type FactDraft, factFields, reviseFact } from './fact-fields';
import * as styles from './KnowledgeContextInspector.css';

const noReviews: NonNullable<FactDraft['reviews']> = [];

export function FactEditor({
  assertion,
  draft,
  onDraft,
  busy,
  canEdit,
  evidenceVersion,
  documentLabels,
  onOpenEvidence,
  onSave,
}: {
  assertion: Assertion;
  draft: FactDraft | undefined;
  onDraft: (edit: FactDraft | null) => void;
  busy: boolean;
  canEdit: boolean;
  evidenceVersion: object;
  documentLabels: Record<string, string>;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
  onSave: (proposition: Assertion['proposition'], reviews?: FactDraft['reviews'], reviewsVersion?: number | null) => void;
}) {
  const fields = factFields(assertion.proposition);
  const confirmed = assertion.status === 'confirmed';
  const [expanded, setExpanded] = useState(Boolean(draft?.preview));
  const [showSaved, setShowSaved] = useState(false);
  const editable = canEdit && fields !== null && (confirmed || assertion.status === 'proposed');
  if (draft && (!editable || draft.version !== assertion.version))
    return (
      <div className={styles.item}>
        <p role="status">命題が更新されました。以前の下書きは反映していません。</p>
        <p className={styles.assertionSummary}>
          {draft.name}：{draft.value}
        </p>
        <Button type="button" disabled={busy} onClick={() => onDraft(null)}>
          以前の下書きを破棄
        </Button>
      </div>
    );
  if (!editable) return null;
  const { name, value } = draft ?? fields;
  const next = reviseFact(assertion.proposition, name, value);
  return (
    <details className="kci__edit-disclosure" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span>項目と値を編集</span>
        {draft ? '（下書きあり）' : ''}
      </summary>
      <form
        className={styles.form}
        onSubmit={event => {
          event.preventDefault();
          if (next && !busy && !confirmed) onSave(next);
        }}
      >
        <label className={styles.field}>
          設定項目
          <TextInput
            disabled={busy}
            value={name}
            placeholder="出生地"
            required
            onChange={event => onDraft({ version: assertion.version, name: event.currentTarget.value, value })}
          />
        </label>
        <label className={styles.field}>
          設定値
          <TextInput
            disabled={busy}
            value={value}
            placeholder="王都"
            required
            onChange={event => onDraft({ version: assertion.version, name, value: event.currentTarget.value })}
          />
        </label>
        {draft ? (
          <Button type="button" disabled={busy} tone="quiet" onClick={() => onDraft(null)}>
            入力を元に戻す
          </Button>
        ) : null}
        <p className={styles.guidance}>現在の命題「{String(assertion.proposition.statement)}」</p>
        {next ? (
          <p className={styles.assertionSummary}>保存後「{next.statement}」</p>
        ) : (
          <p className={styles.guidance}>項目と値を入力してください。区切りを含めて4,000文字以内で変更できます。</p>
        )}
        {!draft && (
          <FactImpactPreview
            key="saved"
            proposition={assertion.proposition}
            projectId={assertion.projectId}
            assertionId={assertion.id}
            busy={busy}
            active={showSaved}
            onRequest={() => setShowSaved(true)}
            evidenceVersion={evidenceVersion}
            documentLabels={documentLabels}
            onOpenEvidence={onOpenEvidence}
          />
        )}
        {confirmed ? (
          next && (
            <FactImpactPreview
              key={JSON.stringify([name, value])}
              proposition={next}
              projectId={assertion.projectId}
              assertionId={assertion.id}
              busy={busy}
              active={Boolean(draft?.preview)}
              onRequest={() => onDraft({ name, value, version: assertion.version, preview: true })}
              evidenceVersion={evidenceVersion}
              documentLabels={documentLabels}
              onOpenEvidence={onOpenEvidence}
              onSave={(reviews, reviewsVersion) => onSave(next, reviews, reviewsVersion)}
              unsaved={{
                reviews: draft?.reviews ?? noReviews,
                version: draft?.reviewsVersion ?? null,
                record: (review, reviewsVersion) => {
                  if (!draft) return;
                  const others = draft.reviews?.filter(item => item.evidenceId !== review.evidenceId) ?? [];
                  onDraft({ ...draft, reviews: [...others, review], reviewsVersion });
                },
              }}
            />
          )
        ) : (
          <Button type="submit" className={styles.button} disabled={busy || !next}>
            変更を候補として保存
          </Button>
        )}
      </form>
    </details>
  );
}
