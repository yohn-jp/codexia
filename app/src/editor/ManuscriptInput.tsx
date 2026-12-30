import { defaultKeymap, historyKeymap, isolateHistory } from '@codemirror/commands';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { placeholder as cmPlaceholder, drawSelection, EditorView, highlightActiveLine, keymap } from '@codemirror/view';
import { fnv1aHash } from '@codexia/contracts/text-hash';
import { type CSSProperties, forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { bracketPairsExtension } from './cm/bracketPairs';
import { editorCompositionExtension, isViewComposing } from './cm/compositionGuard';
import { dispatchManuscriptTransactions, manuscriptHistory, replaceManuscript } from './cm/editability';
import { ellipsisNormalizeExtension } from './cm/ellipsisNormalize';
import { markupDecorationsExtension } from './cm/markupDecorations';
import { type EditorProposalMark, proposalMarkersExtension, setProposalMarks } from './cm/proposalMarkers';
import { refreshTermAdornments, termAdornmentsExtension } from './cm/termAdornments';
import { externalDocumentSync, setDocumentEvidence, textAnchorDecorationsExtension } from './cm/textAnchorDecorations';
import { manuscriptInput } from './codemirror.css';
import { type DocumentEvidenceState, emptyDocumentEvidence, markEvidenceNeedsReview, type TextChange } from './evidence';
import { MarkupCommands, type MarkupCommandsHandle, type MarkupKind } from './MarkupCommands';
import { entryForShortcut, type PaletteEntry, paletteSettings, planPaletteInsert, shortcutFromEvent } from './palette';
import { createUiSentencePositionIndexCache, type UiSentencePositionIndexCache } from './sentencePositions';
import { editorOffsetReader, sourceEdit, sourceSelection } from './sourceText';
import type { ResolveEditorTerms } from './terms';
import { type ReadingDictionary, WorkCompletion, type WorkCompletionHandle } from './WorkCompletion';
import './terminology.css';

/** Escape in the manuscript that the editor did not use itself. A menu that closes on it cancels the event. */
export const EDITOR_DISMISS = 'codexia:editor-dismiss';

export interface ManuscriptInputHandle {
  focus(options?: FocusOptions): void;
  isComposing(): boolean;
  flushComposition(): Promise<string>;
  readForNavigation(): string;
  /**
   * True only when the manuscript accepted the insertion now. A selection that is off screen is shown first and the
   * insertion is offered beside it; `onApplied` is called if it is accepted there.
   */
  insert(entry: PaletteEntry, onApplied?: () => void): boolean;
  /** ルビ・傍点を現在の選択範囲へ指定する。`onApplied` は原稿へ適用されたときだけ呼ぶ。 */
  format(kind: MarkupKind, onApplied?: () => void): void;
  /** Shows the selection tools for an explicit request, scrolling the selection into view first if needed. */
  openSelectionToolbar(): boolean;
  /** Opens the work completion candidates for the reading at the selection. Nothing is applied. */
  openWorkCompletion(): boolean;
  /** Withdraws candidates when the coordinator opens a new document session. */
  closeWorkCompletion(): void;
  revealOffset(offset: number, focus?: boolean): boolean;
  /** Selects a range given in positions of `source`; false when the manuscript is no longer that text. */
  revealRange(source: string, start: number, end: number): boolean;
  revealReadingOffset(source: string, sourceOffset: number): boolean;
  revealCaret(): boolean;
  /** Returns false when the position was read from another text, which leaves the editor where it is. */
  restorePosition(position: ManuscriptPosition): boolean;
  getScrollTop(): number;
  getSelection(): { from: number; to: number; text: string } | null;
}

export interface ManuscriptPosition {
  cursorSentenceIndex: number | null;
  scrollTop: number;
  /** The manuscript the position was read from. A position of another text is not applied; without it the text is unknown. */
  textHash?: string;
  /** Remote writing requests require a verified Revision. null means a legacy or unsaved position. */
  remoteRevisionId?: string | null;
}

export interface EvidenceRangeRequest {
  revisionId: string;
  from: number;
  to: number;
  quote: string;
}

export interface ManuscriptCaret {
  cursorSentenceIndex: number | null;
  scrollTop: number;
  textHash: string;
  baseRevisionId?: string;
}

export interface ManuscriptInputProps {
  /** Registered readings that work completion offers beside the ruby. */
  readingDictionary?: ReadingDictionary | undefined;
  value: string;
  externalTextRevision: number;
  readOnly?: boolean;
  onChange: (value: string, changes: TextChange[]) => void;
  onSelectionLengthChange?: (length: number) => void;
  onRegisterTerm?: (text: string) => void;
  onSaveExpression?: () => void;
  onSelectionChange?: (selection: { from: number; to: number; text: string } | null) => void;
  /** The caret changed. `read` derives its position when called; it is cheap to report and costs O(n) to read. */
  onCursorPositionChange?: (read: () => ManuscriptCaret) => void;
  requestedPosition?: ManuscriptPosition;
  consumeRequestedPosition?: (position: ManuscriptPosition) => boolean;
  /** The requested position was read from another text and was not applied. */
  onPositionMismatch?: () => void;
  placeholder?: string;
  labelledBy: string;
  style?: CSSProperties;
  resolveTerms?: ResolveEditorTerms;
  onTermNavigate?: (targetPath: string, termId: string) => void;
  termResolutionKey?: string;
  documentRevision?: string;
  evidenceState?: DocumentEvidenceState | null;
  evidenceLoadKey?: number;
  evidenceSourceText?: string;
  onEvidenceChange?: (state: DocumentEvidenceState) => void;
  evidenceRangeRequest?: EvidenceRangeRequest;
  onEvidenceRangeResult?: (request: EvidenceRangeRequest, revealed: boolean) => void;
  /** Proposal positions verified against `evidenceSourceText`, as source offsets. */
  proposalMarks?: ReadonlyArray<{ changeSetId: string; from: number }> | undefined;
  onOpenProposal?: ((changeSetId: string, invoker: HTMLElement) => void) | undefined;
}

/** CodeMirror adapter retaining IME-safe editing, source bracket/ellipsis rules and history keymaps. */
export const ManuscriptInput = forwardRef<ManuscriptInputHandle, ManuscriptInputProps>(function ManuscriptInput(
  {
    value,
    externalTextRevision,
    readOnly = false,
    onChange,
    onSelectionLengthChange,
    onRegisterTerm,
    onSaveExpression,
    onSelectionChange,
    onCursorPositionChange,
    requestedPosition,
    consumeRequestedPosition,
    onPositionMismatch,
    placeholder,
    labelledBy,
    style,
    resolveTerms,
    onTermNavigate,
    termResolutionKey,
    documentRevision = '',
    evidenceState = null,
    evidenceLoadKey = 0,
    evidenceSourceText = value,
    onEvidenceChange,
    evidenceRangeRequest,
    onEvidenceRangeResult,
    readingDictionary,
    proposalMarks,
    onOpenProposal,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const markupRef = useRef<MarkupCommandsHandle>(null);
  const readMarkupView = useCallback(() => viewRef.current, []);
  const completionRef = useRef<WorkCompletionHandle>(null);
  // The text in the editor's own (source) line-break form. It follows the editor's edits and a prop that was applied,
  // never a prop that merely re-rendered late: the parent shows typed text at a bounded rate, so a render can carry a
  // text that the editor has already moved past.
  const sourceTextRef = useRef(value);
  // How many author edits the editor has made. A render's `value` is stale when this has moved since the render.
  const localEditCountRef = useRef(0);
  const renderedEditCount = localEditCountRef.current;
  const readCurrentSource = useCallback(() => sourceTextRef.current, []);
  const sentencePositionIndexRef = useRef<UiSentencePositionIndexCache<EditorState['doc']> | null>(null);
  const editabilityCompartment = useRef(new Compartment()).current;
  const suppressPositionRef = useRef(false);
  const openProposalRef = useRef(onOpenProposal);
  const resolverRef = useRef<ResolveEditorTerms | undefined>(resolveTerms);
  const navigatorRef = useRef<((targetPath: string, termId: string) => void) | undefined>(onTermNavigate);
  const evidenceRef = useRef<DocumentEvidenceState | null>(evidenceState);
  const documentRevisionRef = useRef(documentRevision);
  const revisionTextRef = useRef(evidenceSourceText);
  // The Revision of the last reported caret; null while the author has reported none.
  const reportedCaretRef = useRef<{ revisionId: string | undefined } | null>(null);
  const evidenceCallbackRef = useRef(onEvidenceChange);
  const lastEvidenceLoadKeyRef = useRef(evidenceLoadKey);
  const latestRef = useRef({ onChange, onSelectionLengthChange, onSelectionChange, onCursorPositionChange, onPositionMismatch });
  // CodeMirror reads these through its own listeners and plugins, between renders. They follow the committed props.
  useLayoutEffect(() => {
    openProposalRef.current = onOpenProposal;
    resolverRef.current = resolveTerms;
    navigatorRef.current = onTermNavigate;
    evidenceRef.current = evidenceState;
    documentRevisionRef.current = documentRevision;
    revisionTextRef.current = evidenceSourceText;
    evidenceCallbackRef.current = onEvidenceChange;
    latestRef.current = { onChange, onSelectionLengthChange, onSelectionChange, onCursorPositionChange, onPositionMismatch };
  });

  const sentencePositionIndex = useCallback((doc: EditorState['doc']) => {
    sentencePositionIndexRef.current ??= createUiSentencePositionIndexCache<EditorState['doc']>();
    return sentencePositionIndexRef.current.get(doc);
  }, []);

  const restorePosition = useCallback(
    (position: ManuscriptPosition) => {
      const view = viewRef.current;
      if (!view) return true;
      if (
        position.remoteRevisionId !== undefined &&
        (position.remoteRevisionId !== documentRevisionRef.current ||
          readSourceText(view, sourceTextRef.current) !== revisionTextRef.current)
      )
        return false;
      if (position.textHash !== undefined && position.textHash !== fnv1aHash(view.state.doc.toString())) return false;
      const offset =
        position.cursorSentenceIndex === null ? null : sentencePositionIndex(view.state.doc).offsetAtIndex(position.cursorSentenceIndex);
      suppressPositionRef.current = true;
      if (offset !== null) {
        view.dispatch({
          selection: { anchor: Math.max(0, Math.min(offset, view.state.doc.length)) },
          // The workspace panel, not the editor, scrolls a long manuscript: reveal the caret through it.
          scrollIntoView: true,
          annotations: Transaction.addToHistory.of(false),
        });
      }
      view.scrollDOM.scrollTop = Math.max(0, position.scrollTop);
      requestAnimationFrame(() => {
        suppressPositionRef.current = false;
      });
      return true;
    },
    [sentencePositionIndex],
  );

  // Scrolls the surrounding panel to the caret without moving it. A composition in progress is left alone.
  const revealCaret = useCallback(() => {
    const view = viewRef.current;
    if (!view || isViewComposing(view)) return false;
    view.dispatch({ scrollIntoView: true, annotations: Transaction.addToHistory.of(false) });
    return true;
  }, []);

  // The caret is reported as a reader of its position. The sentence ordinal needs the sentence segmentation of the
  // whole manuscript, which is O(n) after every edit; its only consumer, the resume position, reads it when it
  // flushes. The reader holds the immutable editor state of the report, so it stays exact after the editor is gone.
  const reportPosition = useCallback(
    (view: EditorView): void => {
      if (suppressPositionRef.current) return;
      const report = latestRef.current.onCursorPositionChange;
      if (!report) return;
      const { doc, selection } = view.state;
      const head = selection.main.head;
      const scrollTop = Math.max(0, view.scrollDOM.scrollTop);
      const source = sourceTextRef.current;
      const revisionId = documentRevisionRef.current;
      const baseRevisionId = source === revisionTextRef.current ? revisionId || undefined : undefined;
      reportedCaretRef.current = { revisionId: baseRevisionId };
      report(() => ({
        baseRevisionId,
        cursorSentenceIndex: sentencePositionIndex(doc).indexAtOffset(head),
        scrollTop,
        textHash: fnv1aHash(doc.toString()),
      }));
    },
    [sentencePositionIndex],
  );

  useImperativeHandle(
    ref,
    () => ({
      focus(options) {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        // CodeMirror restores the selection without scrolling. A writing destination also reveals that caret.
        if (options?.preventScroll === false) view.dispatch({ scrollIntoView: true });
      },
      isComposing() {
        const view = viewRef.current;
        return Boolean(view && isViewComposing(view));
      },
      readForNavigation() {
        const view = viewRef.current;
        if (!view) throw new Error('原稿エディタが初期化されていません。本文を保護するため、画面の切り替えを中止しました。');
        if (isViewComposing(view)) throw new Error('日本語入力の変換が完了していません。変換を確定してから画面を切り替えてください。');
        return readSourceText(view, sourceTextRef.current);
      },
      async flushComposition() {
        const view = viewRef.current;
        if (!view) return '';
        if (isViewComposing(view)) {
          view.contentDOM.blur();
          await new Promise<void>(resolve => window.setTimeout(resolve, 0));
          await new Promise<void>(resolve => window.setTimeout(resolve, 0));
          if (isViewComposing(view)) {
            throw new Error('日本語入力の変換が完了していません。変換を確定してから画面を切り替えてください。');
          }
        }
        return readSourceText(view, sourceTextRef.current);
      },
      insert(entry, onApplied) {
        const view = viewRef.current;
        if (!view) return false;
        if (markupRef.current?.selectionHidden()) {
          markupRef.current.reveal({
            action: {
              label: `${entry.label}を挿入`,
              run: () => {
                if (insertPaletteEntry(view, entry)) onApplied?.();
              },
            },
          });
          return false;
        }
        return insertPaletteEntry(view, entry);
      },
      format(kind, onApplied) {
        markupRef.current?.run(kind, onApplied);
      },
      openSelectionToolbar() {
        return markupRef.current?.reveal() ?? false;
      },
      openWorkCompletion() {
        markupRef.current?.close();
        return completionRef.current?.open() ?? false;
      },
      closeWorkCompletion() {
        completionRef.current?.close();
      },
      revealOffset(offset, focus = true) {
        const view = viewRef.current;
        if (!view || isViewComposing(view) || !Number.isSafeInteger(offset) || offset < 0 || offset > view.state.doc.length) return false;
        suppressPositionRef.current = true;
        view.dispatch({
          selection: { anchor: offset },
          scrollIntoView: true,
          annotations: Transaction.addToHistory.of(false),
        });
        if (focus) view.focus();
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            suppressPositionRef.current = false;
          }),
        );
        return true;
      },
      revealRange(source, start, end) {
        const view = viewRef.current;
        if (!view || isViewComposing(view) || readSourceText(view, sourceTextRef.current) !== source) return false;
        const offset = editorOffsetReader(source);
        const anchor = offset(start);
        const head = offset(end);
        if (anchor === null || head === null) return false;
        view.dispatch({ selection: { anchor, head }, scrollIntoView: true, annotations: Transaction.addToHistory.of(false) });
        view.focus();
        return true;
      },
      revealReadingOffset(source, sourceOffset) {
        const view = viewRef.current;
        if (!view || isViewComposing(view) || readSourceText(view, sourceTextRef.current) !== source) return false;
        const offset = editorOffsetReader(source)(sourceOffset);
        if (offset === null) return false;
        // Scroll the surrounding panel without changing the retained selection or undo history.
        view.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'center' }) });
        return true;
      },
      revealCaret,
      restorePosition,
      getScrollTop() {
        return Math.max(0, viewRef.current?.scrollDOM.scrollTop ?? 0);
      },
      getSelection() {
        const view = viewRef.current;
        if (!view) return null;
        const selection = view.state.selection.main;
        return sourceSelection(readSourceText(view, sourceTextRef.current), selection.from, selection.to);
      },
    }),
    [restorePosition, revealCaret],
  );

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    let selectionFrame = 0;
    const state = EditorState.create({
      doc: value,
      extensions: [
        manuscriptHistory(),
        editabilityCompartment.of(editabilityExtensions(readOnly)),
        drawSelection(),
        highlightActiveLine(),
        // The current-line background is opaque and covers the selection layer beneath the text.
        EditorView.editorAttributes.of(view =>
          view.state.selection.ranges.some(range => !range.empty) ? { class: 'cm-has-selection' } : null,
        ),
        keymap.of([
          // Open work completion candidates are cancelled first; the selection they were asked for stays.
          { key: 'Escape', run: () => completionRef.current?.dismiss() ?? false },
          // Consume Escape while the selection tools are visible, ahead of CodeMirror's simplifySelection.
          {
            key: 'Escape',
            run: view => !view.state.readOnly && !isViewComposing(view) && (markupRef.current?.close(true) ?? false),
          },
          // Then an open menu of this manuscript, one surface for each key press.
          {
            key: 'Escape',
            run: view =>
              !isViewComposing(view) &&
              !view.contentDOM.dispatchEvent(new CustomEvent(EDITOR_DISMISS, { bubbles: true, cancelable: true })),
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        bracketPairsExtension(),
        ellipsisNormalizeExtension(),
        editorCompositionExtension(),
        termAdornmentsExtension(resolverRef, navigatorRef),
        textAnchorDecorationsExtension(evidenceRef, documentRevisionRef, evidenceCallbackRef, navigatorRef, sourceTextRef),
        markupDecorationsExtension,
        proposalMarkersExtension(openProposalRef),
        EditorView.domEventHandlers({
          keydown: (event, view) => {
            const writable = !view.state.readOnly && !event.isComposing && !isViewComposing(view);
            const shortcut = writable ? shortcutFromEvent(event) : null;
            const entry = shortcut ? entryForShortcut(paletteSettings(), shortcut) : undefined;
            if (!entry) return false;
            event.preventDefault();
            insertPaletteEntry(view, entry);
            return true;
          },
          pointerdown: () => {
            cancelAnimationFrame(selectionFrame);
            markupRef.current?.close();
            return false;
          },
          pointerup: (event, view) => {
            if (event.button === 0 && event.pointerType === 'mouse' && !isViewComposing(view)) {
              cancelAnimationFrame(selectionFrame);
              selectionFrame = requestAnimationFrame(() => {
                if (viewRef.current === view && view.hasFocus) markupRef.current?.offer();
              });
            }
            return false;
          },
          compositionstart: () => {
            cancelAnimationFrame(selectionFrame);
            markupRef.current?.close();
            completionRef.current?.close();
            return false;
          },
          contextmenu: (event, view) => {
            // The event is not cancelled: the native menu with copy and paste opens as usual.
            if (offersMarkup(event, view)) markupRef.current?.offer();
            return false;
          },
        }),
        styleNonceExtension(),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          id: 'manuscript',
          'aria-labelledby': labelledBy,
          'aria-multiline': 'true',
          role: 'textbox',
          spellcheck: 'false',
          autocapitalize: 'off',
          enterkeyhint: 'enter',
        }),
        EditorView.updateListener.of(update => {
          markupRef.current?.invalidate();
          if (update.docChanged || update.selectionSet) completionRef.current?.close();
          else completionRef.current?.invalidate();
          if (update.docChanged && !update.transactions.some(transaction => transaction.annotation(externalDocumentSync))) {
            const textChanges: TextChange[] = [];
            update.changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
              textChanges.push({ from, to, insert: inserted.toString() });
            });
            const edit = sourceEdit(sourceTextRef.current, textChanges);
            sourceTextRef.current = edit.markdown;
            localEditCountRef.current += 1;
            latestRef.current.onChange(edit.markdown, edit.changes);
          }
          if (update.docChanged || update.selectionSet) {
            const selection = update.state.selection.main;
            latestRef.current.onSelectionLengthChange?.(selection.empty ? 0 : Math.abs(selection.to - selection.from));
            latestRef.current.onSelectionChange?.(sourceSelection(sourceTextRef.current, selection.from, selection.to));
            if (viewRef.current) reportPosition(viewRef.current);
          }
        }),
        placeholder ? cmPlaceholder(placeholder) : [],
      ],
    });
    const view = new EditorView({ state, parent, dispatchTransactions: dispatchManuscriptTransactions });
    viewRef.current = view;
    const onScroll = () => {
      cancelAnimationFrame(selectionFrame);
      markupRef.current?.close();
      reportPosition(view);
    };
    view.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
    // A panel that scrolls the whole manuscript also withdraws the bar that a finished selection has reserved.
    const onSurroundingScroll = (event: Event) => {
      if (event.target === document || (event.target instanceof Node && event.target.contains(view.dom)))
        cancelAnimationFrame(selectionFrame);
    };
    window.addEventListener('scroll', onSurroundingScroll, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(selectionFrame);
      window.removeEventListener('scroll', onSurroundingScroll, { capture: true });
      view.scrollDOM.removeEventListener('scroll', onScroll);
      view.destroy();
      viewRef.current = null;
    };
    // CodeMirror initializes once; changing value and callbacks flow through refs and the sync effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (view) view.dispatch({ effects: editabilityCompartment.reconfigure(editabilityExtensions(readOnly)) });
  }, [editabilityCompartment, readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (view) view.dispatch({ effects: refreshTermAdornments.of(null) });
  }, [resolveTerms, onTermNavigate, termResolutionKey]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || lastEvidenceLoadKeyRef.current === evidenceLoadKey) return;
    lastEvidenceLoadKeyRef.current = evidenceLoadKey;
    const next =
      evidenceState?.positionsTrusted && readSourceText(view, sourceTextRef.current) !== evidenceSourceText
        ? markEvidenceNeedsReview(evidenceState)
        : (evidenceState ?? emptyDocumentEvidence(value, documentRevision));
    view.dispatch({ effects: setDocumentEvidence.of(next) });
  }, [evidenceLoadKey, evidenceState, evidenceSourceText, value, documentRevision]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // The author typed after this render. Its `value` is older than the editor's text, and the parent will render the
    // newer text; replacing the editor with the older one would discard what was typed.
    if (localEditCountRef.current !== renderedEditCount) return;
    // The parent can reflect the same edit; the exact source is already in the editor.
    if (sourceTextRef.current === value) return;
    completionRef.current?.close();
    if (readSourceText(view, value) === value) {
      sourceTextRef.current = value;
      return;
    }
    sourceTextRef.current = value;
    view.dispatch(replaceManuscript(view.state, value));
    // The render's edit count is read once per render; the effect re-runs when the prop changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalTextRevision, value]);

  // Declared after the text sync, which it reads. Positions of another text are not shown.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const offset = editorOffsetReader(value);
    const next: EditorProposalMark[] =
      readSourceText(view, sourceTextRef.current) === value
        ? (proposalMarks ?? []).flatMap(mark => {
            const position = offset(mark.from);
            return position === null ? [] : [{ changeSetId: mark.changeSetId, offset: position }];
          })
        : [];
    view.dispatch({ effects: setProposalMarks.of(next) });
  }, [proposalMarks, value, externalTextRevision]);

  // A save gives the text in the editor a new Revision without moving the caret. Report the caret again, so that the
  // resume position names the Revision it can be restored on. Declared after the text sync, which it reads.
  useEffect(() => {
    const view = viewRef.current;
    const reported = reportedCaretRef.current;
    if (!view || !reported || reported.revisionId === documentRevision) return;
    if (readSourceText(view, sourceTextRef.current) === evidenceSourceText) reportPosition(view);
  }, [documentRevision, evidenceSourceText, reportPosition]);

  useEffect(() => {
    if (!requestedPosition || !consumeRequestedPosition) return;
    const frame = requestAnimationFrame(() => {
      if (viewRef.current && consumeRequestedPosition(requestedPosition) && !restorePosition(requestedPosition)) {
        latestRef.current.onPositionMismatch?.();
        revealCaret();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [consumeRequestedPosition, requestedPosition, restorePosition, revealCaret]);

  useEffect(() => {
    if (!evidenceRangeRequest || !onEvidenceRangeResult) return;
    const request = evidenceRangeRequest;
    const frame = requestAnimationFrame(() => {
      const view = viewRef.current;
      const offset = editorOffsetReader(evidenceSourceText);
      const from = offset(request.from);
      const to = offset(request.to);
      const valid =
        view &&
        !isViewComposing(view) &&
        request.revisionId === documentRevisionRef.current &&
        readSourceText(view, sourceTextRef.current) === evidenceSourceText &&
        from !== null &&
        to !== null &&
        to > from &&
        evidenceSourceText.slice(request.from, request.to) === request.quote;
      if (view && valid) {
        view.dispatch({
          selection: { anchor: from, head: to },
          scrollIntoView: true,
          annotations: Transaction.addToHistory.of(false),
        });
        view.focus();
      }
      onEvidenceRangeResult(request, Boolean(valid));
    });
    return () => cancelAnimationFrame(frame);
  }, [evidenceRangeRequest, onEvidenceRangeResult, evidenceSourceText]);

  return (
    <>
      {/* Before the manuscript, so that why an operation was refused shows beside the actions that asked for it. */}
      <MarkupCommands ref={markupRef} view={readMarkupView} onRegisterTerm={onRegisterTerm} onSaveExpression={onSaveExpression} />
      <WorkCompletion ref={completionRef} view={readMarkupView} source={readCurrentSource} dictionary={readingDictionary}>
        <div
          ref={containerRef}
          className={`manuscript-input ${manuscriptInput}`}
          // biome-ignore lint/style/noInlineStyles: Runtime manuscript typography is passed through typed CSS variables.
          style={style}
          data-testid="manuscript-input"
        />
      </WorkCompletion>
    </>
  );
});

/** A palette insertion is one Undo step. A read-only or composing editor is left alone. */
function insertPaletteEntry(view: EditorView, entry: PaletteEntry): boolean {
  if (view.state.readOnly || isViewComposing(view)) return false;
  const before = view.state.doc;
  const selection = view.state.selection.main;
  const plan = planPaletteInsert(view.state.doc.toString(), selection.from, selection.to, entry);
  view.dispatch({
    changes: { from: plan.from, to: plan.to, insert: plan.insert },
    selection: { anchor: plan.cursor },
    annotations: isolateHistory.of('full'),
    userEvent: 'input.type',
    // Wrapping only adds the marks around the selection. Input filters would rewrite ellipses already inside it.
    filter: entry.after === undefined,
  });
  view.focus();
  // Input filters (ellipsis pairs) may have moved the caret with their own edit, so it is read from the result.
  view.dispatch({ scrollIntoView: true });
  const cursorDomPosition = view.domAtPos(view.state.selection.main.head);
  view.contentDOM.ownerDocument.getSelection()?.collapse(cursorDomPosition.node, cursorDomPosition.offset);
  return view.state.doc !== before;
}

/** The formatting bar is offered for a selection within one line of a writable manuscript. */
function offersMarkup(event: MouseEvent, view: EditorView): boolean {
  const { from, to, empty } = view.state.selection.main;
  if (empty || view.state.readOnly || isViewComposing(view) || to > view.state.doc.lineAt(from).to) return false;
  const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
  return position !== null && position >= from && position <= to;
}

function styleNonceExtension() {
  const nonce = document.querySelector<HTMLMetaElement>('meta[name="codexia-style-nonce"]')?.content;
  return nonce && nonce !== '__CODEXIA_STYLE_NONCE__' ? EditorView.cspNonce.of(nonce) : [];
}

function editabilityExtensions(readOnly: boolean) {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

/** CodeMirror represents all line breaks as LF. A navigation read must retain unchanged source bytes. */
function readSourceText(view: EditorView, source: string): string {
  const text = view.state.doc.toString();
  return source.includes('\r') && source.replace(/\r\n?/gu, '\n') === text ? source : text;
}
