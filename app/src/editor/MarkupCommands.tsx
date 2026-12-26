import { isolateHistory } from '@codemirror/commands';
import type { Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { type FormEvent, forwardRef, type KeyboardEvent, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { dialog, dialogActions, dialogTitle } from '../ui/dialog.css';
import { TextInput } from '../ui/Field';
import { isViewComposing } from './cm/compositionGuard';
import * as styles from './MarkupCommands.css';
import { type MarkupEdit, planBouten, planRuby, type RubyDraft, rubyDraft } from './markupEdits';

export type MarkupKind = 'ruby' | 'bouten';

export interface MarkupCommandsHandle {
  run(kind: MarkupKind): void;
  openMenu(x: number, y: number): void;
}

/** The manuscript text and line a ruby dialog was opened on. A changed text is never written over. */
interface RubyRequest {
  doc: Text;
  lineFrom: number;
  line: string;
  draft: RubyDraft;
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
    scrollIntoView: true,
  });
}

/** ルビ・傍点の操作。右クリックメニューと「表示と書式」は同じ `run` を使う。 */
export const MarkupCommands = forwardRef<MarkupCommandsHandle, { view: () => EditorView | null }>(function MarkupCommands(
  { view: readView },
  ref,
) {
  const titleId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [request, setRequest] = useState<RubyRequest | null>(null);
  const [notice, setNotice] = useState('');

  const writableView = () => {
    const view = readView();
    return view && !view.state.readOnly && !isViewComposing(view) ? view : null;
  };

  const run = (kind: MarkupKind) => {
    menuRef.current?.hidePopover();
    const view = writableView();
    if (!view) return;
    const selected = selectedLine(view);
    setNotice('');
    if (kind === 'ruby') {
      const draft = selected && rubyDraft(selected.line.text, selected.from, selected.to);
      if (selected && draft) setRequest({ doc: view.state.doc, lineFrom: selected.line.from, line: selected.line.text, draft });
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

  useImperativeHandle(ref, () => ({ run, openMenu: (x, y) => setMenu({ x, y }) }));

  useEffect(() => {
    const element = menuRef.current;
    if (!menu || !element) return;
    element.showPopover();
    element.querySelector('button')?.focus();
  }, [menu]);

  useEffect(() => {
    if (request) dialogRef.current?.showModal();
  }, [request]);

  const moveMenuFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll('button')];
    const step = event.key === 'ArrowDown' ? 1 : -1;
    items[(items.indexOf(document.activeElement as HTMLButtonElement) + step + items.length) % items.length]?.focus();
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const view = writableView();
    if (!request || !view || view.state.doc !== request.doc) {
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
        role="menu"
        aria-label="書式"
        className={styles.menu}
        // biome-ignore lint/style/noInlineStyles: The menu opens at the pointer position.
        style={menu ? { insetInlineStart: menu.x, insetBlockStart: menu.y } : undefined}
        onKeyDown={moveMenuFocus}
        onToggle={event => {
          if (event.newState !== 'closed') return;
          setMenu(null);
          if (!dialogRef.current?.open) readView()?.focus();
        }}
      >
        <button type="button" role="menuitem" className={styles.menuItem} onClick={() => run('ruby')}>
          ルビ
        </button>
        <button type="button" role="menuitem" className={styles.menuItem} onClick={() => run('bouten')}>
          傍点
        </button>
        <p className={styles.menuHint}>通常のメニューは Shift+右クリック</p>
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
