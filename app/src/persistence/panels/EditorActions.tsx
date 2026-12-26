import { type Dispatch, type RefObject, type SetStateAction, useId, useState } from 'react';
import type { ManuscriptInputHandle } from '../../editor/ManuscriptInput';
import {
  FONT_SIZE_RANGE,
  parseFontSizeInput,
  storeTypographySettings,
  TYPOGRAPHY_PRESETS,
  type TypographyPresetId,
  type TypographySettings,
  typographyPresetValues,
} from '../../editor/typography';
import { WRITING_SYMBOLS } from '../../editor/writingSymbols';
import { Select, TextInput } from '../../ui/Field';
import { visuallyHidden } from '../../ui/visually-hidden.css';
import type { WorkspaceAuthoringCoordinator } from '../authoring-composition';
import { persistenceLabels } from '../labels';
import * as editorStyle from '../PersistenceEditor.css';
import { ManualSaveButton } from '../SaveStateDisclosure';
import type { WorkspaceSaveProjection } from '../useAuthoringProjection';
import type { DocumentEvidence } from '../useDocumentEvidence';
import type { RevisionHistory } from '../useRevisionHistory';

const MARKUP_COMMANDS = [
  { kind: 'ruby', label: 'ルビ' },
  { kind: 'bouten', label: '傍点' },
] as const;

/**
 * The commands and display settings above the manuscript. A save, a Revision history, an anchor and a change of
 * view are requests: the save machine, the Coordinator and the workspace decide whether they are accepted.
 */
export function EditorActions({
  coordinator,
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
          <label className={editorStyle.setting}>
            組版
            <Select
              data-ux-control="WRT-01.D"
              aria-label="組版プリセット"
              defaultValue=""
              onChange={event => {
                const next = { ...typography, ...typographyPresetValues(event.target.value as TypographyPresetId) };
                setTypography(next);
                storeTypographySettings(next);
              }}
            >
              <option value="" disabled>
                表示設定
              </option>
              {Object.entries(TYPOGRAPHY_PRESETS).map(([id, preset]) => (
                <option key={id} value={id}>
                  {preset.label}
                </option>
              ))}
            </Select>
          </label>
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
          {!reading && (
            <div className={`pg-editor-symbol-menu ${editorStyle.symbols}`}>
              {WRITING_SYMBOLS.map(symbol => (
                <button
                  className={editorStyle.actionButton}
                  key={symbol.id}
                  type="button"
                  aria-label={symbol.ariaLabel}
                  disabled={editorReadOnly}
                  onClick={() => editorRef.current?.insert(symbol.id)}
                >
                  {symbol.label}
                </button>
              ))}
              {MARKUP_COMMANDS.map(command => (
                <button
                  className={editorStyle.actionButton}
                  key={command.kind}
                  type="button"
                  disabled={editorReadOnly}
                  onClick={() => editorRef.current?.format(command.kind)}
                >
                  {command.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </details>
    </fieldset>
  );
}
