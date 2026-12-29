import { type ReactNode, type Ref, useImperativeHandle, useRef } from 'react';
import { useSessionMember, useWorkAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { Select, TextInput } from '../../ui/Field';
import { fieldHeading, fieldStyle } from '../../ui/field.css';
import { persistenceLabels } from '../labels';
import * as libraryStyle from '../PersistenceLibrary.css';
import type { Library } from '../useProjectLibrary';
import type { WorkCreation } from '../useWorkCreation';
import type { WorkTransfer } from '../useWorkTransfer';

/** What the host may focus in the works half: the way into the panel, and the work creation form. */
export interface LibraryPanelHandle {
  focusEntry(): HTMLElement | undefined;
  openCreation(): HTMLElement | undefined;
}

/**
 * The works half of the library panel: choosing a work, creating one, and the transfer of a work. Everything it
 * shows is read from the library feature, the creation form and the transfer feature; it decides nothing. The outline
 * of the selected work is the `children`.
 */
export function LibraryPanel({
  idPrefix,
  projectId,
  project,
  library,
  loading,
  creation,
  transfer,
  selectProject,
  handle,
  children,
}: {
  idPrefix: string;
  projectId: string;
  project: { id: string } | null;
  library: Library;
  loading: boolean;
  creation: Pick<WorkCreation, 'createProject' | 'projectTitle' | 'setProjectTitle'>;
  transfer: WorkTransfer;
  selectProject: (projectId: string) => Promise<void>;
  handle?: Ref<LibraryPanelHandle>;
  children?: ReactNode;
}) {
  const canCreateWork = useSessionMember()?.createProjects ?? true;
  const { canPublish } = useWorkAccess(project?.id ?? '');
  const management = useRef<HTMLElement>(null);
  const projectSelect = useRef<HTMLSelectElement>(null);
  const creationDetails = useRef<HTMLDetailsElement>(null);
  const creationSummary = useRef<HTMLElement>(null);
  const creationInput = useRef<HTMLInputElement>(null);
  useImperativeHandle(
    handle,
    () => ({
      focusEntry: () => projectSelect.current ?? creationSummary.current ?? undefined,
      openCreation: () => {
        if (!creationDetails.current) return undefined;
        creationDetails.current.open = true;
        return creationInput.current ?? undefined;
      },
    }),
    [],
  );
  const { projects } = library;
  const { createProject, projectTitle, setProjectTitle } = creation;
  const { exportOpenWork, exportCurrentWork, importPortableWork } = transfer;
  return (
    <aside className={`pg-library ${libraryStyle.aside}`} aria-label="作品と文書">
      {(projects.length > 0 || projectId) && (
        <section className={libraryStyle.panel}>
          <div className={fieldHeading}>
            <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-project`}>
              作品
            </label>
            <Button type="button" tone="ghost" size="inline" onClick={() => management.current?.focus()}>
              作品の管理へ
            </Button>
          </div>
          <Select
            className={libraryStyle.select}
            id={`${idPrefix}-pg-project`}
            ref={projectSelect}
            data-ux-control="LIB-01.A"
            value={projectId}
            onChange={event => void selectProject(event.target.value)}
          >
            {projectId && !projects.some(item => item.id === projectId) && (
              <option value={projectId} disabled>
                {library.workError ? `指定した作品を取得できません (${projectId})` : '作品を読み込み中'}
              </option>
            )}
            {projects.map(item => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </Select>
          {projectId && projects.length === 0 && <p>指定された作品ID: {projectId}</p>}
          {Boolean(library.workError) && (
            <Button
              type="button"
              tone="outline"
              size="control"
              className={libraryStyle.loadMore}
              onClick={() => {
                // The read clears the failure and this button with it, so focus moves to a control that stays.
                projectSelect.current?.focus();
                library.retryWork();
              }}
            >
              指定した作品を再取得
            </Button>
          )}
        </section>
      )}
      {children}
      <section className={libraryStyle.panel} aria-label="作品の管理" tabIndex={-1} ref={management}>
        <h3 className={libraryStyle.heading}>作品の管理</h3>
        {(!library.pageReady || library.nextCursor) && (
          <Button
            type="button"
            tone="outline"
            size="control"
            className={libraryStyle.loadMore}
            onClick={library.loadMore}
            disabled={library.pageLoading}
          >
            {library.pageLoading
              ? '作品一覧を読み込み中'
              : library.pageReady
                ? persistenceLabels.loadMoreProjects
                : persistenceLabels.loadProjects}
          </Button>
        )}
        {Boolean(library.pageReady) && (
          <>
            <p>読み込み済みの作品: {projects.length}</p>
            <Button type="button" tone="outline" size="control" className={libraryStyle.loadMore} onClick={library.refresh}>
              作品一覧を最新にする
            </Button>
          </>
        )}
        {Boolean(canCreateWork) && (
          <details className="pg-library-create" ref={creationDetails}>
            <summary className={libraryStyle.summary} ref={creationSummary}>
              作品を作成
            </summary>
            <form className={libraryStyle.form} data-ux-control="LIB-01.B" onSubmit={event => void createProject(event)}>
              <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-project-title`}>
                作品名
              </label>
              <TextInput
                id={`${idPrefix}-pg-project-title`}
                ref={creationInput}
                value={projectTitle}
                onChange={event => setProjectTitle(event.target.value)}
                maxCodePoints={256}
                required
                placeholder="作品名"
              />
              <Button tone="outline" size="control" type="submit" disabled={loading || !projectTitle.trim()}>
                {persistenceLabels.create}
              </Button>
            </form>
          </details>
        )}
        <details
          ref={transfer.attachDisclosure}
          onToggle={event => {
            if (!event.currentTarget.open) transfer.abortExport();
          }}
        >
          <summary className={libraryStyle.summary}>作品のエクスポート・インポート</summary>
          <p>
            交換用の作品 JSON には、現在の Markdown 本文、構成、知識、根拠、作者データを収録します。離脱用 ZIP には保存済みの Revision
            履歴も含まれます。離脱用 ZIP の取り込みは作品名・目次・現在の原稿だけを新しい作品にします（完全な復元ではありません）。
          </p>
          {project !== null && canPublish && (
            <Button
              tone="outline"
              size="control"
              type="button"
              data-ux-control="LIB-01.E"
              disabled={transfer.busy || loading}
              onClick={() => void exportOpenWork()}
            >
              離脱用 ZIP をダウンロード
            </Button>
          )}
          {Boolean(transfer.exportAbortable) && (
            <Button tone="outline" size="control" type="button" onClick={transfer.abortExport}>
              ZIP の受信を中止
            </Button>
          )}
          {project !== null && canPublish && (
            <Button
              tone="outline"
              size="control"
              type="button"
              data-ux-control="LIB-01.D"
              disabled={transfer.busy || loading}
              onClick={() => void exportCurrentWork()}
            >
              選択中の作品をJSONでエクスポート
            </Button>
          )}
          {Boolean(canCreateWork) && (
            <>
              <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-work-import`}>
                作品JSON・離脱用ZIPをインポート（既存作品は上書きしません）
              </label>
              <input
                id={`${idPrefix}-pg-work-import`}
                className={fieldStyle({ control: 'file' })}
                data-ux-control="LIB-01.C"
                type="file"
                accept=".json,application/json,.zip,application/zip"
                disabled={transfer.busy || loading}
                onChange={event => void importPortableWork(event)}
              />
            </>
          )}
          {Boolean(transfer.busy) && <p role="status">作品データを処理中です。</p>}
          {Boolean(transfer.status) && <p role="status">{transfer.status}</p>}
        </details>
      </section>
    </aside>
  );
}
