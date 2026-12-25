import type { Assertion } from '@codexia/persistence-contracts';
import { useState } from 'react';
import { Button } from '../ui/Button';
import { TextInput } from '../ui/Field';
import { factFields, reviseFact } from './fact-fields';
import * as styles from './KnowledgeContextInspector.css';

export function FactEditor({
  assertion,
  busy,
  onSave,
}: {
  assertion: Assertion;
  busy: boolean;
  onSave: (proposition: Assertion['proposition']) => void;
}) {
  const fields = factFields(assertion.proposition);
  const [name, setName] = useState(fields?.name ?? '');
  const [value, setValue] = useState(fields?.value ?? '');
  if (!fields || assertion.status !== 'proposed') return null;
  const next = reviseFact(assertion.proposition, name, value);
  return (
    <details className="kci__edit-disclosure">
      <summary>項目と値を編集</summary>
      <form
        className={styles.form}
        onSubmit={event => {
          event.preventDefault();
          if (next && !busy) onSave(next);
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
        <Button type="submit" className={styles.button} disabled={busy || !next}>
          変更を候補として保存
        </Button>
      </form>
    </details>
  );
}
