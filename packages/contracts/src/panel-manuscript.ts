import type { BrowserManuscript, BrowserModuleContext } from './index.js';
import type { PanelForm } from './panel-form.js';

type ManuscriptContext = Pick<BrowserModuleContext, 'readManuscript' | 'revealManuscript'>;
type Scope = 'open' | 'selection' | 'other';

/** The text one run analyzes. `reveal` exists only when positions in `text` can be shown in the open manuscript. */
export interface AnalysisTarget {
  text: string;
  sceneId?: string;
  /** Names what is analyzed, for the status line. */
  label: string;
  reveal?(start: number, end: number): boolean;
}

export interface TargetChooser {
  element: HTMLElement;
  /** Reads the chosen text now. A string says why there is nothing to read. */
  read(): AnalysisTarget | string;
}

let chooserCount = 0;

/** Lets the author analyze the open manuscript or its selection, with pasted text as the alternative. */
export function manuscriptTarget(
  context: ManuscriptContext,
  form: PanelForm,
  other: HTMLTextAreaElement,
  dispose: Array<() => void>,
): TargetChooser {
  const name = `analysis-target-${++chooserCount}`;
  let scope: Scope = 'open';
  // The host styles `field` with its own display, so the unstyled wrapper is what gets hidden.
  const pasted = form.el('div');
  pasted.append(form.field('調べる文章', other));
  pasted.hidden = true;
  const choice = (value: Scope, label: string) => {
    const input = form.el('input');
    input.type = 'radio';
    input.name = name;
    input.value = value;
    input.checked = value === scope;
    const onChange = () => {
      scope = value;
      pasted.hidden = value !== 'other';
    };
    input.addEventListener('change', onChange);
    dispose.push(() => input.removeEventListener('change', onChange));
    return form.consent(label, input);
  };
  return {
    element: form.stack(
      form.actions(choice('open', '開いている原稿'), choice('selection', '原稿の選択範囲'), choice('other', '別の文章を貼り付ける')),
      pasted,
    ),
    read() {
      if (scope === 'other') return { text: other.value, label: '貼り付けた文章' };
      const manuscript = context.readManuscript?.();
      if (!manuscript) return '原稿を開き、入力の変換を確定してから実行してください。';
      if (scope === 'open') return target(context, manuscript, 0, manuscript.text.length, '開いている原稿');
      const { selection } = manuscript;
      if (!selection) return '原稿で調べる範囲を選択してから実行してください。';
      return target(context, manuscript, selection.start, selection.end, '選択範囲');
    },
  };
}

function target(context: ManuscriptContext, manuscript: BrowserManuscript, from: number, to: number, label: string): AnalysisTarget {
  const { documentPath, sceneId, text } = manuscript;
  return {
    text: text.slice(from, to),
    sceneId,
    label: `${label}（${[...text.slice(from, to)].length.toLocaleString('ja-JP')}字）`,
    reveal: context.revealManuscript
      ? (start, end) => context.revealManuscript?.({ documentPath, text, start: from + start, end: from + end }) ?? false
      : undefined,
  };
}

/** A button that selects one finding in the manuscript; it reports in `status` when the manuscript has changed since. */
export function revealButton(
  form: PanelForm,
  analyzed: AnalysisTarget,
  range: { start: number; end: number },
  status: HTMLElement,
): HTMLButtonElement | null {
  if (!analyzed.reveal) return null;
  const excerpt = analyzed.text.slice(range.start, range.end).replace(/\s+/gu, ' ').trim();
  const shown = [...excerpt].length > 24 ? `${[...excerpt].slice(0, 24).join('')}…` : excerpt;
  const button = form.button(shown ? `本文で表示：${shown}` : '本文で表示');
  button.addEventListener('click', () => {
    if (!analyzed.reveal?.(range.start, range.end))
      status.textContent = '本文が変わったか閉じられたため、移動できません。もう一度実行してください。';
  });
  return button;
}
