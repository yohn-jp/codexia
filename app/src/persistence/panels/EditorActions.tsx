import { type Dispatch, type RefObject, type SetStateAction, useId, useState } from 'react';
import type { ManuscriptInputHandle } from '../../editor/ManuscriptInput';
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
      <details name={menuGroup} className={`pg-editor-command-menu ${editorStyle.menu}`}>
        <summary className={editorStyle.menuSummary}>その他</summary>
        <div className={editorStyle.menuPanel}>
          {!reading && (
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
          )}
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
    </fieldset>
  );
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
  return (
    <details
      name={menuGroup}
      className={`pg-editor-palette-menu ${editorStyle.menu}`}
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
        event.currentTarget.open = false;
        setPaletteQuery('');
        editorRef.current?.focus();
      }}
    >
      <summary className={editorStyle.menuSummary}>記号と定型文</summary>
      <div className={`pg-editor-symbol-menu ${editorStyle.menuPanel}`}>
        <WritingPalette
          disabled={editorReadOnly}
          buttonClassName={editorStyle.actionButton}
          query={paletteQuery}
          onQueryChange={setPaletteQuery}
          onInsert={entry => editorRef.current?.insert(entry)}
          onFormat={kind => editorRef.current?.format(kind)}
        />
      </div>
    </details>
  );
}
