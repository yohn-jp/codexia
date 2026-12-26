import { isolateHistory } from '@codemirror/commands';
import type { Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { type FormEvent, forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { dialog, dialogActions, dialogTitle } from '../ui/dialog.css';
import { TextInput } from '../ui/Field';
import { isViewComposing } from './cm/compositionGuard';
import * as styles from './MarkupCommands.css';
import { type MarkupEdit, planBouten, planRuby, type RubyDraft, rubyDraft } from './markupEdits';

export type MarkupKind = 'ruby' | 'bouten';

export interface MarkupCommandsHandle {
  run(kind: MarkupKind): void;
  /** Opens the existing selection tools, optionally returning focus to the first action for a keyboard request. */
  offer(focus?: boolean): boolean;
  close(focus?: boolean): boolean;
  invalidate(): void;
}

/** The manuscript text and line a ruby dialog was opened on. A changed text is never written over. */
interface RubyRequest {
  target: SelectionTarget;
  lineFrom: number;
  line: string;
  draft: RubyDraft;
}

interface SelectionOffer {
  view: EditorView;
  doc: Text;
  from: number;
  to: number;
  x: number;
  top: number;
  bottom: number;
  focus: boolean;
}

type SelectionTarget = Pick<SelectionOffer, 'view' | 'doc' | 'from' | 'to'>;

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

  const close = (focus = false): boolean => {
    const offer = offerRef.current;
    if (!offer) return false;
    offerRef.current = null;
    setMenu(null);
    menuRef.current?.hidePopover();
    if (focus && stillSelected(offer, readView())) offer.view.focus();
    return true;
  };

  const offer = (focus = false): boolean => {
    const view = writableView();
    if (!view) return false;
    const { from, to, empty } = view.state.selection.main;
    if (empty || to > view.state.doc.lineAt(from).to) {
      if (focus) setNotice('1行の本文を選択してください。');
      return false;
    }
    const first = view.coordsAtPos(from, 1);
    const last = view.coordsAtPos(to, -1);
    if (!first || !last) return false;
    const next = {
      ...selectionTarget(view),
      x: first.left,
      top: Math.min(first.top, last.top),
      bottom: Math.max(first.bottom, last.bottom),
      focus,
    };
    offerRef.current = next;
    setMenu(next);
    return true;
  };

  const run = (kind: MarkupKind, bound?: SelectionOffer) => {
    const view = writableView();
    const valid = !bound || stillSelected(bound, view);
    close();
    if (!view || !valid) return;
    const selected = selectedLine(view);
    setNotice('');
    if (kind === 'ruby') {
      const draft = selected && rubyDraft(selected.line.text, selected.from, selected.to);
      if (selected && draft) setRequest({ target: selectionTarget(view), lineFrom: selected.line.from, line: selected.line.text, draft });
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
  };

  useImperativeHandle(ref, () => ({
    run,
    offer,
    close,
    invalidate: () => {
      const current = offerRef.current;
      if (current && !stillSelected(current, readView())) close();
    },
  }));

  useEffect(() => {
    const bar = menuRef.current;
    if (!menu || !bar || offerRef.current !== menu || !stillSelected(menu, readView())) return;
    shownOfferRef.current = menu;
    if (!bar.matches(':popover-open')) bar.showPopover();
    const { width, height } = bar.getBoundingClientRect();
    // Place the small bar above the selected text, or below it when the viewport edge leaves no room.
    bar.style.insetInlineStart = `${Math.max(8, Math.min(menu.x, window.innerWidth - width - 8))}px`;
    const above = menu.top - height - 8;
    bar.style.insetBlockStart = `${Math.max(8, Math.min(above >= 8 ? above : menu.bottom + 8, window.innerHeight - height - 8))}px`;
    if (menu.focus) bar.querySelector('button')?.focus({ preventScroll: true });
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
    const data = new FormData(event.currentTarget);
    const edit = planRuby(request.line, request.draft, String(data.get('base')), String(data.get('reading')));
    if (!edit) {
      setNotice('親文字と読みを入力してください。《》と｜は使えません。');
      return;
    }
    apply(view, request.lineFrom, edit);
    dialogRef.current?.close();
    view.focus();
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
        {(['ruby', 'bouten'] as const).map(kind => (
          <button
            type="button"
            className={styles.menuItem}
            key={kind}
            // The editor keeps focus and its selection while the bar is pressed.
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              if (menu) run(kind, menu);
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
              const valid = stillSelected(menu, readView());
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
