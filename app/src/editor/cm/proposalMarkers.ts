import { StateEffect, StateField } from '@codemirror/state';
import { type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

export interface EditorProposalMark {
  changeSetId: string;
  /** Editor offset. */
  offset: number;
}

export const setProposalMarks = StateEffect.define<readonly EditorProposalMark[]>();

const marks = StateField.define<readonly EditorProposalMark[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setProposalMarks)) return effect.value;
    // Text typed after the marks were verified makes their positions unverified.
    return transaction.docChanged ? [] : value;
  },
});

type OpenRef = { current: ((changeSetId: string, invoker: HTMLElement) => void) | undefined };

/**
 * Margin marks in their own element beside the content DOM, so input, selection, IME and Undo are not touched.
 * A CodeMirror layer is not used because it is hidden from assistive technology.
 */
export function proposalMarkersExtension(openRef: OpenRef) {
  const plugin = ViewPlugin.fromClass(
    class {
      private readonly container: HTMLElement;

      constructor(private readonly view: EditorView) {
        this.container = view.scrollDOM.appendChild(document.createElement('div'));
        this.container.className = 'cm-proposal-marks';
        this.schedule();
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.geometryChanged || update.state.field(marks) !== update.startState.field(marks)) this.schedule();
      }

      destroy(): void {
        this.container.remove();
      }

      private schedule(): void {
        this.view.requestMeasure({ key: this, read: view => this.positions(view), write: positions => this.draw(positions) });
      }

      private positions(view: EditorView): Array<{ changeSetId: string; top: number }> {
        const offsetTop = view.documentTop - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
        const seen = new Set<number>();
        return view.state.field(marks).flatMap(mark => {
          if (mark.offset > view.state.doc.length) return [];
          const top = view.lineBlockAt(mark.offset).top + offsetTop;
          // One mark for a line; further proposals are reached from the card.
          if (seen.has(top)) return [];
          seen.add(top);
          return [{ changeSetId: mark.changeSetId, top }];
        });
      }

      private draw(positions: ReadonlyArray<{ changeSetId: string; top: number }>): void {
        this.container.replaceChildren(
          ...positions.map(({ changeSetId, top }) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'cm-proposal-mark';
            button.textContent = '✎';
            button.setAttribute('aria-label', 'この箇所への提案を確認');
            button.setAttribute('aria-haspopup', 'dialog');
            button.style.top = `${top}px`;
            button.addEventListener('click', () => openRef.current?.(changeSetId, button));
            return button;
          }),
        );
      }
    },
  );
  return [marks, plugin];
}
