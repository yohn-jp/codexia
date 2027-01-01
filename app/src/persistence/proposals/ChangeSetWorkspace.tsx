import { type ReactNode, useEffect, useRef } from 'react';
import { Button } from '../../ui/Button';
import * as styles from './ChangeSetWorkspace.css';

/**
 * 執筆画面を保持したまま覆う独立作業画面。下の画面は破棄しないため、IME・Undo・draft・選択・scrollは変わらない。
 */
export function ChangeSetWorkspace({ onClose, children }: { onClose(): void; children: ReactNode }) {
  const layer = useRef<HTMLElement>(null);
  useEffect(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    layer.current?.focus();
    return () => {
      // 下の画面の inert が解けてから起点へ戻す。
      queueMicrotask(() => {
        if (invoker?.isConnected && (document.activeElement === null || document.activeElement === document.body)) invoker.focus();
      });
    };
  }, []);
  return (
    <section
      ref={layer}
      className={styles.layer}
      aria-label="ChangeSet作業画面"
      tabIndex={-1}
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
