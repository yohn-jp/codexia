import { type PointerEvent as ReactPointerEvent, useId, useLayoutEffect, useRef } from 'react';
import { Button } from './Button';
import * as styles from './CommandCluster.css';
import { type CommandCandidate, commandKey } from './command-contract';
import { assistanceRadius, type Direction, directionCandidate, nearCandidate, type Point } from './input-assistance';

export type DirectionalCommand = { direction: Direction; command: CommandCandidate };
type Hold = {
  pointer: number;
  origin: Point;
  marking: boolean;
  key?: string;
  identity: string;
  focus: Element | null;
  session: AbortController;
};
const point = (event: ReactPointerEvent): Point => ({ x: event.clientX, y: event.clientY });

/** Explicitly opened small local command cluster. Native buttons remain the ordinary path.
 * The pointer gesture is only a presentation candidate until release into the same live command.
 */
export function CommandCluster({
  commands,
  assistance = true,
  label = '方向で選ぶ操作',
}: {
  commands: readonly DirectionalCommand[];
  assistance?: boolean;
  label?: string;
}) {
  const id = useId();
  const root = useRef<HTMLFieldSetElement>(null);
  const hold = useRef<Hold | undefined>(undefined);
  const shown = useRef<HTMLButtonElement | undefined>(undefined);
  const latest = useRef<{ point: Point; time: number; radius: number } | undefined>(undefined);
  const identity = JSON.stringify(commands.map(({ direction, command }) => [direction, commandKey(command.invocation)]));
  function buttons() {
    return Array.from(root.current?.querySelectorAll<HTMLButtonElement>('button[data-direction]:not(:disabled)') ?? []);
  }
  function paint(button?: HTMLButtonElement) {
    if (button === shown.current) return;
    shown.current?.removeAttribute('data-assist-candidate');
    if (button) button.dataset.assistCandidate = 'true';
    shown.current = button;
  }
  function cancel(restore = false) {
    const current = hold.current;
    hold.current = undefined;
    current?.session.abort();
    latest.current = undefined;
    paint();
    if (current && root.current?.hasPointerCapture(current.pointer)) root.current.releasePointerCapture(current.pointer);
    if (restore && root.current?.contains(document.activeElement) && current?.focus instanceof HTMLElement && current.focus.isConnected)
      current.focus.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const observer = new ResizeObserver(() => cancel());
    observer.observe(node);
    return () => {
      observer.disconnect();
      cancel();
    };
  }, [identity, assistance]);
  function usable(event: ReactPointerEvent) {
    return (
      assistance &&
      event.isPrimary &&
      event.pointerType === 'mouse' &&
      root.current &&
      !!root.current.querySelector<HTMLElement>('[data-marking]')?.offsetWidth
    );
  }
  function near(event: ReactPointerEvent, radius: number) {
    const area = root.current?.getBoundingClientRect();
    if (!area || event.clientX < area.left || event.clientX >= area.right || event.clientY < area.top || event.clientY >= area.bottom)
      return;
    const candidate = nearCandidate(point(event), buttons(), item => item.getBoundingClientRect(), radius);
    return candidate.kind === 'candidate' ? candidate.value : undefined;
  }
  function directional(event: ReactPointerEvent, current: Hold, stabilize: boolean) {
    const origin = current.origin;
    const area = root.current?.getBoundingClientRect();
    if (!area || event.clientX < area.left || event.clientX >= area.right || event.clientY < area.top || event.clientY >= area.bottom)
      return;
    const direction = directionCandidate(
      origin,
      point(event),
      stabilize ? (shown.current?.dataset.direction as Direction | undefined) : undefined,
    );
    const matching = buttons().filter(button => button.dataset.direction === direction);
    return matching.length === 1 ? matching[0] : undefined;
  }
  function begin(event: ReactPointerEvent<HTMLFieldSetElement>) {
    if (!usable(event) || hold.current || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const button = event.target instanceof HTMLElement ? event.target.closest('button') : null;
    if (button && button.dataset.marking !== 'true') return;
    const candidate = button ? undefined : near(event, latest.current?.radius ?? 8);
    if (!button && !candidate) return;
    event.preventDefault();
    event.stopPropagation();
    const session = new AbortController();
    hold.current = {
      session,
      pointer: event.pointerId,
      origin: point(event),
      marking: !!button,
      key: candidate?.dataset.commandKey,
      identity,
      focus: document.activeElement,
    };
    (button ?? candidate)?.focus({ preventScroll: true });
    paint(candidate);
    const options = { signal: session.signal };
    window.addEventListener(
      'blur',
      event => {
        if (event.target === window) cancel();
      },
      options,
    );
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) cancel();
      },
      options,
    );
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: ReactPointerEvent<HTMLFieldSetElement>) {
    const current = hold.current;
    if (current && event.pointerId !== current.pointer) return;
    if (!usable(event)) return;
    const previous = latest.current;
    const p = point(event);
    const radius = previous
      ? assistanceRadius(Math.hypot(p.x - previous.point.x, p.y - previous.point.y) / Math.max(1, event.timeStamp - previous.time))
      : 8;
    latest.current = { point: p, time: event.timeStamp, radius };
    if (current?.marking) paint(directional(event, current, true));
    else {
      const candidate = near(event, radius);
      paint(!current || candidate?.dataset.commandKey === current.key ? candidate : undefined);
    }
  }
  function release(event: ReactPointerEvent<HTMLFieldSetElement>) {
    const current = hold.current;
    if (!current || event.pointerId !== current.pointer) return;
    event.preventDefault();
    event.stopPropagation();
    const candidate =
      usable(event) &&
      current.identity === identity &&
      (current.marking ? directional(event, current, false) : near(event, latest.current?.radius ?? 8));
    const key = candidate && candidate === shown.current ? candidate.dataset.commandKey : undefined;
    cancel(!key);
    if (!key || !candidate || (!current.marking && key !== current.key)) return;
    const matching = commands.filter(({ command }) => commandKey(command.invocation) === key);
    if (matching.length === 1 && matching[0].command.admission().kind === 'available') {
      candidate.focus({ preventScroll: true });
      void matching[0].command.request({ invoker: candidate });
    }
  }
  return (
    <fieldset
      ref={root}
      className={styles.cluster}
      data-assistance={assistance ? 'on' : 'off'}
      aria-label={label}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={release}
      onPointerCancel={event => {
        if (event.pointerId === hold.current?.pointer) cancel(true);
      }}
      onLostPointerCapture={event => {
        if (event.pointerId === hold.current?.pointer) cancel(true);
      }}
      onPointerLeave={() => {
        if (!hold.current) paint();
      }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) cancel();
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && hold.current) {
          event.stopPropagation();
          event.preventDefault();
          cancel(true);
        }
      }}
    >
      {commands.map(({ direction, command }, index) => {
        const admission = command.admission();
        const reason = admission.kind === 'available' ? undefined : admission.reason;
        return (
          <Button
            // A revision or generation change keeps the same button, and with it the author's focus.
            key={`${direction}:${command.invocation.id}`}
            type="button"
            tone="outline"
            size="compact"
            className={assistance ? `${styles.positions[direction]} ${styles.action}` : styles.action}
            data-direction={direction}
            data-command-key={commandKey(command.invocation)}
            disabled={reason !== undefined}
            aria-describedby={reason ? `${id}-${index}` : undefined}
            onClick={event => {
              if (!hold.current) void command.request({ invoker: event.currentTarget });
            }}
          >
            {command.label}
            {reason ? (
              <small id={`${id}-${index}`} className={styles.reason} aria-hidden="true">
                {reason}
              </small>
            ) : null}
          </Button>
        );
      })}
      {assistance ? (
        <Button
          type="button"
          tone="ghost"
          size="compact"
          data-marking="true"
          className={styles.origin}
          tabIndex={-1}
          aria-label="中央から方向へドラッグして操作を確定"
        >
          方向へドラッグ
        </Button>
      ) : null}
    </fieldset>
  );
}
