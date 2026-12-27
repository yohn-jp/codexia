import type { EditorView } from '@codemirror/view';

/** Where a small bar or list may sit beside manuscript text, and when the text it belongs to has moved. */
const GAP = 8;

interface Area {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** The measured caret boxes at both ends of a selection, in viewport coordinates. */
export interface SelectionEnds {
  first: Area;
  last: Area;
}

/** The part of an element that the viewport and every clipping ancestor leave visible. */
function visibleArea(element: Element): Area {
  const area = { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (let node: Element | null = element; node; node = node.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(node);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const box = node.getBoundingClientRect();
    area.top = Math.max(area.top, box.top);
    area.left = Math.max(area.left, box.left);
    area.right = Math.min(area.right, box.right);
    area.bottom = Math.min(area.bottom, box.bottom);
  }
  return area;
}

function contains(area: Area, box: Area): boolean {
  return box.top >= area.top - 1 && box.bottom <= area.bottom + 1 && box.left >= area.left - 1 && box.right <= area.right + 1;
}

/** Null when an end cannot be measured or is not on screen. */
export function visibleEnds(view: EditorView, from: number, to: number): SelectionEnds | null {
  const first = view.coordsAtPos(from, 1);
  const last = view.coordsAtPos(to, -1);
  if (!first || !last) return null;
  const area = visibleArea(view.scrollDOM);
  return contains(area, first) && contains(area, last) ? { first, last } : null;
}

/** The text is still on screen where it was when the bar was offered. */
export function samePlace(view: EditorView, from: number, to: number, placed: SelectionEnds): boolean {
  const ends = visibleEnds(view, from, to);
  return (
    ends !== null &&
    (['first', 'last'] as const).every(
      end => Math.abs(ends[end].top - placed[end].top) <= 1 && Math.abs(ends[end].left - placed[end].left) <= 1,
    )
  );
}

export function fitsInside(bar: HTMLElement, view: EditorView): boolean {
  return contains(visibleArea(view.dom), bar.getBoundingClientRect());
}

/**
 * Keeps an open popover inside the manuscript, above the selected text or else below it. `fits` says there was room on
 * one side; `fitted` says the bar ended up inside the manuscript.
 */
export function placeBeside(
  bar: HTMLElement,
  view: EditorView,
  { first, last }: SelectionEnds,
  constrain = false,
): { fits: boolean; fitted: boolean } {
  const area = visibleArea(view.dom);
  if (constrain) {
    const space = Math.max(Math.min(first.top, last.top) - area.top, area.bottom - Math.max(first.bottom, last.bottom)) - GAP;
    if (space < 32 || area.right - area.left < GAP * 2) return { fits: false, fitted: false };
    bar.style.maxInlineSize = `${area.right - area.left - GAP}px`;
    bar.style.maxBlockSize = `${space}px`;
  }
  const { width, height } = bar.getBoundingClientRect();
  const above = Math.min(first.top, last.top) - height - GAP;
  const below = Math.max(first.bottom, last.bottom) + GAP;
  const clamp = (value: number, start: number, end: number) => Math.max(start, Math.min(value, end));
  bar.style.insetInlineStart = `${clamp(first.left, Math.max(GAP, area.left), Math.min(window.innerWidth - GAP, area.right) - width)}px`;
  bar.style.insetBlockStart = `${clamp(above >= area.top ? above : below, GAP, window.innerHeight - height - GAP)}px`;
  return { fits: above >= area.top || below + height <= area.bottom, fitted: fitsInside(bar, view) };
}

/**
 * Measures again only when something that can move the text happens to the manuscript or around it, and withdraws the
 * popover once `placed` fails. A bar asked for where there is no room starts outside it, and is not closed for that alone.
 */
export function watchPlacement(bar: HTMLElement, view: EditorView, placed: () => boolean, withdrawn: () => void): () => void {
  let frame = 0;
  const check = () => {
    frame = 0;
    if (placed()) return;
    const focused = bar.contains(document.activeElement);
    withdrawn();
    bar.hidePopover();
    if (focused) view.contentDOM.focus({ preventScroll: true });
  };
  const schedule = () => {
    frame ||= requestAnimationFrame(check);
  };
  const scrolled = (event: Event) => {
    // Another panel or a menu that scrolls does not contain the manuscript and cannot move it.
    if (event.target === document || (event.target instanceof Node && (event.target === view.scrollDOM || event.target.contains(view.dom))))
      schedule();
  };
  window.addEventListener('scroll', scrolled, { capture: true, passive: true });
  window.addEventListener('resize', schedule);
  // Only the manuscript and what contains it: a size change, or a style that moves a split or floating panel.
  const resizes = new ResizeObserver(schedule);
  const moves = new MutationObserver(schedule);
  for (let node: Element | null = view.dom; node; node = node.parentElement) {
    resizes.observe(node);
    moves.observe(node, { attributes: true, attributeFilter: ['style', 'class'] });
  }
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener('scroll', scrolled, { capture: true });
    window.removeEventListener('resize', schedule);
    resizes.disconnect();
    moves.disconnect();
  };
}
