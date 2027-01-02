import type { Assertion } from '@codexia/persistence-contracts';
import { useId, useRef, useState } from 'react';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { TextInput } from '../ui/Field';
import { Modal } from '../ui/Modal';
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
  canWrite,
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
  /** Without write permission the saved impact stays readable; drafts, decisions and saving do not. */
  canWrite: boolean;
  evidenceVersion: object;
  documentLabels: Record<string, string>;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
  onSave: (proposition: Assertion['proposition'], reviews?: FactDraft['reviews'], reviewsVersion?: number | null) => void;
}) {
  const fields = factFields(assertion.proposition);
  const confirmed = assertion.status === 'confirmed';
  const dialog = useRef<HTMLDialogElement>(null);
  const formId = useId();
  const [showSaved, setShowSaved] = useState(false);
  const savedImpact = (
    <FactImpactPreview
      key="saved"
      proposition={assertion.proposition}
      projectId={assertion.projectId}
      assertionId={assertion.id}
      busy={busy || !canWrite}
      active={showSaved}
      onRequest={() => setShowSaved(true)}
      evidenceVersion={evidenceVersion}
      documentLabels={documentLabels}
      onOpenEvidence={onOpenEvidence}
    />
  );
  if (!canWrite)
    return (
      <>
        {draft ? (
          <p className={styles.guidance}>
            {draft.version === assertion.version ? '保持している下書き' : '命題が更新されました。以前の版の下書き'}: {draft.name}：
            {draft.value}
          </p>
        ) : null}
        {confirmed || assertion.status === 'proposed' ? savedImpact : null}
      </>
    );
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
    <>
      <div className={styles.actions}>
        <Button
          type="button"
          tone="outline"
          size="compact"
          disabled={busy}
          aria-haspopup="dialog"
          onClick={() => dialog.current?.showModal()}
        >
          項目と値を編集
        </Button>
        {draft ? (
          <Button type="button" disabled={busy} tone="quiet" onClick={() => onDraft(null)}>
            入力を元に戻す
          </Button>
        ) : null}
      </div>
      {draft ? (
        <p className={styles.guidance}>
          下書き: {name}：{value}
        </p>
      ) : null}
      <Modal
        ref={dialog}
        title="項目と値を編集"
        description={`現在の命題「${String(assertion.proposition.statement)}」`}
        footer={
          <>
            <Button type="button" disabled={busy} tone="outline" onClick={() => dialog.current?.close()}>
              閉じる（下書き保持）
            </Button>
            <Button type="submit" form={formId} disabled={busy || !next}>
              {confirmed ? '変更の影響を確認' : '変更を候補として保存'}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className={styles.form}
          onSubmit={event => {
            event.preventDefault();
            if (!next || busy) return;
            if (confirmed) onDraft({ name, value, version: assertion.version, preview: true });
            else onSave(next);
            dialog.current?.close();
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
          {next ? (
            <p className={styles.assertionSummary}>保存後「{next.statement}」</p>
          ) : (
            <p className={styles.guidance}>項目と値を入力してください。区切りを含めて4,000文字以内で変更できます。</p>
          )}
        </form>
      </Modal>
      {!draft && savedImpact}
      {confirmed && next !== null && draft?.preview === true && (
        <FactImpactPreview
          key={JSON.stringify([name, value])}
          proposition={next}
          projectId={assertion.projectId}
          assertionId={assertion.id}
          busy={busy}
          active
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
      )}
    </>
  );
}
