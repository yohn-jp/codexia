import type { ReactNode } from 'react';
import { Button } from '../ui/Button';
import * as styles from './Workspace.css';

/** Docked and floating frames share the same trailing actions; only placement changes. */
export function FrameActions({
  title,
  floating = false,
  editing = false,
  maximized,
  canMove = true,
  onPlace,
  onMaximize,
  onHide,
}: {
  title: string;
  floating?: boolean;
  editing?: boolean;
  maximized: boolean;
  canMove?: boolean;
  onPlace(button: HTMLButtonElement): void;
  onMaximize(): void;
  onHide?: () => void;
}): ReactNode {
  const placement = floating ? `${title}をドックに戻す` : `${title}を浮かせる`;
  const resize = maximized ? `${title}を元のサイズに戻す` : `${title}を最大化`;
  return (
    <div className={`${styles.frameActions[floating || editing ? 'shown' : 'quiet']} st-workspace-frame-actions`}>
      {onHide ? (
        <Button
          tone="chrome"
          size="icon"
          type="button"
          className="st-workspace-hide"
          aria-label={`${title}を隠す`}
          title={`${title}を隠す`}
          disabled={!canMove}
          onClick={onHide}
        >
          ×
        </Button>
      ) : null}
      <Button
        tone="chrome"
        size="icon"
        type="button"
        className="st-workspace-maximize"
        title={resize}
        aria-label={resize}
        onClick={onMaximize}
      >
        {maximized ? '↙' : '⛶'}
      </Button>
      <Button
        tone="quietMuted"
        size="icon"
        type="button"
        className="st-workspace-float-button"
        title={placement}
        aria-label={placement}
        disabled={!canMove}
        onClick={event => onPlace(event.currentTarget)}
      >
        {floating ? '戻す' : '浮かせる'}
      </Button>
      <Button type="button" tone="chrome" size="icon" className="st-workspace-more" aria-label={`${title}の操作`}>
        ⋮
      </Button>
    </div>
  );
}
