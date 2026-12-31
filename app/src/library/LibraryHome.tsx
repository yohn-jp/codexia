import type { Project } from '@codexia/persistence-contracts';
import { useCallback, useId, useRef, useState } from 'react';
import { applicationPath, driveSyncPath } from '../application/navigation';
import type { DriveWorkSummary } from '../drive-sync/drive-sync-client';
import { driveSummaryLabel, useDriveSyncWorks } from '../drive-sync/useDriveSyncWorks';
import type { WorkspaceAuthoringCoordinator } from '../persistence/authoring-composition';
import { persistenceLabels } from '../persistence/labels';
import { useWorkspaceJournal } from '../persistence/use-workspace-journal';
import { useProjectLibrary } from '../persistence/useProjectLibrary';
import { useWorkCreation } from '../persistence/useWorkCreation';
import { useWorkTransfer } from '../persistence/useWorkTransfer';
import { useCanCreateWork, useWorkAccess } from '../session-access';
import { DesktopLink } from '../shells/desktop/DesktopLink';
import * as page from '../shells/desktop/DesktopPage.css';
import { Button } from '../ui/Button';
import { Select, TextInput } from '../ui/Field';
import { fieldStyle } from '../ui/field.css';
import * as styles from './library.css';
import { ResumeCard } from './ResumeCard';

type Order = 'updated' | 'title';

const searchable = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ja');

function arrange(projects: readonly Project[], query: string, order: Order): Project[] {
  const wanted = searchable(query.trim());
  return projects
    .filter(project => searchable(project.title).includes(wanted))
    .sort((left, right) =>
      order === 'title' ? left.title.localeCompare(right.title, 'ja') : right.updatedAt.localeCompare(left.updatedAt),
    );
}

const driveSummary = (work: DriveWorkSummary | undefined) => (work ? `: ${driveSummaryLabel(work)}` : '');

const nothing = () => {};

/** The library: where writing starts. Works are listed, created, imported and taken out through the existing features. */
export function LibraryHome({
  coordinator,
  sessionBlocked,
  navigate,
}: {
  coordinator: WorkspaceAuthoringCoordinator;
  sessionBlocked: boolean;
  navigate: (path: string) => void;
}) {
  const id = useId();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<Order>('updated');
  const [exportId, setExportId] = useState('');
  const creationDetails = useRef<HTMLDetailsElement>(null);
  const creationInput = useRef<HTMLInputElement>(null);
  const transferDetails = useRef<HTMLDetailsElement | null>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const noProject = useRef('');
  const canCreateWork = useCanCreateWork();
  const drive = useDriveSyncWorks(sessionBlocked);
  const { journal, journalError } = useWorkspaceJournal(coordinator);
  const library = useProjectLibrary(coordinator, { projectId: '', sessionBlocked }, { onSuggested: nothing });
  const { projects } = library;
  const target = projects.find(project => project.id === exportId) ?? projects[0] ?? null;
  const { canPublish } = useWorkAccess(target?.id ?? '');
  const protectTransition = async (isCurrent?: () => boolean, intent?: number) =>
    (await coordinator.protectTransition({ intent, isCurrent })).allowed;
  const creation = useWorkCreation(
    coordinator,
    { project: null, canCreateDocument: false, documents: [], projectIdRef: noProject },
    {
      protectTransition,
      setPageError: setError,
      upsertProject: library.upsert,
      // A created work is opened; the workspace offers its first document.
      commitSelection: next => {
        coordinator.confirmSelection(next);
        navigate(applicationPath('desktop', { projectId: next.projectId }));
      },
      setProjectId: nothing,
      setDocumentId: nothing,
      readOutline: async () => null,
    },
  );
  // An import stays on this screen, so that what it could not carry over is read before the work is opened.
  const transfer = useWorkTransfer(target, { setPageError: setError, upsertProject: library.upsert });
  // Kept stable: a replaced ref callback is detached first, which the transfer reads as the disclosure being removed.
  const { attachDisclosure } = transfer;
  const attachTransfer = useCallback(
    (element: HTMLDetailsElement | null) => {
      transferDetails.current = element;
      attachDisclosure(element);
    },
    [attachDisclosure],
  );
  const shown = arrange(projects, query, order);
  const openCreation = () => {
    if (creationDetails.current) creationDetails.current.open = true;
    creationInput.current?.focus();
  };
  const openImport = () => {
    if (transferDetails.current) transferDetails.current.open = true;
    importInput.current?.focus();
  };

  return (
    <>
      <h1 className={page.title}>マイライブラリ</h1>
      {Boolean(error || library.error || journalError) && <p role="alert">{error || library.error || journalError}</p>}
      <ResumeCard authorScope={coordinator.authorScope} journal={journal} navigate={navigate} />
      <section className={styles.section} aria-labelledby={`${id}-works`}>
        <h2 className={styles.heading} id={`${id}-works`}>
          作品
        </h2>
        {projects.length > 0 && (
          <div className={styles.actions}>
            <label className={styles.field}>
              作品名で検索
              <TextInput type="search" value={query} onChange={event => setQuery(event.target.value)} maxCodePoints={256} />
            </label>
            <label className={styles.field}>
              並び順
              <Select value={order} onChange={event => setOrder(event.target.value as Order)}>
                <option value="updated">更新が新しい順</option>
                <option value="title">名前順</option>
              </Select>
            </label>
          </div>
        )}
        {library.nextCursor !== null && (
          <p className={styles.hint}>検索と並べ替えの対象は、読み込み済みの{projects.length}件です。続きの作品があります。</p>
        )}
        {library.pageLoading && !library.pageReady && <p role="status">作品一覧を読み込み中</p>}
        {library.pageReady && projects.length === 0 && !library.error && (
          <div className={styles.resume}>
            <h3 className={styles.resumeTitle}>{canCreateWork ? '最初の作品を作成してください' : '利用できる作品はありません'}</h3>
            <p className={styles.hint}>
              {canCreateWork
                ? '作品、原稿の版、知識、根拠は保存先へ保存されます。'
                : '作品への参加が必要な場合は、所有者に確認してください。'}
            </p>
            {Boolean(canCreateWork) && (
              <div className={styles.actions}>
                <Button type="button" tone="outline" size="control" onClick={openCreation}>
                  最初の作品を作成
                </Button>
                <Button type="button" tone="outline" size="control" onClick={openImport}>
                  既存作品を取り込む
                </Button>
              </div>
            )}
          </div>
        )}
        {projects.length > 0 && shown.length === 0 && <p role="status">一致する作品はありません。</p>}
        <ul className={styles.shelf}>
          {shown.map(project => (
            <li className={styles.shelfItem} key={project.id}>
              <DesktopLink className={styles.card} href={applicationPath('desktop', { projectId: project.id })} onNavigate={navigate}>
                <span className={styles.cardTitle} id={`${id}-title-${project.id}`}>
                  {project.title}
                </span>
                <span className={styles.hint}>更新: {new Date(project.updatedAt).toLocaleDateString('ja-JP')}</span>
              </DesktopLink>
              {drive.owner ? (
                // The work title describes the link instead of naming it: the card stays the one link named by the title.
                <DesktopLink
                  className={styles.hint}
                  href={driveSyncPath(project.id)}
                  onNavigate={navigate}
                  aria-describedby={`${id}-title-${project.id}`}
                >
                  Drive同期{driveSummary(drive.works.get(project.id))}
                </DesktopLink>
              ) : null}
            </li>
          ))}
        </ul>
        <div className={styles.actions}>
          {(!library.pageReady || library.nextCursor !== null) && !library.pageLoading && (
            <Button type="button" tone="outline" size="control" onClick={library.loadMore}>
              {library.pageReady ? persistenceLabels.loadMoreProjects : persistenceLabels.loadProjects}
            </Button>
          )}
          {Boolean(library.pageReady) && (
            <Button type="button" tone="outline" size="control" onClick={library.refresh}>
              作品一覧を最新にする
            </Button>
          )}
        </div>
      </section>
      <section className={styles.section} aria-label="作品の管理">
        {Boolean(canCreateWork) && (
          <details className="pg-library-create" ref={creationDetails}>
            <summary>作品を作成</summary>
            <form className={styles.actions} data-ux-control="LIB-01.B" onSubmit={event => void creation.createProject(event)}>
              <label className={styles.field}>
                作品名
                <TextInput
                  ref={creationInput}
                  value={creation.projectTitle}
                  onChange={event => creation.setProjectTitle(event.target.value)}
                  maxCodePoints={256}
                  required
                  placeholder="作品名"
                />
              </label>
              <Button tone="outline" size="control" type="submit" disabled={creation.busy || !creation.projectTitle.trim()}>
                {persistenceLabels.create}
              </Button>
            </form>
          </details>
        )}
        <details
          ref={attachTransfer}
          onToggle={event => {
            if (!event.currentTarget.open) transfer.abortExport();
          }}
        >
          <summary>作品のエクスポート・インポート</summary>
          <div className={styles.section}>
            <p className={styles.hint}>
              交換用の作品 JSON には、現在の Markdown 本文、構成、知識、根拠、作者データを収録します。離脱用 ZIP には保存済みの Revision
              履歴も含まれます。離脱用 ZIP の取り込みは作品名・目次・現在の原稿だけを新しい作品にします（完全な復元ではありません）。
            </p>
            {target !== null && (
              <label className={styles.field}>
                持ち出す作品
                <Select data-ux-control="LIB-01.A" value={target.id} onChange={event => setExportId(event.target.value)}>
                  {projects.map(project => (
                    <option key={project.id} value={project.id}>
                      {project.title}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {target !== null && !canPublish && <p className={styles.hint}>この作品を持ち出す権限がありません。</p>}
            <div className={styles.actions}>
              {target !== null && Boolean(canPublish) && (
                <>
                  <Button
                    tone="outline"
                    size="control"
                    type="button"
                    data-ux-control="LIB-01.E"
                    disabled={transfer.busy}
                    onClick={() => void transfer.exportOpenWork()}
                  >
                    離脱用 ZIP をダウンロード
                  </Button>
                  <Button
                    tone="outline"
                    size="control"
                    type="button"
                    data-ux-control="LIB-01.D"
                    disabled={transfer.busy}
                    onClick={() => void transfer.exportCurrentWork()}
                  >
                    選択中の作品をJSONでエクスポート
                  </Button>
                </>
              )}
              {Boolean(transfer.exportAbortable) && (
                <Button tone="outline" size="control" type="button" onClick={transfer.abortExport}>
                  ZIP の受信を中止
                </Button>
              )}
            </div>
            {Boolean(canCreateWork) && (
              <label className={styles.field}>
                作品JSON・離脱用ZIPをインポート（既存作品は上書きしません）
                <input
                  ref={importInput}
                  className={fieldStyle({ control: 'file' })}
                  data-ux-control="LIB-01.C"
                  type="file"
                  accept=".json,application/json,.zip,application/zip"
                  disabled={transfer.busy}
                  onChange={event => void transfer.importPortableWork(event)}
                />
              </label>
            )}
            {Boolean(transfer.busy) && <p role="status">作品データを処理中です。</p>}
            {Boolean(transfer.status) && <p role="status">{transfer.status}</p>}
          </div>
        </details>
      </section>
    </>
  );
}
