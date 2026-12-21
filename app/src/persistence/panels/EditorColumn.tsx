import type { ReactNode } from 'react';
import { Button } from '../../ui/Button';
import type { WorkspaceAuthoringCoordinator } from '../authoring-composition';
import * as editorStyle from '../PersistenceEditor.css';
import * as editorColumn from '../PersistenceEditorColumn.css';
import * as noticeStyle from '../PersistenceNotice.css';
import { SaveFailureAlert, SaveStateDisclosure } from '../SaveStateDisclosure';
import type { ActiveStructure } from '../useAuthoringProjection';
import type { DocumentEvidence } from '../useDocumentEvidence';

/** The landmark of the manuscript panel. The workspace places the dialog, the notices and the open manuscript in it. */
export function EditorColumn({ children }: { children: ReactNode }) {
  return (
    <main className={`pg-editor-column ${editorColumn.column}`} aria-label="PostgreSQL原稿編集">
      {children}
    </main>
  );
}

/**
 * The surface of the open document: its heading and context, the save state and failure the machine reports, and
 * the evidence that could not be read. The actions, the editor and the panels that follow are its children.
 */
export function ManuscriptSection({
  coordinator,
  active,
  reading,
  writingContext,
  documentEvidence,
  saveFailureDetail,
  sessionBlocked,
  retryDraftProtection,
  children,
}: {
  coordinator: WorkspaceAuthoringCoordinator;
  active: ActiveStructure;
  reading: boolean;
  writingContext: string;
  documentEvidence: Pick<DocumentEvidence, 'loading' | 'issue' | 'retry'>;
  saveFailureDetail: { identity: { projectId: string; documentId: string }; message: string } | null;
  sessionBlocked: boolean;
  retryDraftProtection: () => void;
  children: ReactNode;
}) {
  return (
    <section className={`pg-editor ${editorColumn.surface}`} data-reader={reading ? 'true' : undefined} aria-label={active.document.title}>
      <div className={`pg-editor-heading ${editorStyle.heading}`}>
        <div className={editorStyle.titleGroup}>
          <p className={`eyebrow ${editorStyle.headingEyebrow}`}>{writingContext}</p>
          <h2 className={editorStyle.headingTitle}>{active.document.title}</h2>
        </div>
        <SaveStateDisclosure
          coordinator={coordinator}
          revisionCreatedAt={active.revision.createdAt}
          evidenceLoading={documentEvidence.loading}
        />
      </div>
      <SaveFailureAlert
        coordinator={coordinator}
        saveFailureDetail={saveFailureDetail}
        sessionBlocked={sessionBlocked}
        onRetryProtection={() => void retryDraftProtection()}
      />
      {documentEvidence.issue !== null && (
        <div className={`pg-alert ${noticeStyle.alert}`} role="alert">
          <p>このRevisionの根拠を取得できませんでした。登録状況は未確認です。{documentEvidence.issue.message}</p>
          <Button
            tone="outline"
            size="control"
            type="button"
            disabled={documentEvidence.issue.retrying || sessionBlocked}
            onClick={() => documentEvidence.retry()}
          >
            {documentEvidence.issue.retrying ? '根拠を再読み込みしています…' : '根拠を再試行'}
          </Button>
        </div>
      )}
      {children}
    </section>
  );
}
