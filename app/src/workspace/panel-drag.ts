import type { FloatingPanelLayout } from './floating';
import type { WorkspaceNode } from './layout';

type Rect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
type Position = Pick<FloatingPanelLayout, 'left' | 'top'>;
type Drop = { kind: 'dock' } | ({ kind: 'float' | 'move' } & Position);
const clamp = (value: number, maximum: number) => Math.max(0, Math.min(value, maximum));

/** Resolve the original slot from the one authored tree, including collapsed splits and inactive stack tabs. */
export function homeBounds(node: WorkspaceNode, panelId: string, box: Rect): Rect | undefined {
  if (node.type === 'leaf') return node.panelId === panelId ? box : undefined;
  if (node.type === 'stack') return node.children.some(child => child.panelId === panelId) ? box : undefined;
  let offset = 0;
  for (const [index, child] of node.children.entries()) {
    const fraction = (node.sizes[index] ?? 0) / 100;
    const bounds =
      node.direction === 'horizontal'
        ? { left: box.left + box.width * offset, width: box.width * fraction, top: box.top, height: box.height }
        : { top: box.top + box.height * offset, height: box.height * fraction, left: box.left, width: box.width };
    const found = homeBounds(child, panelId, bounds);
    if (found) return found;
    offset += fraction;
  }
}

export function floatingPosition(frame: HTMLElement, record: FloatingPanelLayout, dx: number, dy: number): Position {
  const parent = frame.offsetParent;
  if (!parent) return record;
  const left = clamp(frame.offsetLeft + dx, parent.clientWidth - frame.offsetWidth);
  const top = clamp(frame.offsetTop + dy, parent.clientHeight - frame.offsetHeight);
  return { left: left === frame.offsetLeft ? record.left : left, top: top === frame.offsetTop ? record.top : top };
}

function contains(box: Rect, x: number, y: number): boolean {
  return x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height;
}

/** Only a released primary drag commits. A visual preview never mutates the float record or the saved layout. */
export function beginPanelDrag(
  down: PointerEvent,
  workspace: HTMLElement,
  frame: HTMLElement,
  hint: HTMLElement,
  home: Rect,
  record: FloatingPanelLayout | undefined,
  commit: (drop: Drop) => void,
): AbortController {
  const session = new AbortController();
  const options = { capture: true, signal: session.signal };
  const grab = frame.getBoundingClientRect();
  let active = false;
  const showHint = (box: Rect, text: string, over: boolean) => {
    hint.style.left = `${box.left}px`;
    hint.style.top = `${box.top}px`;
    hint.style.width = `${box.width}px`;
    hint.style.height = `${box.height}px`;
    hint.textContent = text;
    hint.dataset.over = String(over);
    hint.hidden = false;
  };
  const changed = (event: PointerEvent) => {
    if (event.pointerId !== down.pointerId || (!active && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 6))
      return;
    active = true;
    event.preventDefault();
    if (!workspace.hasPointerCapture(down.pointerId)) workspace.setPointerCapture(down.pointerId);
    const inside = contains(home, event.clientX, event.clientY);
    if (record) {
      const position = floatingPosition(frame, record, event.clientX - down.clientX, event.clientY - down.clientY);
      const viewport = frame.offsetParent;
      if (viewport)
        frame.style.translate = `${clamp(position.left, viewport.clientWidth - frame.offsetWidth) - frame.offsetLeft}px ${clamp(position.top, viewport.clientHeight - frame.offsetHeight) - frame.offsetTop}px`;
      showHint(home, 'ここに戻す', inside);
    } else if (!inside && contains(workspace.getBoundingClientRect(), event.clientX, event.clientY)) {
      showHint({ left: event.clientX - 46, top: event.clientY + 12, width: 92, height: 32 }, '離して浮かせる', true);
    } else hint.hidden = true;
  };
  const finish = (event: PointerEvent) => {
    if (event.pointerId !== down.pointerId) return;
    const { clientX: x, clientY: y } = event;
    const bounds = workspace.getBoundingClientRect();
    const over = contains(home, x, y);
    session.abort();
    if (!active || !frame.isConnected || !contains(bounds, x, y)) return;
    if (record) {
      if (over) commit({ kind: 'dock' });
      else commit({ kind: 'move', ...floatingPosition(frame, record, x - down.clientX, y - down.clientY) });
    } else if (!over)
      commit({
        kind: 'float',
        left: clamp(x - bounds.left - Math.min(150, Math.max(0, down.clientX - grab.left)), 10000),
        top: clamp(y - bounds.top - 18, 10000),
      });
  };
  window.addEventListener('pointermove', changed, options);
  window.addEventListener('pointerup', finish, options);
  window.addEventListener(
    'pointercancel',
    event => {
      if (event.pointerId === down.pointerId) session.abort();
    },
    options,
  );
  workspace.addEventListener(
    'lostpointercapture',
    event => {
      if (event.pointerId === down.pointerId) session.abort();
    },
    options,
  );
  window.addEventListener('blur', () => session.abort(), options);
  window.addEventListener('resize', () => session.abort(), options);
  window.addEventListener(
    'keydown',
    event => {
      if (event.key === 'Escape') {
        if (active) event.preventDefault();
        session.abort();
      }
    },
    options,
  );
  window.addEventListener('dragstart', event => event.preventDefault(), options);
  session.signal.addEventListener(
    'abort',
    () => {
      hint.hidden = true;
      frame.style.removeProperty('translate');
      if (workspace.hasPointerCapture(down.pointerId)) workspace.releasePointerCapture(down.pointerId);
    },
    { once: true },
  );
  return session;
}
