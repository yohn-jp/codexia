import { snapshotKey } from '@codexia/contracts';
import type { CSSProperties, RefObject } from 'react';
import type { EvidenceRangeRequest, ManuscriptCaret, ManuscriptInputHandle, ManuscriptPosition } from '../../editor/ManuscriptInput';
import type { EditorTermSpan } from '../../editor/terms';
import { ActiveCharacterCount, ActiveManuscriptInput, ActiveReadingText } from '../ActiveTextViews';
import type { WorkspaceAuthoringCoordinator } from '../authoring-composition';
import { persistenceLabels } from '../labels';
import * as editorColumn from '../PersistenceEditorColumn.css';
import * as readingStyle from '../PersistenceReading.css';
import { ManuscriptProposalBar, useManuscriptProposals } from '../proposals/SubjectProposals';
import type { ActiveStructure } from '../useAuthoringProjection';
import type { ContinueRequest } from '../useManuscriptNavigation';

export interface EvidenceJump extends EvidenceRangeRequest {
  projectId: string;
  documentId: string;
  positionConfirmed: boolean;
}

/**
 * The manuscript editor, the reading view and the character count of the open document. The editor keeps its
 * identity per document (`key`) and reads its text through the Coordinator; typed text never passes through here.
 */
export function ManuscriptView({
  idPrefix,
  coordinator,
  active,
  projectId,
  reading,
  readingDirection,
  hideEditor,
  typographyStyle,
  editorRef,
  readingRef,
  resolveTerms,
  moduleSnapshot,
  onTermNavigate,
  onRegisterTerm,
  onSaveExpression,
  onCursorPositionChange,
  writingContinue,
  consumeWritingContinue,
  onPositionMismatch,
  onSelectionChange,
  editorReadOnly,
  readingDictionary,
  onEditorChange,
  evidenceJump,
  evidenceJumpBlocked,
  onEvidenceRangeResult,
}: {
  idPrefix: string;
  coordinator: WorkspaceAuthoringCoordinator;
  active: ActiveStructure;
  projectId: string;
  reading: boolean;
  readingDirection: 'horizontal' | 'vertical';
  /** The editor is hidden while a continue request waits for the document it opens. */
  hideEditor: boolean;
  typographyStyle: CSSProperties;
  editorRef: RefObject<ManuscriptInputHandle | null>;
  readingRef: RefObject<HTMLElement | null>;
  resolveTerms: (text: string, signal: AbortSignal) => Promise<readonly EditorTermSpan[]>;
  moduleSnapshot: Parameters<typeof snapshotKey>[0] | null;
  onTermNavigate: (path: string) => void;
  onRegisterTerm: (text: string) => void;
  onSaveExpression: () => void;
  onCursorPositionChange: (documentId: string, read: () => ManuscriptCaret) => void;
  writingContinue: ContinueRequest | undefined;
  consumeWritingContinue: (position: ManuscriptPosition) => boolean;
  onPositionMismatch: () => void;
  onSelectionChange: (selection: { from: number; to: number; text: string } | null) => void;
  editorReadOnly: boolean;
  readingDictionary: Parameters<typeof ActiveManuscriptInput>[0]['readingDictionary'];
  onEditorChange: Parameters<typeof ActiveManuscriptInput>[0]['onChange'];
  evidenceJump: EvidenceJump | undefined;
  /** Unsaved input or a conflict: the evidence position of the stored Revision is not shown on the editor text. */
  evidenceJumpBlocked: boolean;
  onEvidenceRangeResult: (request: EvidenceRangeRequest, revealed: boolean) => void;
}) {
  const proposals = useManuscriptProposals({
    documentId: active.document.id,
    title: active.document.title,
    revisionId: active.revision.id,
    length: active.revision.markdown.length,
    clean: !evidenceJumpBlocked,
  });
  return (
    <>
      <ManuscriptProposalBar documentId={active.document.id} title={active.document.title} />
      <div hidden={reading || hideEditor}>
        <label id={`${idPrefix}-pg-manuscript-label`} className={editorColumn.manuscriptLabel} htmlFor="manuscript">
          本文
        </label>
        <ActiveManuscriptInput
          coordinator={coordinator}
          key={active.document.id}
          ref={editorRef}
          style={typographyStyle}
          resolveTerms={resolveTerms}
          termResolutionKey={moduleSnapshot ? snapshotKey(moduleSnapshot) : ''}
          onTermNavigate={onTermNavigate}
          onRegisterTerm={onRegisterTerm}
          onSaveExpression={onSaveExpression}
          onCursorPositionChange={read => onCursorPositionChange(active.document.id, read)}
          requestedPosition={
            !reading &&
            writingContinue?.position.kind === 'writing' &&
            writingContinue.projectId === active.document.projectId &&
            writingContinue.documentId === active.document.id
              ? writingContinue.position
              : undefined
          }
          consumeRequestedPosition={consumeWritingContinue}
          onPositionMismatch={onPositionMismatch}
          onSelectionChange={onSelectionChange}
          readOnly={editorReadOnly}
          onChange={onEditorChange}
          readingDictionary={readingDictionary}
          proposalMarks={proposals.marks}
          onOpenProposal={proposals.open}
          evidenceRangeRequest={
            evidenceJump?.positionConfirmed &&
            evidenceJump.projectId === projectId &&
            evidenceJump.documentId === active.document.id &&
            evidenceJump.revisionId === active.revision.id &&
            !evidenceJumpBlocked
              ? evidenceJump
              : undefined
          }
          onEvidenceRangeResult={onEvidenceRangeResult}
          onEvidenceChange={evidence => {
            const current = coordinator.readSession();
            if (current?.document.id === active.document.id) {
              coordinator.replaceEvidence(current.document.id, { ...current.evidence, editor: evidence });
            }
          }}
          labelledBy={`${idPrefix}-pg-manuscript-label`}
          placeholder="物語の続きを書く"
        />
      </div>
      {Boolean(reading) && (
        <section
          aria-label={persistenceLabels.manuscriptReading}
          ref={readingRef}
          tabIndex={-1}
          className={`scene-reading scene-reading-${readingDirection} ${readingStyle.view}`}
          // biome-ignore lint/style/noInlineStyles: Author typography is runtime user preference data exposed through CSS variables.
          style={typographyStyle}
        >
          <ActiveReadingText
            coordinator={coordinator}
            className={readingStyle.text[readingDirection]}
            resolveTerms={resolveTerms}
            onTermNavigate={onTermNavigate}
          />
        </section>
      )}
      <p className={`pg-editor-hint ${editorColumn.hint}`}>
        <ActiveCharacterCount coordinator={coordinator} />字
      </p>
    </>
  );
}
