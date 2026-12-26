import { type EditorState, Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { externalDocumentSync } from './textAnchorDecorations';

export function dispatchManuscriptTransactions(transactions: readonly Transaction[], view: Pick<EditorView, 'update'>): void {
  // Some CodeMirror commands opt out of state transaction filters.
  if (
    transactions.some(
      transaction => transaction.startState.readOnly && transaction.docChanged && !transaction.annotation(externalDocumentSync),
    )
  )
    return;
  view.update(transactions);
}

export function replaceManuscript(state: EditorState, value: string): Transaction {
  // Mapping a full selection through a replacement would select the entire new revision.
  return state.update({
    changes: { from: 0, to: state.doc.length, insert: value },
    selection: { anchor: 0 },
    scrollIntoView: true,
    annotations: [Transaction.addToHistory.of(false), externalDocumentSync.of(true)],
  });
}
