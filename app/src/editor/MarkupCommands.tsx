import { isolateHistory } from '@codemirror/commands';
import type { Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { type FormEvent, forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { dialog, dialogActions, dialogTitle } from '../ui/dialog.css';
import { TextInput } from '../ui/Field';
import { isViewComposing } from './cm/compositionGuard';
import * as styles from './MarkupCommands.css';
import { type MarkupEdit, planBouten, planRuby, type RubyDraft, rubyDraft } from './markupEdits';

export type MarkupKind = 'ruby' | 'bouten';

/** What an operation that could not act yet adds to the tools opened at its selection. */
export interface MarkupRequest {
  /** Called once a ruby or emphasis mark from these tools is applied. */
  onApplied?: (() => void) | undefined;
  /** The requested operation itself, when it is not one of the standing tools. */
  action?: { label: string; run: () => void };
}

export interface MarkupCommandsHandle {
  run(kind: MarkupKind, onApplied?: () => void): void;
  /** Opens the existing selection tools, optionally returning focus to the first action for a keyboard request. */
  offer(focus?: boolean): boolean;
  /**
   * An explicit request from outside the manuscript: brings the selection into view if needed, then opens the tools
   * beside it. Nothing is applied.
   */
  reveal(request?: MarkupRequest): boolean;
  /** A non-empty selection none of which is on screen. An operation must not change it unseen. */
  selectionOffScreen(): boolean;
  close(focus?: boolean): boolean;
  invalidate(): void;
}

/** The manuscript text and line a ruby dialog was opened on. A changed text is never written over. */
interface RubyRequest {
  target: SelectionTarget;
  lineFrom: number;
  line: string;
  draft: RubyDraft;
  onApplied: (() => void) | undefined;
}

interface SelectionOffer {
  view: EditorView;
  doc: Text;
  from: number;
  to: number;
  ends: SelectionEnds;
  focus: boolean;
  request: MarkupRequest;
}

type SelectionTarget = Pick<SelectionOffer, 'view' | 'doc' | 'from' | 'to'>;

interface Area {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** The measured caret boxes at both ends of a selection, in viewport coordinates. */
interface SelectionEnds {
  first: Area;
  last: Area;
}

const GAP = 8;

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

/** Null when an end cannot be measured or is not on screen. */
function visibleEnds(view: EditorView, from: number, to: number): SelectionEnds | null {
  const first = view.coordsAtPos(from, 1);
  const last = view.coordsAtPos(to, -1);
  if (!first || !last) return null;
  const area = visibleArea(view.scrollDOM);
  const inside = (box: Area) =>
    box.top >= area.top - 1 && box.bottom <= area.bottom + 1 && box.left >= area.left - 1 && box.right <= area.right + 1;
  return inside(first) && inside(last) ? { first, last } : null;
}

/** True when no part of a non-empty selection is inside the visible area. Unrendered ends are placed by their line. */
function offScreen(view: EditorView): boolean {
  const { from, to, empty } = view.state.selection.main;
  if (empty) return false;
  const area = visibleArea(view.scrollDOM);
  const top = view.coordsAtPos(from, 1)?.top ?? view.documentTop + view.lineBlockAt(from).top;
  const bottom = view.coordsAtPos(to, -1)?.bottom ?? view.documentTop + view.lineBlockAt(to).bottom;
  return bottom <= area.top || top >= area.bottom;
}

/** The selection is still on screen where it was when the tools were offered. */
function stillPlaced(offer: SelectionOffer): boolean {
  const ends = visibleEnds(offer.view, offer.from, offer.to);
  return (
    ends !== null &&
    (['first', 'last'] as const).every(
      end => Math.abs(ends[end].top - offer.ends[end].top) <= 1 && Math.abs(ends[end].left - offer.ends[end].left) <= 1,
    )
  );
}

function selectionTarget(view: EditorView): SelectionTarget {
  const { from, to } = view.state.selection.main;
  return { view, doc: view.state.doc, from, to };
}

function stillSelected(offer: SelectionTarget, view: EditorView | null): boolean {
  if (!view || view !== offer.view || view.state.doc !== offer.doc || view.state.readOnly || isViewComposing(view)) return false;
  const { from, to } = view.state.selection.main;
  return from === offer.from && to === offer.to;
}

const REFUSED = {
  ruby: 'ルビは1行の中の文字か、1つのルビに対して指定してください。',
  bouten: '傍点は1行の中の文字を選択して指定してください。傍点の入れ子はできません。',
};

function selectedLine(view: EditorView) {
  const { from, to } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  return to > line.to ? null : { line, from: from - line.from, to: to - line.from };
}

function apply(view: EditorView, lineFrom: number, edit: MarkupEdit): void {
  const from = lineFrom + edit.from;
  view.dispatch({
    changes: { from, to: lineFrom + edit.to, insert: edit.insert },
    selection: { anchor: from + edit.insert.length },
    annotations: isolateHistory.of('full'),
    userEvent: 'input',
    // Formatting adds notation only. Input filters would rewrite ellipses the author already has in the selection.
    filter: false,
    scrollIntoView: true,
  });
}

interface MarkupCommandsProps {
  view: () => EditorView | null;
  onRegisterTerm?: (text: string) => void;
}

/** 選択範囲の書式操作は、既存の書式バーと操作欄で同じ `run` を使う。 */
export const MarkupCommands = forwardRef<MarkupCommandsHandle, MarkupCommandsProps>(function MarkupCommands(
  { view: readView, onRegisterTerm },
  ref,
) {
  const titleId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const offerRef = useRef<SelectionOffer | null>(null);
  const shownOfferRef = useRef<SelectionOffer | null>(null);
  const [menu, setMenu] = useState<SelectionOffer | null>(null);
  const [request, setRequest] = useState<RubyRequest | null>(null);
  const [notice, setNotice] = useState('');

  const writableView = () => {
    const view = readView();
    return view && !view.state.readOnly && !isViewComposing(view) ? view : null;
  };

  const usable = (bound: SelectionOffer) => stillSelected(bound, readView()) && stillPlaced(bound);

  const close = (focus = false): boolean => {
    const offer = offerRef.current;
    if (!offer) return false;
    offerRef.current = null;
    setMenu(null);
    menuRef.current?.hidePopover();
    if (focus && stillSelected(offer, readView())) offer.view.focus();
    return true;
  };

  const offer = (focus = false, request: MarkupRequest = {}): boolean => {
    const view = writableView();
    if (!view) return false;
    const { from, to, empty } = view.state.selection.main;
    if (empty || (!request.action && to > view.state.doc.lineAt(from).to)) {
      if (focus) setNotice('1行の本文を選択してください。');
      return false;
    }
    const ends = visibleEnds(view, from, to);
    if (!ends) {
      if (focus) setNotice('選択した本文が画面に表示されていません。表示してから操作してください。');
      return false;
    }
    const next = { ...selectionTarget(view), ends, focus, request };
    offerRef.current = next;
    setMenu(next);
    return true;
  };

  const reveal = (request: MarkupRequest = {}): boolean => {
    const view = writableView();
    if (!view) return false;
    const { from, to, empty } = view.state.selection.main;
    if (empty || (!request.action && to > view.state.doc.lineAt(from).to)) {
      setNotice('1行の本文を選択してください。');
      return false;
    }
    setNotice('');
    if (visibleEnds(view, from, to)) return offer(true, request);
    const target = selectionTarget(view);
    view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main, { y: 'center' }) });
    // CodeMirror scrolls in its next measure pass; the tools are placed on the frame after it.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (stillSelected(target, readView())) offer(true, request);
      }),
    );
    return true;
  };

  const run = (kind: MarkupKind, onApplied?: () => void, bound?: SelectionOffer) => {
    const view = writableView();
    const valid = !bound || usable(bound);
    close();
    if (!view || !valid) return;
    if (!bound && offScreen(view)) {
      reveal({ onApplied });
      return;
    }
    const selected = selectedLine(view);
    setNotice('');
    if (kind === 'ruby') {
      const draft = selected && rubyDraft(selected.line.text, selected.from, selected.to);
      if (selected && draft)
        setRequest({ target: selectionTarget(view), lineFrom: selected.line.from, line: selected.line.text, draft, onApplied });
      else setNotice(REFUSED.ruby);
      return;
    }
    const edit = selected && planBouten(selected.line.text, selected.from, selected.to);
    if (!selected || !edit) {
      setNotice(REFUSED.bouten);
      return;
    }
    apply(view, selected.line.from, edit);
    view.focus();
    onApplied?.();
  };

  useImperativeHandle(ref, () => ({
    run,
    offer,
    reveal,
    selectionOffScreen: () => {
      const view = readView();
      return view !== null && offScreen(view);
    },
    close,
    invalidate: () => {
      const current = offerRef.current;
      if (current && !stillSelected(current, readView())) close();
    },
  }));

  useEffect(() => {
    const bar = menuRef.current;
    if (!menu || !bar || offerRef.current !== menu || !stillSelected(menu, readView())) return;
    // The manuscript may have moved between the offer and this render.
    if (!stillPlaced(menu)) {
      offerRef.current = null;
      setMenu(null);
      return;
    }
    shownOfferRef.current = menu;
    if (!bar.matches(':popover-open')) bar.showPopover();
    const { width, height } = bar.getBoundingClientRect();
    // Keep the small bar inside the manuscript, above the selected text or else below it.
    const area = visibleArea(menu.view.dom);
    const { first, last } = menu.ends;
    const above = Math.min(first.top, last.top) - height - GAP;
    const below = Math.max(first.bottom, last.bottom) + GAP;
    const fits = above >= area.top || below + height <= area.bottom;
    // With no room on either side the bar would cover the selection, so it appears only when the author asked for it.
    if (!fits && !menu.focus) {
      offerRef.current = null;
      setMenu(null);
      bar.hidePopover();
      return;
    }
    const clamp = (value: number, start: number, end: number) => Math.max(start, Math.min(value, end));
    bar.style.insetInlineStart = `${clamp(first.left, Math.max(GAP, area.left), Math.min(window.innerWidth - GAP, area.right) - width)}px`;
    bar.style.insetBlockStart = `${clamp(above >= area.top ? above : below, GAP, window.innerHeight - height - GAP)}px`;
    if (menu.focus) bar.querySelector('button')?.focus({ preventScroll: true });
    // Measure again only when something that can move the selection happens: a scroll of an ancestor, a resize, or a
    // change of the document tree or of the styles that place a split, maximized or floating panel.
    let frame = 0;
    const check = () => {
      frame = 0;
      if (offerRef.current !== menu || stillPlaced(menu)) return;
      const focused = bar.contains(document.activeElement);
      offerRef.current = null;
      setMenu(null);
      bar.hidePopover();
      if (focused) menu.view.contentDOM.focus({ preventScroll: true });
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(check);
    };
    const scrolled = (event: Event) => {
      // Another panel or a menu that scrolls does not contain the manuscript and cannot move it.
      if (event.target === document || (event.target instanceof Node && event.target.contains(menu.view.dom))) schedule();
    };
    window.addEventListener('scroll', scrolled, { capture: true, passive: true });
    window.addEventListener('resize', schedule);
    const resizes = new ResizeObserver(schedule);
    resizes.observe(menu.view.dom);
    resizes.observe(document.body);
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden', 'open'],
    });
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', scrolled, { capture: true });
      window.removeEventListener('resize', schedule);
      resizes.disconnect();
      mutations.disconnect();
    };
  }, [menu, readView]);

  useEffect(() => {
    if (request) dialogRef.current?.showModal();
  }, [request]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const view = writableView();
    if (!request || !view || !stillSelected(request.target, view)) {
      setNotice('原稿が更新されたため、挿入しませんでした。選択し直してください。');
      return;
    }
    if (offScreen(view)) {
      setNotice('対象の本文が画面に表示されていないため、挿入しませんでした。閉じて表示してから操作してください。');
      return;
    }
    const data = new FormData(event.currentTarget);
    const edit = planRuby(request.line, request.draft, String(data.get('base')), String(data.get('reading')));
    if (!edit) {
      setNotice('親文字と読みを入力してください。《》と｜は使えません。');
      return;
    }
    apply(view, request.lineFrom, edit);
    dialogRef.current?.close();
    view.focus();
    request.onApplied?.();
  };

  return (
    <>
      <div
        ref={menuRef}
        popover="auto"
        role="toolbar"
        aria-label="書式"
        className={styles.menu}
        onKeyDown={event => {
          if (event.key === 'Escape' && close(true)) event.preventDefault();
        }}
        onToggle={event => {
          if (event.newState === 'closed' && offerRef.current === shownOfferRef.current && !event.currentTarget.matches(':popover-open')) {
            offerRef.current = null;
            setMenu(null);
          }
        }}
      >
        {menu?.request.action !== undefined && (
          <button
            type="button"
            className={styles.menuItem}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              const valid = usable(menu);
              close();
              if (valid) menu.request.action?.run();
            }}
          >
            {menu.request.action.label}
          </button>
        )}
        {(['ruby', 'bouten'] as const).map(kind => (
          <button
            type="button"
            className={styles.menuItem}
            key={kind}
            // The editor keeps focus and its selection while the bar is pressed.
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              if (menu) run(kind, menu.request.onApplied, menu);
            }}
          >
            {kind === 'ruby' ? 'ルビ' : '傍点'}
          </button>
        ))}
        {onRegisterTerm && menu && menu.doc.sliceString(menu.from, menu.to).trim() !== '' && (
          <button
            type="button"
            className={styles.menuItem}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              const valid = usable(menu);
              close();
              if (valid) onRegisterTerm(menu.doc.sliceString(menu.from, menu.to));
            }}
          >
            用語登録
          </button>
        )}
      </div>
      <dialog
        ref={dialogRef}
        className={dialog}
        aria-labelledby={titleId}
        onClose={() => {
          setRequest(null);
          setNotice('');
        }}
      >
        {request !== null && (
          <form className={styles.form} onSubmit={submit}>
            <h2 className={dialogTitle} id={titleId}>
              ルビ
            </h2>
            <label className={styles.field}>
              親文字
              <TextInput name="base" defaultValue={request.draft.base} autoFocus={!request.draft.base} />
            </label>
            <label className={styles.field}>
              読み
              <TextInput name="reading" defaultValue={request.draft.reading} autoFocus={Boolean(request.draft.base)} />
            </label>
            {notice !== '' && (
              <p className={styles.notice} role="alert">
                {notice}
              </p>
            )}
            <div className={dialogActions}>
              <Button tone="outline" size="control" type="submit">
                挿入
              </Button>
              <Button tone="outline" size="control" type="button" onClick={() => dialogRef.current?.close()}>
                キャンセル
              </Button>
            </div>
          </form>
        )}
      </dialog>
      {!request && notice !== '' && (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      )}
    </>
  );
});
