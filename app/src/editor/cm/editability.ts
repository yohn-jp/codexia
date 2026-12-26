import { history } from '@codemirror/commands';
import { Compartment, type EditorState, Transaction } from '@codemirror/state';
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

const historyCompartment = new Compartment();

export function manuscriptHistory() {
  return historyCompartment.of(history());
}

export function replaceManuscript(state: EditorState, value: string): readonly [Transaction, Transaction] {
  // Mapping a full selection through a replacement would select the entire new revision.
  // Undo entries of the old text would apply to the new one, so the history is dropped with it.
  const replaced = state.update({
    changes: { from: 0, to: state.doc.length, insert: value },
    selection: { anchor: 0 },
    scrollIntoView: true,
    effects: historyCompartment.reconfigure([]),
    annotations: [Transaction.addToHistory.of(false), externalDocumentSync.of(true)],
  });
  return [replaced, replaced.state.update({ effects: historyCompartment.reconfigure(history()) })];
}
