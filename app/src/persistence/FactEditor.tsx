import type { Assertion } from '@codexia/persistence-contracts';
import { useState } from 'react';
import type { PersistenceAnchorView } from '../api';
import { Button } from '../ui/Button';
import { TextInput } from '../ui/Field';
import { FactImpactPreview } from './FactImpactPreview';
import { factFields, reviseFact } from './fact-fields';
import * as styles from './KnowledgeContextInspector.css';

export function FactEditor({
  assertion,
  busy,
  documentLabels,
  onOpenEvidence,
  onSave,
}: {
  assertion: Assertion;
  busy: boolean;
  documentLabels: Record<string, string>;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
  onSave: (proposition: Assertion['proposition']) => void;
}) {
  const fields = factFields(assertion.proposition);
  const [name, setName] = useState(fields?.name ?? '');
  const [value, setValue] = useState(fields?.value ?? '');
  const confirmed = assertion.status === 'confirmed';
  if (!fields || (!confirmed && assertion.status !== 'proposed')) return null;
  const next = reviseFact(assertion.proposition, name, value);
  return (
    <details className="kci__edit-disclosure">
      <summary>項目と値を編集</summary>
      <form
        className={styles.form}
        onSubmit={event => {
          event.preventDefault();
          if (next && !busy && !confirmed) onSave(next);
        }}
      >
        <label className={styles.field}>
          設定項目
          <TextInput value={name} placeholder="出生地" required onChange={event => setName(event.currentTarget.value)} />
        </label>
        <label className={styles.field}>
          設定値
          <TextInput value={value} placeholder="王都" required onChange={event => setValue(event.currentTarget.value)} />
        </label>
        <p className={styles.guidance}>現在の命題「{String(assertion.proposition.statement)}」</p>
        {next ? (
          <p className={styles.assertionSummary}>保存後「{next.statement}」</p>
        ) : (
          <p className={styles.guidance}>項目と値を入力してください。区切りを含めて4,000文字以内で変更できます。</p>
        )}
        {confirmed ? (
          next && (
            <FactImpactPreview
              key={JSON.stringify([name, value])}
              projectId={assertion.projectId}
              assertionId={assertion.id}
              busy={busy}
              documentLabels={documentLabels}
              onOpenEvidence={onOpenEvidence}
              onSave={() => onSave(next)}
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
