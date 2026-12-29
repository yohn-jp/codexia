import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { useSessionMember } from '../../session-access';
import { Button } from '../../ui/Button';
import * as noticeStyle from '../PersistenceNotice.css';

/**
 * The messages above the manuscript: failures, the last notice, and what to do when there is no work or document
 * to open. The messages are decided by their owners (the workspace page error, the library, the journal); this shows them.
 */
export function EditorNotices({
  pageError,
  libraryError,
  notice,
  journalError,
  onRetryJournal,
  project,
  projectId,
  projectCount,
  libraryPageReady,
  libraryPageLoading,
  openDocumentMissingFromOutline,
  missingExplicitRouteDocument,
  outlineReadyProject,
  documents,
  hasActiveDocument,
  canCreateDocument,
  openCreation,
}: {
  pageError: string;
  libraryError: string;
  notice: string;
  journalError: string;
  onRetryJournal?: (() => void) | undefined;
  project: { id: string; title: string } | null;
  projectId: string;
  projectCount: number;
  libraryPageReady: boolean;
  libraryPageLoading: boolean;
  openDocumentMissingFromOutline: boolean;
  missingExplicitRouteDocument: boolean;
  outlineReadyProject: string;
  documents: readonly PersistenceDocument[];
  hasActiveDocument: boolean;
  canCreateDocument: boolean;
  openCreation: (kind: 'project' | 'document') => void;
}) {
  const canCreateWork = useSessionMember()?.createProjects ?? true;
  return (
    <>
      {Boolean(pageError || libraryError) && (
        <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
          {pageError || libraryError}
        </p>
      )}
      {Boolean(notice) && (
        <p className={`pg-notice ${noticeStyle.notice}`} role="status">
          {notice}
        </p>
      )}
      {Boolean(journalError) && (
        <div className={`pg-alert ${noticeStyle.alert} ${noticeStyle.alertWithAction}`}>
          <p className={noticeStyle.alertText} role="alert">
            {journalError}
          </p>
          {onRetryJournal ? (
            <Button tone="outline" size="control" type="button" onClick={onRetryJournal}>
              再試行
            </Button>
          ) : null}
        </div>
      )}
      {!project && !projectId && libraryPageReady && !libraryPageLoading && projectCount === 0 && !pageError && !libraryError && (
        <section className={`pg-empty ${noticeStyle.empty}`}>
          <h2 className={noticeStyle.emptyHeading}>最初の作品を作成してください</h2>
          <p className={noticeStyle.emptyText}>作品、原稿の版、知識、根拠は保存先へ保存されます。</p>
          {Boolean(canCreateWork) && (
            <Button tone="outline" size="control" type="button" onClick={() => openCreation('project')}>
              最初の作品を作成
            </Button>
          )}
        </section>
      )}
      {Boolean(openDocumentMissingFromOutline) && (
        <section className={`pg-empty ${noticeStyle.empty}`} role="status">
          <h2 className={noticeStyle.emptyHeading}>開いている文書が目次からなくなりました</h2>
          <p className={noticeStyle.emptyText}>
            現在の原稿はこの画面に残しています。必要な内容を控えてから、目次で別の文書を選んでください。
          </p>
        </section>
      )}
      {missingExplicitRouteDocument && !openDocumentMissingFromOutline && (
        <section className={`pg-empty ${noticeStyle.empty}`} role="status">
          <h2 className={noticeStyle.emptyHeading}>指定された文書が見つかりません</h2>
          <p className={noticeStyle.emptyText}>この作品に指定された文書はありません。目次から開く文書を選択してください。</p>
        </section>
      )}
      {project && outlineReadyProject === project.id && documents.length === 0 && !missingExplicitRouteDocument && !hasActiveDocument && (
        <section className={`pg-empty ${noticeStyle.empty}`}>
          <h2 className={noticeStyle.emptyHeading}>{project.title}</h2>
          <p className={noticeStyle.emptyText}>編集を始める文書を作成してください。</p>
          <Button tone="outline" size="control" type="button" disabled={!canCreateDocument} onClick={() => openCreation('document')}>
            最初の文書を作成
          </Button>
        </section>
      )}
    </>
  );
}
