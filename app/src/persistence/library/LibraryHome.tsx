import type { Project } from '@codexia/persistence-contracts';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { applicationPath, driveSyncPath, helpPath } from '../../application/navigation';
import { useCanCreateWork, useSessionPrincipal, useWorkAccess, workAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { buttonStyle } from '../../ui/button.css';
import { DesktopLink } from '../../ui/DesktopLink';
import { formatDateTime } from '../../ui/date-time';
import * as page from '../../ui/desktop-page.css';
import { Select, TextInput } from '../../ui/Field';
import { fieldStyle } from '../../ui/field.css';
import { Modal } from '../../ui/Modal';
import type { WorkspaceAuthoringCoordinator } from '../authoring-composition';
import { persistenceLabels } from '../labels';
import { useWorkspaceJournal } from '../use-workspace-journal';
import { useProjectLibrary } from '../useProjectLibrary';
import { useWorkCreation } from '../useWorkCreation';
import { useWorkTransfer } from '../useWorkTransfer';
import * as styles from './library.css';
import { ResumeCard } from './ResumeCard';

type Order = 'updated' | 'title';
type Operation = { kind: 'create' } | { kind: 'import' } | { kind: 'export'; project: Project };

const searchable = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ja');

function arrange(projects: readonly Project[], query: string, order: Order): Project[] {
  const wanted = searchable(query.trim());
  return projects
    .filter(project => searchable(project.title).includes(wanted))
    .sort((left, right) =>
      order === 'title' ? left.title.localeCompare(right.title, 'ja') : right.updatedAt.localeCompare(left.updatedAt),
    );
}

const nothing = () => {};

/** The library: where writing starts. Works are listed, created, imported and taken out through the existing features. */
export function LibraryHome({
  coordinator,
  sessionBlocked,
  navigate,
  drive,
}: {
  coordinator: WorkspaceAuthoringCoordinator;
  sessionBlocked: boolean;
  navigate: (path: string) => void;
  drive: { owner: boolean; summaries: ReadonlyMap<string, string> };
}) {
  const id = useId();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<Order>('updated');
  const [operation, setOperation] = useState<Operation | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [importedProject, setImportedProject] = useState<Project | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const noProject = useRef('');
  const principal = useSessionPrincipal();
  const canCreateWork = useCanCreateWork();
  const { journal, journalError } = useWorkspaceJournal(coordinator);
  const library = useProjectLibrary(coordinator, { projectId: '', sessionBlocked }, { onSuggested: nothing });
  const { projects } = library;
  const target = operation?.kind === 'export' ? (projects.find(project => project.id === operation.project.id) ?? null) : null;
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
  const shown = arrange(projects, query, order);
  const busy = creation.busy || transfer.busy;
  const openOperation = (next: Operation) => {
    if (sessionBlocked || busy) return;
    setError('');
    setFile(null);
    setImportedProject(null);
    transfer.clearStatus();
    setOperation(next);
  };
  useLayoutEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('action') !== 'create' || !principal || sessionBlocked || busy) return;
    url.searchParams.delete('action');
    window.history.replaceState(window.history.state, '', url);
    if (canCreateWork) setOperation({ kind: 'create' });
  }, [principal, sessionBlocked, busy, canCreateWork]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (sessionBlocked) element?.close();
    else if (operation && element && !element.open) element.showModal();
  }, [operation, sessionBlocked]);
  const closeOperation = () => {
    if (operation?.kind === 'export') transfer.abortExport();
    setOperation(null);
  };
  const importSelected = async () => {
    if (!file || !canCreateWork || sessionBlocked || busy) return;
    const imported = await transfer.importPortableWork(file);
    if (imported) {
      setImportedProject(imported);
      setFile(null);
      if (fileInput.current) fileInput.current.value = '';
    }
  };
  const importResult = (
    <>
      {Boolean(transfer.status) && <p role="status">{transfer.status}</p>}
      {importedProject !== null && (
        <DesktopLink href={applicationPath('desktop', { projectId: importedProject.id })} onNavigate={navigate}>
          「{importedProject.title}」を開く
        </DesktopLink>
      )}
    </>
  );

  return (
    <>
      <h1 className={page.title}>マイライブラリ</h1>
      {Boolean((!operation && error) || library.error || journalError) && (
        <p role="alert">{(!operation && error) || library.error || journalError}</p>
      )}
      {!operation && importResult}
      {!operation && busy && <p role="status">作品データを処理中です。</p>}
      <ResumeCard authorScope={coordinator.authorScope} journal={journal} navigate={navigate} />
      <section className={styles.section} aria-labelledby={`${id}-works`}>
        <div className={styles.sectionHeading}>
          <h2 className={styles.heading} id={`${id}-works`}>
            作品
          </h2>
          {canCreateWork && (
            <div className={styles.actions}>
              <Button
                type="button"
                tone="primary"
                size="control"
                disabled={sessionBlocked || busy}
                onClick={() => openOperation({ kind: 'create' })}
              >
                新しい作品
              </Button>
              <Button
                type="button"
                tone="outline"
                size="control"
                disabled={sessionBlocked || busy}
                onClick={() => openOperation({ kind: 'import' })}
              >
                取り込む
              </Button>
            </div>
          )}
        </div>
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
                : '作品への参加が必要な場合は、所有者に確認してください。'}{' '}
              <DesktopLink href={helpPath('first-work')} onNavigate={navigate}>
                作品の利用ガイド
              </DesktopLink>
            </p>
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
                <span className={styles.hint}>更新: {formatDateTime(project.updatedAt)}</span>
              </DesktopLink>
              {Boolean(drive.owner || workAccess(principal, project.id).canPublish) && (
                <div className={styles.cardActions}>
                  {Boolean(drive.owner) && <span className={styles.hint}>Drive同期{drive.summaries.get(project.id) ?? ''}</span>}
                  <details className={styles.cardMenu}>
                    <summary className={buttonStyle({ tone: 'chrome', size: 'control' })} aria-label={`${project.title}の操作`}>
                      …
                    </summary>
                    <div className={styles.menuItems}>
                      {Boolean(workAccess(principal, project.id).canPublish) && (
                        <Button
                          type="button"
                          tone="ghost"
                          size="control"
                          disabled={sessionBlocked || busy}
                          onClick={event => {
                            // Close the disclosure before the native dialog takes focus.
                            const trigger = event.currentTarget.closest('details');
                            trigger?.querySelector('summary')?.focus();
                            if (trigger) trigger.open = false;
                            openOperation({ kind: 'export', project });
                          }}
                        >
                          持ち出し
                        </Button>
                      )}
                      <DesktopLink
                        className={styles.menuLink}
                        href={`${applicationPath('desktop', { projectId: project.id })}?changes=`}
                        onNavigate={navigate}
                      >
                        ChangeSetを確認
                      </DesktopLink>
                      {Boolean(drive.owner) && (
                        <DesktopLink className={styles.menuLink} href={driveSyncPath(project.id)} onNavigate={navigate}>
                          Google Drive同期の設定
                        </DesktopLink>
                      )}
                    </div>
                  </details>
                </div>
              )}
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
      {operation !== null && (
        <Modal
          ref={dialog}
          size="form"
          title={
            operation.kind === 'create'
              ? '新しい作品'
              : operation.kind === 'import'
                ? '作品を取り込む'
                : `「${operation.project.title}」を持ち出す`
          }
          onClose={closeOperation}
          footer={
            <>
              <Button type="button" tone="outline" size="control" onClick={() => dialog.current?.close()}>
                {busy && operation.kind !== 'export' ? '閉じる（処理は継続）' : '閉じる'}
              </Button>
              {operation.kind === 'create' && (
                <Button
                  type="submit"
                  tone="primary"
                  size="control"
                  form={`${id}-create`}
                  disabled={sessionBlocked || !canCreateWork || busy || !creation.projectTitle.trim()}
                >
                  {persistenceLabels.create}
                </Button>
              )}
              {operation.kind === 'import' && (
                <Button
                  type="button"
                  tone="primary"
                  size="control"
                  disabled={sessionBlocked || !canCreateWork || busy || !file}
                  onClick={() => void importSelected()}
                >
                  取り込みを確定
                </Button>
              )}
            </>
          }
        >
          <div className={styles.section}>
            {Boolean(error) && <p role="alert">{error}</p>}
            {operation.kind === 'create' && (
              <form
                id={`${id}-create`}
                className="pg-library-create"
                data-ux-control="LIB-01.B"
                onSubmit={event => void creation.createProject(event)}
              >
                <label className={styles.field}>
                  作品名
                  <TextInput
                    value={creation.projectTitle}
                    onChange={event => creation.setProjectTitle(event.target.value)}
                    maxCodePoints={256}
                    required
                    disabled={busy || sessionBlocked || !canCreateWork}
                  />
                </label>
              </form>
            )}
            {operation.kind === 'import' && (
              <>
                <p className={styles.hint}>
                  作品JSONは現在の原稿、構成、知識、根拠などを取り込みます。離脱用ZIPは作品名・目次・現在の原稿だけを取り込みます。いずれも新しい作品に追加し、既存作品は上書きしません。
                </p>
                <label className={styles.field}>
                  作品JSON・離脱用ZIP
                  <input
                    ref={fileInput}
                    className={fieldStyle({ control: 'file' })}
                    data-ux-control="LIB-01.C"
                    type="file"
                    accept=".json,application/json,.zip,application/zip"
                    disabled={sessionBlocked || !canCreateWork || busy}
                    onChange={event => {
                      setError('');
                      transfer.clearStatus();
                      setImportedProject(null);
                      setFile(event.currentTarget.files?.[0] ?? null);
                    }}
                  />
                </label>
                {file !== null && <p className={styles.hint}>選択したファイル: {file.name}</p>}
              </>
            )}
            {operation.kind === 'export' && (
              <>
                {!target || !canPublish ? <p role="alert">この作品を持ち出せません。作品と権限を確認してください。</p> : null}
                <p className={styles.hint}>
                  作品JSONは現在の原稿、構成、知識、根拠などを収録します。離脱用ZIPには保存済みのRevision履歴も含まれます。ブラウザー内の未保存下書きは含まれません。
                </p>
                <div className={styles.actions}>
                  <Button
                    type="button"
                    tone="outline"
                    size="control"
                    data-ux-control="LIB-01.D"
                    disabled={sessionBlocked || !target || !canPublish || busy}
                    onClick={() => void transfer.exportCurrentWork()}
                  >
                    作品JSONをダウンロード
                  </Button>
                  <Button
                    type="button"
                    tone="outline"
                    size="control"
                    data-ux-control="LIB-01.E"
                    disabled={sessionBlocked || !target || !canPublish || busy}
                    onClick={() => void transfer.exportOpenWork()}
                  >
                    離脱用 ZIP をダウンロード
                  </Button>
                  {Boolean(transfer.exportAbortable) && (
                    <Button type="button" tone="outline" size="control" onClick={transfer.abortExport}>
                      ZIP の受信を中止
                    </Button>
                  )}
                </div>
              </>
            )}
            {Boolean(busy) && <p role="status">作品データを処理中です。</p>}
            {importResult}
          </div>
        </Modal>
      )}
    </>
  );
}
