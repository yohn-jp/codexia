import { type ReactNode, type Ref, useImperativeHandle, useRef } from 'react';
import { Button } from '../../ui/Button';
import { Select } from '../../ui/Field';
import { fieldHeading } from '../../ui/field.css';
import { persistenceLabels } from '../labels';
import * as libraryStyle from '../PersistenceLibrary.css';
import type { Library } from '../useProjectLibrary';

/** What the host may focus in the works half: the way into the panel. */
export interface LibraryPanelHandle {
  focusEntry(): HTMLElement | undefined;
}

/**
 * The works half of the library panel: switching the work being written. Managing works belongs to the library
 * screen. The outline of the selected work is the `children`.
 */
export function LibraryPanel({
  idPrefix,
  projectId,
  library,
  selectProject,
  openLibrary,
  handle,
  children,
}: {
  idPrefix: string;
  projectId: string;
  library: Library;
  selectProject: (projectId: string) => Promise<void>;
  openLibrary: () => void;
  handle?: Ref<LibraryPanelHandle>;
  children?: ReactNode;
}) {
  const projectSelect = useRef<HTMLSelectElement>(null);
  useImperativeHandle(handle, () => ({ focusEntry: () => projectSelect.current ?? undefined }), []);
  const { projects } = library;
  return (
    <aside className={`pg-library ${libraryStyle.aside}`} aria-label="作品と文書">
      {(projects.length > 0 || projectId) && (
        <section className={libraryStyle.panel}>
          <div className={fieldHeading}>
            <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-project`}>
              作品
            </label>
            <Button type="button" tone="ghost" size="inline" onClick={openLibrary}>
              マイライブラリへ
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
      <section className={libraryStyle.panel} aria-label="作品の一覧">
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
        <p className={libraryStyle.searchHint}>作品の作成・取り込み・持ち出しはマイライブラリで行います。</p>
      </section>
    </aside>
  );
}
