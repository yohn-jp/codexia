import { Button } from '../../ui/Button';
import * as styles from './ConflictResolver.css';
import { type Change, type ChangeKind, type Choice, chosenLines } from './merge';

const kindLabels: Record<ChangeKind, string> = {
  conflict: '競合：両方が変更しています',
  current: 'Codexiaだけの変更',
  external: 'Driveだけの変更',
  both: '両方で同じ変更',
};

const sideLabels = { current: 'Codexiaを採用', external: 'Driveを採用', both: '両方を残す' } as const;

function Version({ label, lines }: { label: string; lines: readonly string[] }) {
  return (
    <div className={styles.column}>
      <h4 className={styles.heading}>{label}</h4>
      <pre className={styles.text}>{lines.length ? lines.join('\n') : '（本文なし）'}</pre>
    </div>
  );
}

export interface ChangeCardProps {
  number: number;
  change: Change;
  choice: Choice | undefined;
  before: string;
  after: string;
  showBase: boolean;
  disabled: boolean;
  onChoose(choice: Choice): void;
}

export function ChangeCard({ number, change, choice, before, after, showBase, disabled, onChoose }: ChangeCardProps) {
  const title = `差分${number}　${kindLabels[change.kind]}${choice ? '' : '（未選択）'}`;
  return (
    <section className={styles.change} aria-label={title}>
      <h3 className={styles.heading}>{title}</h3>
      {before ? <pre className={styles.context}>{before}</pre> : null}
      <div className={styles.columns}>
        {showBase && change.base ? <Version label="共通祖先（最後に同期した本文）" lines={change.base} /> : null}
        <Version label="Codexiaの確定本文" lines={change.current} />
        <Version label="Driveの本文" lines={change.external} />
      </div>
      {after ? <pre className={styles.context}>{after}</pre> : null}
      <div className={styles.choices}>
        {(['current', 'external', 'both'] as const).map(side => (
          <Button
            key={side}
            type="button"
            tone={choice?.side === side ? 'primary' : 'outline'}
            size="compact"
            disabled={disabled}
            aria-pressed={choice?.side === side}
            onClick={() => onChoose({ side })}
          >
            {sideLabels[side]}
          </Button>
        ))}
        <Button
          type="button"
          tone={choice?.side === 'manual' ? 'primary' : 'outline'}
          size="compact"
          disabled={disabled}
          aria-pressed={choice?.side === 'manual'}
          onClick={() => onChoose({ side: 'manual', text: chosenLines(change, choice).join('\n') })}
        >
          手動で統合
        </Button>
      </div>
      {choice?.side === 'manual' && (
        <textarea
          className={styles.editor}
          aria-label={`差分${number}の統合後の本文`}
          rows={Math.min(12, choice.text.split('\n').length + 2)}
          value={choice.text}
          disabled={disabled}
          onChange={event => onChoose({ side: 'manual', text: event.target.value })}
        />
      )}
    </section>
  );
}
