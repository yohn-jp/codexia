import { isolateHistory } from '@codemirror/commands';
import type { Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { forwardRef, type ReactNode, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { isViewComposing } from './cm/compositionGuard';
import * as styles from './MarkupCommands.css';
import { fitsInside, placeBeside, type SelectionEnds, samePlace, visibleEnds, watchPlacement } from './selectionPlacement';
import { editorOffsetReader, sourceOffsetReader } from './sourceText';
import { lookupWorkCompletion, type RegisteredReading, type ReplacementRange, type WorkCandidate } from './workCompletion';

/** The registered readings of the open work. `unavailable` means they should be there but could not be read. */
export interface ReadingDictionary {
  entries: readonly RegisteredReading[];
  unavailable: boolean;
  /** The latest read has not answered yet; no earlier list is used meanwhile. */
  pending?: boolean;
}

const NO_DICTIONARY: ReadingDictionary = { entries: [], unavailable: false };

export interface WorkCompletionHandle {
  /** The author's explicit request. True when candidates opened; otherwise the reason is shown and nothing changes. */
  open(): boolean;
  close(): void;
  /** Cancels open candidates and keeps the manuscript selection. False when none were open. */
  dismiss(): boolean;
  invalidate(): void;
}

/** One request, bound to the text and selection it read. It is applied at most once. */
interface Offer {
  dictionary: ReadingDictionary;
  view: EditorView;
  doc: Text;
  source: string;
  replace: ReplacementRange;
  anchor: number;
  head: number;
  from: number;
  to: number;
  ends: SelectionEnds;
  candidates: WorkCandidate[];
}

const NOT_APPLICABLE = {
  'no-reading': 'カーソルの直前にかながありません。引きたい読みを選択してください。',
  'inside-markup': 'ルビや傍点の中、またはまたぐ位置では作品補完を使えません。',
  multiline: '1行の中の読みを選択してください。',
  'too-long': '読みが長すぎます。引きたい部分だけを選択してください。',
  'invalid-range': '文字の途中では作品補完を使えません。文字全体を選択してください。',
};
const NO_MATCH = 'この原稿のルビに、一致する読みはありません。';
const NO_MATCH_WITH_DICTIONARY = 'この原稿のルビと登録した読みに、一致する読みはありません。';
const DICTIONARY_UNAVAILABLE = '登録した読みを取得できないため、原稿のルビだけを引いています。';
const DICTIONARY_PENDING = '登録した読みを取得中です。';
const DICTIONARY_CHANGED = '登録した読みを取り直すため候補を閉じました。もう一度呼び出してください。';
const HIDDEN = '対象の本文が画面に収まらないため、候補を開けませんでした。';

function current(offer: Offer, view: EditorView | null, source: string): boolean {
  if (
    !view ||
    view !== offer.view ||
    view.state.doc !== offer.doc ||
    source !== offer.source ||
    view.state.readOnly ||
    isViewComposing(view) ||
    view.state.selection.ranges.length !== 1
  )
    return false;
  if (
    source.slice(offer.replace.from, offer.replace.to) !== offer.replace.text ||
    view.state.sliceDoc(offer.from, offer.to) !== offer.replace.text
  )
    return false;
  const { anchor, head } = view.state.selection.main;
  return anchor === offer.anchor && head === offer.head;
}

/** Whether the offer was built from an earlier list of registered readings. Ruby-only candidates were not. */
function outdated(offer: Offer, dictionary: ReadingDictionary): boolean {
  return offer.dictionary !== dictionary && offer.candidates.some(candidate => candidate.entryIds.length > 0);
}

/** 作品補完の候補。候補を開く・閉じる操作は本文も下書きも変えない。 */
interface WorkCompletionProps {
  view: () => EditorView | null;
  source: () => string;
  dictionary?: ReadingDictionary | undefined;
  /** The manuscript. The candidates follow it, so Tab reaches them from the text. */
  children: ReactNode;
}

export const WorkCompletion = forwardRef<WorkCompletionHandle, WorkCompletionProps>(function WorkCompletion(
  { view: readView, source: readSource, dictionary = NO_DICTIONARY, children },
  ref,
) {
  const listRef = useRef<HTMLDivElement>(null);
  const offerRef = useRef<Offer | null>(null);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [notice, setNotice] = useState('');

  const close = (focus = false) => {
    const closing = offerRef.current;
    if (!closing) return;
    offerRef.current = null;
    setOffer(null);
    listRef.current?.hidePopover();
    if (focus && current(closing, readView(), readSource())) closing.view.focus();
  };

  const open = (): boolean => {
    close();
    const view = readView();
    if (!view || view.state.readOnly || isViewComposing(view)) {
      setNotice('編集できない状態では作品補完を使えません。');
      return false;
    }
    if (view.state.selection.ranges.length > 1) {
      setNotice('選択を1つにしてください。');
      return false;
    }
    const source = readSource();
    const { anchor, head } = view.state.selection.main;
    const toSource = sourceOffsetReader(source);
    const queryStart = toSource(Math.min(anchor, head));
    const result = lookupWorkCompletion(source, queryStart, toSource(Math.max(anchor, head)), dictionary.entries);
    const degraded = dictionary.unavailable ? DICTIONARY_UNAVAILABLE : '';
    const pending = dictionary.pending ? DICTIONARY_PENDING : '';
    if (result.status !== 'candidates') {
      const noMatch = dictionary.entries.length > 0 ? NO_MATCH_WITH_DICTIONARY : NO_MATCH;
      setNotice(result.status === 'no-match' ? `${degraded}${pending}${noMatch}` : NOT_APPLICABLE[result.reason]);
      return false;
    }
    const toEditor = editorOffsetReader(source);
    const from = toEditor(result.replace.from);
    const to = toEditor(result.replace.to);
    if (from === null || to === null) return false;
    // An explicit request shows the target first. Reading coordinates applies the pending scroll at once.
    if (!visibleEnds(view, from, to)) view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'center' }) });
    const ends = visibleEnds(view, from, to);
    if (!ends) {
      setNotice(HIDDEN);
      return false;
    }
    const next = {
      view,
      doc: view.state.doc,
      source,
      replace: result.replace,
      anchor,
      head,
      from,
      to,
      ends,
      candidates: result.candidates,
      dictionary,
    };
    setNotice(degraded);
    offerRef.current = next;
    setOffer(next);
    return true;
  };

  const accept = (bound: Offer, text: string) => {
    // The offer is consumed first, so a second click or key press finds nothing to apply.
    if (offerRef.current !== bound) return;
    const valid =
      !outdated(bound, dictionary) && current(bound, readView(), readSource()) && samePlace(bound.view, bound.from, bound.to, bound.ends);
    close();
    if (!valid) {
      setNotice('原稿が変わったため、適用しませんでした。もう一度呼び出してください。');
      return;
    }
    const { view, from, to } = bound;
    if (view.state.sliceDoc(from, to) !== text)
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
        annotations: isolateHistory.of('full'),
        userEvent: 'input.complete',
        // The chosen spelling is written as it is. Input filters would rewrite an ellipsis in it.
        filter: false,
        scrollIntoView: true,
      });
    view.focus();
  };

  useImperativeHandle(ref, () => ({
    open,
    close: () => close(),
    dismiss: () => {
      if (!offerRef.current) return false;
      close();
      return true;
    },
    invalidate: () => {
      const bound = offerRef.current;
      if (bound && !current(bound, readView(), readSource())) close();
    },
  }));

  // Candidates made from an earlier list of registered readings are withdrawn with it.
  useEffect(() => {
    const bound = offerRef.current;
    if (!bound || !outdated(bound, dictionary)) return;
    offerRef.current = null;
    setOffer(null);
    listRef.current?.hidePopover();
    setNotice(DICTIONARY_CHANGED);
  }, [dictionary]);

  useEffect(() => {
    const list = listRef.current;
    if (!offer || !list || offerRef.current !== offer) return;
    if (!current(offer, readView(), readSource()) || !samePlace(offer.view, offer.from, offer.to, offer.ends)) {
      close();
      return;
    }
    if (!list.matches(':popover-open')) list.showPopover();
    const { fits, fitted } = placeBeside(list, offer.view, offer.ends, true);
    if (!fits || !fitted) {
      close();
      setNotice(HIDDEN);
      return;
    }
    // Showing candidates takes no key from the manuscript: Enter, Space and the arrows stay with the text
    // until the author moves to a candidate. The request may have come from a menu, so the focus returns there.
    offer.view.focus();
    return watchPlacement(
      list,
      offer.view,
      () => offerRef.current !== offer || (samePlace(offer.view, offer.from, offer.to, offer.ends) && fitsInside(list, offer.view)),
      () => {
        offerRef.current = null;
        setOffer(null);
      },
    );
  }, [offer]);

  return (
    <>
      {notice !== '' && (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      )}
      {children}
      <div
        ref={listRef}
        popover="auto"
        role="toolbar"
        aria-orientation="vertical"
        aria-label="作品補完の候補"
        className={styles.candidateList}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close(true);
            return;
          }
          const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
          if (step === 0) return;
          event.preventDefault();
          const buttons = [...event.currentTarget.querySelectorAll('button')];
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          buttons[(at + step + buttons.length) % buttons.length]?.focus();
        }}
        onToggle={event => {
          // Light dismiss by the popover layer ends the request.
          if (event.newState === 'closed' && !event.currentTarget.matches(':popover-open')) {
            offerRef.current = null;
            setOffer(null);
          }
        }}
      >
        {offer?.candidates.map(candidate => (
          <button
            type="button"
            className={styles.menuItem}
            key={`${candidate.text}\n${candidate.reading}\n${candidate.kind ?? ''}`}
            onClick={() => accept(offer, candidate.text)}
          >
            {candidate.text}{' '}
            <small>
              {candidate.reading}
              {candidate.kind ? `・${candidate.kind}` : ''}
            </small>
          </button>
        ))}
      </div>
    </>
  );
});
