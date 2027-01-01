import { assistanceRadius, nearCandidate } from '../ui/input-assistance';
import type { FloatingPanelLayout } from './floating';
import type { DockSide, WorkspaceNode, WorkspacePlacement } from './layout';

type Rect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
type Position = Pick<FloatingPanelLayout, 'left' | 'top'>;
const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));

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
type Preview = { previewRect: Rect; label: string };
type Destination = Preview & {
  kind: 'workspace-edge' | 'panel-zone' | 'tab-slot';
  targetId: string;
  placement: WorkspacePlacement;
  hit: Rect;
};
export type DropTarget = Destination | (Preview & Position & { kind: 'float' }) | (Preview & { kind: 'dock' });
const sides = { left: '左', right: '右', top: '上', bottom: '下' };
function strip(box: Rect, side: DockSide, size: number): Rect {
  const { left, top, width, height } = box;
  return side === 'left' || side === 'right'
    ? { left: left + (side === 'right' ? width - size : 0), top, width: size, height }
    : { left, top: top + (side === 'bottom' ? height - size : 0), width, height: size };
}
function collect(surface: HTMLElement, source: string, title: (id: string) => string) {
  const targets: Destination[] = [];
  const area = surface.getBoundingClientRect();
  const ignoredSlots: Rect[] = [];
  function zones(box: Rect, id?: string) {
    for (const side of Object.keys(sides) as DockSide[]) {
      const extent = side === 'left' || side === 'right' ? box.width : box.height;
      targets.push({
        kind: id ? 'panel-zone' : 'workspace-edge',
        targetId: id ?? '',
        placement: id ? side : { kind: 'edge', side },
        label: `${id ? title(id) : '画面全体'}の${sides[side]}に配置`,
        previewRect: strip(box, side, id ? extent / 2 : Math.max(80, Math.min(220, extent * 0.22))),
        hit: strip(box, side, id ? extent * (side === 'left' || side === 'right' ? 0.25 : 0.22) : 24),
      });
    }
  }
  for (const tab of surface.querySelectorAll<HTMLElement>('[data-panel-tab]')) {
    const id = tab.dataset.panelTab;
    if (!id) continue;
    const box = tab.getBoundingClientRect();
    for (const position of ['before', 'after'] as const) {
      const before = position === 'before';
      const side = before ? 'left' : 'right';
      const hit = strip(box, side, box.width / 2);
      if (id === source || (before ? tab.previousElementSibling : tab.nextElementSibling)?.getAttribute('data-panel-tab') === source) {
        ignoredSlots.push(hit);
        continue;
      }
      targets.push({
        kind: 'tab-slot',
        targetId: id,
        placement: { kind: 'tab', position },
        label: `${title(id) + (before ? 'の前' : 'の後')}に挿入`,
        hit,
        previewRect: strip(box, side, 4),
      });
    }
  }
  zones(area);
  for (const panel of surface.querySelectorAll<HTMLElement>('[data-workspace-panel]')) {
    const id = panel.dataset.workspacePanel;
    if (!id) continue;
    const stack = panel.closest('.st-workspace-stack');
    const sibling = stack?.querySelector<HTMLElement>('[data-panel-tab][aria-selected=false]')?.dataset.panelTab;
    const target = id === source ? sibling : id;
    if (!target) continue;
    const box = panel.getBoundingClientRect();
    zones(box, target);
    if (
      id !== source &&
      !Array.from(stack?.querySelectorAll<HTMLElement>('[data-panel-tab]') ?? []).some(tab => tab.dataset.panelTab === source)
    )
      targets.push({ kind: 'panel-zone', targetId: id, placement: 'tab', label: `${title(id)}にタブで追加`, hit: box, previewRect: box });
  }
  return { area, targets, ignoredSlots };
}
/** Every drop area a placement can land on, in viewport coordinates; the whole-panel tab target is the remainder and is not framed. */
export function placementZones(surface: HTMLElement, title: (id: string) => string): Rect[] {
  return collect(surface, '', title)
    .targets.filter(target => target.placement !== 'tab')
    .map(target => target.hit);
}
export function nextKeyboardDropTarget<T extends Preview>(from: Rect, targets: T[], key: string) {
  let best: T | undefined;
  let distance = Infinity;
  for (const target of targets) {
    const box = target.previewRect;
    const x = box.left - from.left + (box.width - from.width) / 2,
      y = box.top - from.top + (box.height - from.height) / 2;
    const dot = key === 'ArrowLeft' ? -x : key === 'ArrowRight' ? x : key === 'ArrowUp' ? -y : key === 'ArrowDown' ? y : 0;
    const d = Math.hypot(x, y);
    if (dot > 0 && d < distance) {
      distance = d;
      best = target;
    }
  }
  return best;
}
function contains(box: Rect, x: number, y: number) {
  return x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height;
}
function sameDrop(a: DropTarget | undefined, b: DropTarget | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  return (
    a.kind === 'float' ||
    a.kind === 'dock' ||
    ('targetId' in b && a.targetId === b.targetId && JSON.stringify(a.placement) === JSON.stringify(b.placement))
  );
}
export type PlacementInput = PointerEvent | 'keyboard' | 'destination';

/** A processed drag must not send a trailing click to a tab even when Esc released pointer capture. */
function suppressDragClick(pointerId: number): void {
  const session = new AbortController();
  const options = { signal: session.signal, capture: true };
  const clear = () => session.abort();
  window.addEventListener('pointerdown', clear, options);
  window.addEventListener(
    'blur',
    event => {
      if (event.target === window) clear();
    },
    options,
  );
  window.addEventListener(
    'click',
    event => {
      if (!(event instanceof PointerEvent) || event.pointerId !== pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      clear();
    },
    options,
  );
}

export function beginPanelDrag(
  input: PlacementInput,
  workspace: HTMLElement,
  frame: HTMLElement,
  hint: HTMLElement,
  source: string,
  record: FloatingPanelLayout | undefined,
  home: Rect | undefined,
  title: (id: string) => string,
  commit: (drop: DropTarget) => void,
  guide: (text: string) => void,
) {
  const session = new AbortController();
  const options = { signal: session.signal, capture: true };
  const surface = workspace.querySelector<HTMLElement>('.st-workspace-layout') ?? workspace;
  const { area, targets, ignoredSlots } = collect(surface, source, title);
  const down = typeof input === 'string' ? undefined : input;
  const at = (x: number, y: number, geometry = { area, targets, ignoredSlots }) =>
    contains(geometry.area, x, y) && !geometry.ignoredSlots.some(box => contains(box, x, y))
      ? geometry.targets.find(t => contains(t.hit, x, y))
      : undefined;
  const bounds = workspace.getBoundingClientRect();
  const origin = frame.getBoundingClientRect();
  const focus = document.activeElement;
  let current: DropTarget | undefined;
  let active = false;
  let pressed: { pointer: number; target: DropTarget; released: boolean } | undefined;
  let shownRect: Rect | undefined;
  function preview(target?: DropTarget) {
    current = target;
    hint.hidden = !target;
    if (target) {
      const { left, top, width, height } = target.previewRect;
      if (!shownRect || shownRect.left !== left || shownRect.top !== top) hint.style.transform = `translate(${left}px, ${top}px)`;
      if (!shownRect || shownRect.width !== width || shownRect.height !== height)
        Object.assign(hint.style, { width: `${width}px`, height: `${height}px` });
      shownRect = target.previewRect;
      const slot = String(target.kind === 'tab-slot');
      if (hint.dataset.slot !== slot) hint.dataset.slot = slot;
      const label = target.kind === 'tab-slot' ? '' : target.label;
      if (hint.textContent !== label) hint.textContent = label;
    }
    if (!down)
      guide(`「${title(source)}」を移動中（${target?.label ?? '移動先を選択'}）。矢印キーで移動先を選び、Enterで確定・Escで取消。`);
  }
  const abort = () => session.abort();
  session.signal.addEventListener('abort', () => {
    hint.hidden = true;
    if (!down) guide('');
    if (down && workspace.hasPointerCapture(down.pointerId)) workspace.releasePointerCapture(down.pointerId);
  });
  window.addEventListener(
    'blur',
    event => {
      if (event.target === window) abort();
    },
    options,
  );
  window.addEventListener('resize', abort, options);
  surface.addEventListener(
    'scroll',
    event => {
      if (event.target === surface) abort();
    },
    options,
  );
  let geometry = { area, targets, ignoredSlots };
  const liveDestination = () => {
    geometry = collect(surface, source, title);
    return geometry;
  };
  const currentDestination = (geometry: ReturnType<typeof collect>) => geometry.targets.find(target => sameDrop(target, current));
  const observer = new ResizeObserver(() => {
    const live = surface.getBoundingClientRect();
    if (down) {
      if (live.width !== area.width || live.height !== area.height || live.left !== area.left || live.top !== area.top) abort();
    } else {
      // The placement guide is a sibling notice in a flex column: showing it can shrink
      // the workspace. Refresh geometry without canceling its semantic destination.
      const liveTargets = liveDestination();
      if (current) preview(currentDestination(liveTargets));
    }
  });
  observer.observe(surface);
  session.signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  window.addEventListener(
    'keydown',
    event => {
      if (event.isComposing) return;
      if (pressed && event.key !== 'Escape') {
        suppressDragClick(pressed.pointer);
        abort();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (pressed) suppressDragClick(pressed.pointer);
        abort();
        if (!down && focus instanceof HTMLElement) focus.focus();
      } else if (!down) {
        if (event.key === 'Tab') {
          abort();
          return;
        }
        if (
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          !['Enter', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat && !event.key.startsWith('Arrow')) return;
        const live = liveDestination();
        const confirmed = currentDestination(live);
        if (event.key === 'Enter' || event.key === ' ') {
          abort();
          if (confirmed && frame.isConnected) commit(confirmed);
        } else
          preview(nextKeyboardDropTarget(confirmed?.previewRect ?? frame.getBoundingClientRect(), live.targets, event.key) ?? confirmed);
      }
    },
    options,
  );
  if (!down) {
    preview();
    if (input === 'keyboard') {
      window.addEventListener('pointerdown', abort, options);
    } else {
      window.addEventListener(
        'pointermove',
        event => {
          if (event.isPrimary && !pressed) preview(at(event.clientX, event.clientY, geometry));
        },
        options,
      );
      window.addEventListener(
        'pointerdown',
        event => {
          if (!event.isPrimary || event.button !== 0) return;
          // A previous pointer-up can legitimately have no click. A new press is not its confirmation.
          if (pressed) {
            abort();
            return;
          }
          const target = at(event.clientX, event.clientY, liveDestination());
          if (target) {
            pressed = { pointer: event.pointerId, target, released: false };
            event.preventDefault();
          } else abort();
        },
        options,
      );
      window.addEventListener(
        'pointerup',
        event => {
          if (!event.isPrimary || event.pointerId !== pressed?.pointer) return;
          const target = at(event.clientX, event.clientY, liveDestination());
          if (!sameDrop(target, pressed.target)) {
            // Ignore only this gesture's trailing click, not the next deliberate press.
            suppressDragClick(event.pointerId);
            abort();
            return;
          }
          pressed.released = true;
        },
        options,
      );
      window.addEventListener(
        'click',
        event => {
          const target =
            event instanceof PointerEvent && event.detail > 0 && pressed?.released && event.pointerId === pressed.pointer
              ? at(event.clientX, event.clientY, liveDestination())
              : undefined;
          const confirmed = sameDrop(target, pressed?.target);
          if (pressed) {
            event.preventDefault();
            event.stopPropagation();
          }
          abort();
          if (target && confirmed && frame.isConnected) commit(target);
        },
        options,
      );
      workspace.addEventListener(
        'pointercancel',
        event => {
          if (event.pointerId === pressed?.pointer) abort();
        },
        options,
      );
    }
    return session;
  }
  const editing = workspace.dataset.layoutEditing === 'true';
  let radius = 0;
  let previous = { x: down.clientX, y: down.clientY, time: down.timeStamp };
  const resolve = (event: PointerEvent, geometry = { area, targets, ignoredSlots }): DropTarget | undefined => {
    const { clientX: x, clientY: y } = event;
    if (!contains(geometry.area, x, y)) return;
    if (editing && geometry.ignoredSlots.some(box => contains(box, x, y))) return;
    const target = editing && at(x, y, geometry);
    if (target) return target;
    if (editing && radius > 0) {
      const candidate = nearCandidate(
        { x, y },
        geometry.targets.filter(item => item.placement !== 'tab'),
        item => item.hit,
        radius,
      );
      if (candidate.kind === 'ambiguous') return;
      if (candidate.kind === 'candidate') return candidate.value;
    }
    if (home && contains(home, x, y)) {
      if (record) return { kind: 'dock', label: 'ここに戻す', previewRect: home };
      if (!editing) return;
    }
    const point = record
      ? floatingPosition(frame, record, x - down.clientX, y - down.clientY)
      : { left: clamp(x - bounds.left - 100, 10000), top: clamp(y - bounds.top - 18, 10000) };
    return {
      kind: 'float',
      left: point.left,
      top: point.top,
      label: record ? 'ここに移動' : '離して浮かせる',
      previewRect: {
        left: bounds.left + point.left,
        top: bounds.top + point.top,
        width: record ? origin.width : 200,
        height: record ? origin.height : 36,
      },
    };
  };
  window.addEventListener(
    'pointermove',
    event => {
      if (
        !event.isPrimary ||
        event.pointerId !== down.pointerId ||
        (!active && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 6)
      )
        return;
      event.preventDefault();
      if (!active) {
        workspace.setPointerCapture(down.pointerId);
        suppressDragClick(down.pointerId);
        active = true;
      }
      radius = assistanceRadius(
        Math.hypot(event.clientX - previous.x, event.clientY - previous.y) / Math.max(1, event.timeStamp - previous.time),
      );
      previous = { x: event.clientX, y: event.clientY, time: event.timeStamp };
      preview(resolve(event));
    },
    options,
  );
  window.addEventListener(
    'pointerup',
    event => {
      if (event.pointerId !== down.pointerId) return;
      const target =
        active && frame.isConnected && workspace.isConnected && editing === (workspace.dataset.layoutEditing === 'true')
          ? resolve(event, liveDestination())
          : undefined;
      const confirmed = sameDrop(target, current);
      abort();
      if (target && confirmed) commit(target);
    },
    options,
  );
  const cancel = (e: PointerEvent) => {
    if (e.pointerId === down.pointerId) abort();
  };
  window.addEventListener('pointercancel', cancel, options);
  workspace.addEventListener('lostpointercapture', cancel, options);
  window.addEventListener('dragstart', e => e.preventDefault(), options);
  return session;
}
