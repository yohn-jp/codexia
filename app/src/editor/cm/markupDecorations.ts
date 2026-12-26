import type { Range } from '@codemirror/state';
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { type ManuscriptMarkupNode, parseManuscriptMarkup } from '@codexia/contracts/manuscript';
import { isViewComposing } from './compositionGuard';

const delimiter = Decoration.mark({ class: 'cm-markup-delimiter' });
const rubyBase = Decoration.mark({ class: 'cm-ruby-base' });
const rubyReading = Decoration.mark({ class: 'cm-ruby-reading' });
const bouten = Decoration.mark({ class: 'cm-bouten' });

function collect(nodes: ManuscriptMarkupNode[], ranges: Range<Decoration>[]): void {
  for (const node of nodes) {
    if (node.kind === 'ruby') {
      const baseEnd = node.start + 1 + node.base.length;
      ranges.push(
        delimiter.range(node.start, node.start + 1),
        rubyBase.range(node.start + 1, baseEnd),
        delimiter.range(baseEnd, baseEnd + 1),
        rubyReading.range(baseEnd + 1, node.end - 1),
        delimiter.range(node.end - 1, node.end),
      );
    } else if (node.kind === 'bouten') {
      ranges.push(
        delimiter.range(node.start, node.start + 2),
        bouten.range(node.start + 2, node.end - 2),
        delimiter.range(node.end - 2, node.end),
      );
      collect(node.children, ranges);
    }
  }
}

function visibleMarkup(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  let done = 0;
  for (const { from, to } of view.visibleRanges) {
    // The notation never crosses a line, so each visible line is read whole and only once.
    let line = view.state.doc.lineAt(Math.max(from, done));
    while (line.from <= to && line.to >= done) {
      collect(parseManuscriptMarkup(line.text, line.from), ranges);
      done = line.to + 1;
      if (done > view.state.doc.length) break;
      line = view.state.doc.lineAt(done);
    }
  }
  return Decoration.set(ranges, true);
}

/**
 * Styles ruby and emphasis notation without replacing a character, so selection, IME, copy and paste keep working on
 * the source text. While a composition is in progress the marks only move with the edit.
 */
export const markupDecorationsExtension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = visibleMarkup(view);
    }

    update(update: ViewUpdate): void {
      if (isViewComposing(update.view)) this.decorations = this.decorations.map(update.changes);
      else this.decorations = visibleMarkup(update.view);
    }
  },
  { decorations: plugin => plugin.decorations },
);
