import { type Dispatch, type ReactNode, type RefObject, type SetStateAction, useCallback, useEffect, useId, useRef, useState } from 'react';
import { EDITOR_DISMISS, type ManuscriptInputHandle } from '../../editor/ManuscriptInput';
import type { SelectionAction } from '../../editor/MarkupCommands';
import { TypographyPresets } from '../../editor/TypographyPresets';
import { FONT_SIZE_RANGE, parseFontSizeInput, storeTypographySettings, type TypographySettings } from '../../editor/typography';
import { WritingPalette } from '../../editor/WritingPalette';
import { Select, TextInput } from '../../ui/Field';
import { visuallyHidden } from '../../ui/visually-hidden.css';
import type { WorkspaceAuthoringCoordinator } from '../authoring-composition';
import { persistenceLabels } from '../labels';
import * as editorStyle from '../PersistenceEditor.css';
import { ManualSaveButton } from '../SaveStateDisclosure';
import type { WorkspaceSaveProjection } from '../useAuthoringProjection';
import type { DocumentEvidence } from '../useDocumentEvidence';
import type { RevisionHistory } from '../useRevisionHistory';

/**
 * The commands and display settings above the manuscript. A save, a Revision history, an anchor and a change of
 * view are requests: the save machine, the Coordinator and the workspace decide whether they are accepted.
 */
export function EditorActions({
  coordinator,
  documentKey,
  reading,
  toggleReading,
  editorRef,
  saveDocument,
  requestPrint,
  createAnchor,
  saveProjection,
  hasConflict,
  documentEvidence,
  revisionHistory,
  typography,
  setTypography,
  readingDirection,
  setReadingDirection,
  editorReadOnly,
  proposalMarker,
  selectionActions,
  reviewTools,
}: {
  coordinator: WorkspaceAuthoringCoordinator;
  documentKey: string;
  reading: boolean;
  toggleReading: () => void;
  editorRef: RefObject<ManuscriptInputHandle | null>;
  saveDocument: (request: 'save' | 'retry') => void;
  requestPrint: () => void;
  createAnchor: () => Promise<void>;
  saveProjection: WorkspaceSaveProjection;
  hasConflict: boolean;
  documentEvidence: Pick<DocumentEvidence, 'loading' | 'issue'>;
  revisionHistory: Pick<RevisionHistory, 'toggle'>;
  typography: TypographySettings;
  setTypography: Dispatch<SetStateAction<TypographySettings>>;
  readingDirection: 'horizontal' | 'vertical';
  setReadingDirection: (direction: 'horizontal' | 'vertical') => void;
  editorReadOnly: boolean;
  /** 原稿への提案の入口。本文を動かさないよう、操作列の中に置く。 */
  proposalMarker: ReactNode;
  selectionActions: readonly SelectionAction[];
  reviewTools: readonly { label: string; run: () => void }[];
}) {
  const [fontSizeDraft, setFontSizeDraft] = useState<string | null>(null);
  const menuGroup = useId();
  return (
    <fieldset className={`pg-editor-actions ${reading ? editorStyle.readingActions : editorStyle.actions}`} aria-label="原稿の操作">
      <legend className={visuallyHidden}>原稿の操作</legend>
      <ManualSaveButton coordinator={coordinator} className={editorStyle.actionButton} onSave={saveDocument} />
      <button className={editorStyle.actionButton} type="button" data-ux-control="WRT-01.B" aria-pressed={reading} onClick={toggleReading}>
        {reading ? persistenceLabels.backToEditing : persistenceLabels.read}
      </button>
      {!reading && (
        <>
          <details name={menuGroup} className={`pg-editor-selection-menu ${editorStyle.menu}`}>
            <summary className={editorStyle.menuSummary}>選択範囲</summary>
            <div className={editorStyle.menuPanel}>
              <button
                className={editorStyle.actionButton}
                type="button"
                disabled={editorReadOnly}
                onClick={event => {
                  if (editorRef.current?.openSelectionToolbar()) {
                    const details = event.currentTarget.closest('details');
                    if (details) details.open = false;
                  }
                }}
              >
                選択範囲の操作
              </button>
              {selectionActions.map(action => (
                <button
                  className={editorStyle.actionButton}
                  type="button"
                  key={action.label}
                  data-ux-control={action.control}
                  disabled={editorReadOnly || action.disabled}
                  onClick={event => {
                    const editor = editorRef.current;
                    if (!editor || editor.isComposing()) return;
                    if (!editor.getSelection()?.text.trim()) {
                      editor.openSelectionToolbar();
                      return;
                    }
                    const details = event.currentTarget.closest('details');
                    if (details) details.open = false;
                    action.run();
                  }}
                >
                  {action.label}
                </button>
              ))}
            </div>
          </details>
          <button
            className={editorStyle.actionButton}
            type="button"
            disabled={editorReadOnly}
            onClick={() => editorRef.current?.openWorkCompletion()}
          >
            作品補完
          </button>
        </>
      )}
      {reviewTools.length > 0 && (
        <details name={menuGroup} className={editorStyle.menu}>
          <summary className={editorStyle.menuSummary}>見直す</summary>
          <div className={editorStyle.menuPanel}>
            {reviewTools.map(tool => (
              <button
                className={editorStyle.actionButton}
                type="button"
                key={tool.label}
                onClick={event => {
                  const details = event.currentTarget.closest('details');
                  if (details) details.open = false;
                  tool.run();
                }}
              >
                {tool.label}
              </button>
            ))}
          </div>
        </details>
      )}
      <details name={menuGroup} className={`pg-editor-command-menu ${editorStyle.menu}`}>
        <summary className={editorStyle.menuSummary}>原稿</summary>
        <div className={editorStyle.menuPanel}>
          <button className={editorStyle.actionButton} type="button" onClick={requestPrint}>
            印刷
          </button>
          <button
            className={editorStyle.actionButton}
            type="button"
            data-ux-control="WRT-02.A"
            onClick={revisionHistory.toggle}
            disabled={saveProjection.dirty || hasConflict}
          >
            {persistenceLabels.revisionHistory}
          </button>
          {Boolean(reading) && (
            <button
              className={editorStyle.actionButton}
              type="button"
              data-ux-control="WRT-01.C"
              onClick={() => void createAnchor()}
              disabled={
                saveProjection.dirty ||
                hasConflict ||
                saveProjection.save !== 'saved' ||
                documentEvidence.loading ||
                Boolean(documentEvidence.issue)
              }
            >
              {persistenceLabels.anchorSelection}
            </button>
          )}
        </div>
      </details>
      <details name={menuGroup} className={`pg-editor-display-menu ${editorStyle.menu}`}>
        <summary className={editorStyle.menuSummary}>表示と書式</summary>
        <div className={editorStyle.menuPanel}>
          <TypographyPresets
            typography={typography}
            buttonClassName={editorStyle.actionButton}
            settingClassName={editorStyle.setting}
            onApply={values => {
              const next = { ...typography, ...values };
              setTypography(next);
              storeTypographySettings(next);
            }}
          />
          <label className={editorStyle.setting}>
            文字サイズ
            <TextInput
              aria-label="原稿の文字サイズ"
              type="number"
              min={FONT_SIZE_RANGE.min}
              max={FONT_SIZE_RANGE.max}
              value={fontSizeDraft ?? String(typography.fontSize)}
              onChange={event => {
                const raw = event.target.value;
                setFontSizeDraft(raw);
                const fontSize = parseFontSizeInput(raw);
                if (fontSize === null) return;
                const next = { ...typography, fontSize };
                setTypography(next);
                storeTypographySettings(next);
              }}
              onBlur={() => setFontSizeDraft(null)}
            />
          </label>
          {Boolean(reading) && (
            <label className={editorStyle.setting}>
              組方向
              <Select
                aria-label="組方向"
                value={readingDirection}
                onChange={event => setReadingDirection(event.target.value as 'horizontal' | 'vertical')}
              >
                <option value="horizontal">横書き</option>
                <option value="vertical">縦書き</option>
              </Select>
            </label>
          )}
        </div>
      </details>
      {!reading && <WritingPaletteMenu key={documentKey} menuGroup={menuGroup} editorRef={editorRef} editorReadOnly={editorReadOnly} />}
      {proposalMarker}
    </fieldset>
  );
}

/**
 * Places an open menu panel from the action row: as near its summary as possible without leaving the row. The panel
 * follows a changed split, a wrapped row and its own content.
 */
function useMenuPlacement(menuRef: RefObject<HTMLDetailsElement | null>, panelRef: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const menu = menuRef.current;
    const panel = panelRef.current;
    const row = menu?.parentElement;
    if (!menu || !panel || !row) return;
    const place = () => {
      if (!menu.open) return;
      panel.style.left = `${Math.max(0, Math.min(menu.offsetLeft, row.clientWidth - panel.offsetWidth))}px`;
      panel.style.top = `${menu.offsetTop + menu.offsetHeight + 4}px`;
    };
    const observer = new ResizeObserver(place);
    observer.observe(row);
    observer.observe(panel);
    menu.addEventListener('toggle', place);
    return () => {
      observer.disconnect();
      menu.removeEventListener('toggle', place);
    };
  }, [menuRef, panelRef]);
}

/** Menu-local search state is discarded with the editing surface or its document. */
function WritingPaletteMenu({
  menuGroup,
  editorRef,
  editorReadOnly,
}: {
  menuGroup: string;
  editorRef: RefObject<ManuscriptInputHandle | null>;
  editorReadOnly: boolean;
}) {
  const [paletteQuery, setPaletteQuery] = useState('');
  const menuRef = useRef<HTMLDetailsElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    if (menuRef.current) menuRef.current.open = false;
    setPaletteQuery('');
  }, []);
  // Escape pressed back in the manuscript closes the palette that was left open over it.
  useEffect(() => {
    const dismiss = (event: Event) => {
      const menu = menuRef.current;
      if (!menu?.open || !menu.closest('section')?.contains(event.target as Node)) return;
      event.preventDefault();
      close();
    };
    document.addEventListener(EDITOR_DISMISS, dismiss);
    return () => document.removeEventListener(EDITOR_DISMISS, dismiss);
  }, [close]);
  useMenuPlacement(menuRef, panelRef);
  return (
    <details
      ref={menuRef}
      name={menuGroup}
      className={`pg-editor-palette-menu ${editorStyle.paletteMenu}`}
      onToggle={event => {
        if (!event.currentTarget.open) setPaletteQuery('');
      }}
      onKeyDown={event => {
        if (
          event.key !== 'Escape' ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          editorRef.current?.isComposing() ||
          !event.currentTarget.open
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        close();
        editorRef.current?.focus();
      }}
    >
      <summary className={editorStyle.menuSummary}>記号と定型文</summary>
      <div ref={panelRef} className={`pg-editor-symbol-menu ${editorStyle.menuPanel} ${editorStyle.placedMenuPanel}`}>
        <WritingPalette
          disabled={editorReadOnly}
          buttonClassName={editorStyle.actionButton}
          query={paletteQuery}
          onQueryChange={setPaletteQuery}
          onInsert={entry => {
            if (editorRef.current?.insert(entry, close)) close();
          }}
          onFormat={kind => editorRef.current?.format(kind, close)}
        />
      </div>
    </details>
  );
}
