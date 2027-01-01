import { useLayoutEffect, useRef } from 'react';
import { aimsAtSubmenu, type Bounds, type Point } from './input-assistance';

/** A submenu owner calls move only inside its visible menu. Press/leave/close cancel the pending hover. */
export function useMenuAim(identity: string) {
  const previous = useRef<Point | undefined>(undefined);
  const waiting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function cancel() {
    clearTimeout(waiting.current);
    waiting.current = undefined;
    previous.current = undefined;
  }
  useLayoutEffect(() => cancel, [identity]);
  function move(point: Point, submenu: Bounds | undefined, pressed: boolean, open: () => void) {
    const from = previous.current;
    clearTimeout(waiting.current);
    waiting.current = undefined;
    previous.current = point;
    if (pressed) return;
    if (from && submenu && aimsAtSubmenu(from, point, submenu)) {
      waiting.current = setTimeout(open, 140);
    } else open();
  }
  return { cancel, move };
}
