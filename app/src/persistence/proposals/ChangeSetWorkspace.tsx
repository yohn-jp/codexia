import { type ReactNode, useEffect, useEffectEvent, useRef } from 'react';
import { Button } from '../../ui/Button';
import * as styles from './ChangeSetWorkspace.css';

/**
 * 執筆画面を保持したまま覆う独立作業画面。下の画面は破棄しないため、IME・Undo・draft・選択・scrollは変わらない。
 * 対象の画面を見る間は隠すだけで保持し、戻ったときに確認の位置を保つ。
 */
export function ChangeSetWorkspace({ suspended, onClose, children }: { suspended: boolean; onClose(): void; children: ReactNode }) {
  const layer = useRef<HTMLElement>(null);
  const resumeAt = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (suspended) return;
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previous = resumeAt.current;
    if (previous?.isConnected) previous.focus({ preventScroll: true });
    else layer.current?.focus();
    return () => {
      // 下の画面の inert が解けてから起点へ戻す。
      queueMicrotask(() => {
        if (invoker?.isConnected && (document.activeElement === null || document.activeElement === document.body)) invoker.focus();
      });
    };
  }, [suspended]);
  // 実行中に無効化・削除されたボタンからfocusが外れても、Escは効き、下の画面のショートカットは発火しない。
  const onLooseKey = useEffectEvent((event: KeyboardEvent) => {
    if (suspended || event.target !== document.body) return;
    event.stopPropagation();
    layer.current?.focus();
    if (event.key === 'Escape' && !event.isComposing) onClose();
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onLooseKey(event);
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, []);
  return (
    <section
      ref={layer}
      className={suspended ? styles.suspended : styles.layer}
      inert={suspended}
      aria-label="ChangeSet作業画面"
      tabIndex={-1}
      onFocus={event => {
        resumeAt.current = event.target;
      }}
      onKeyDown={event => {
        // 下の画面の作業面ショートカットを、この画面から発火させない。
        event.stopPropagation();
        if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) onClose();
      }}
    >
      <header className={styles.header}>
        <Button type="button" tone="outline" size="control" onClick={onClose}>
          執筆に戻る
        </Button>
        <span className={styles.title}>ChangeSet作業画面</span>
      </header>
      <div className={styles.body}>{children}</div>
    </section>
  );
}
