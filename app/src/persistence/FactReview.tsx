import { Select } from '../ui/Field';
import { type Decision, decisionLabels, type Review, type reviewState } from './fact-review';
import * as styles from './KnowledgeContextInspector.css';

export function FactReview({
  evidenceId,
  review,
  disabled,
  save,
}: {
  disabled: boolean;
  evidenceId: string;
  review: ReturnType<typeof reviewState>;
  save: (entry: Review) => void;
}) {
  const { basis, latest, older, current } = review;
  return (
    <>
      {latest && !current && (
        <p className={styles.assertionSummary}>再確認が必要です。前回の判断は「{decisionLabels[latest.decision]}」です。</p>
      )}
      {basis ? (
        <label className={styles.field}>
          見直しの判断
          <Select
            disabled={disabled}
            value={current?.decision ?? ''}
            onChange={event => {
              const decision = event.currentTarget.value;
              if (Object.hasOwn(decisionLabels, decision)) save({ evidenceId, basis, decision: decision as Decision });
            }}
          >
            <option value="" disabled>
              未確認
            </option>
            {Object.entries(decisionLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </label>
      ) : (
        <p className={styles.guidance}>現在の根拠箇所を特定できるまで判断を保留します。</p>
      )}
      {older.length > 0 && (
        <details className={styles.technical}>
          <summary>以前の判断（新しい順）</summary>
          <p>{older.map(entry => decisionLabels[entry.decision]).join('、')}</p>
        </details>
      )}
    </>
  );
}
