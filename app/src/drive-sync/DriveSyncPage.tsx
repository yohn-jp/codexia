import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../api';
import { applicationPath, helpPath } from '../application/navigation';
import { useSessionPrincipal } from '../session-access';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { DesktopLink } from '../ui/DesktopLink';
import { formatDateTime } from '../ui/date-time';
import * as page from '../ui/desktop-page.css';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './drive-sync.css';
import { type DriveFileView, type DriveLink, type DriveWork, driveSyncApi } from './drive-sync-client';
import { FILE_STATE_LABELS, failureText, workStateLabel } from './drive-sync-labels';

/** While the screen is visible and the work syncs, its state is read again at this interval (#2508 §5). */
const REFRESH_MS = 15_000;

/** The sync management screen of one work. Every operation is Owner-only; the server checks it again. */
export function DriveSyncPage({
  projectId,
  focusDocumentId,
  sessionBlocked,
  navigate,
  onManageConnection,
}: {
  projectId: string;
  /** The document the author came from. */
  focusDocumentId: string | null;
  sessionBlocked: boolean;
  navigate: (path: string) => void;
  onManageConnection: () => void;
}) {
  const principal = useSessionPrincipal();
  const title = <h1 className={page.title}>Google Drive同期</h1>;
  if (principal?.role !== 'owner')
    return (
      <>
        {title}
        <p>Google Drive同期は所有者だけが管理できます。</p>
      </>
    );
  return (
    <>
      {title}
      <OwnerDriveSync
        key={projectId}
        projectId={projectId}
        focusDocumentId={focusDocumentId}
        sessionBlocked={sessionBlocked}
        navigate={navigate}
        onManageConnection={onManageConnection}
      />
    </>
  );
}

function OwnerDriveSync({
  projectId,
  focusDocumentId,
  sessionBlocked,
  navigate,
  onManageConnection,
}: {
  projectId: string;
  focusDocumentId: string | null;
  sessionBlocked: boolean;
  navigate: (path: string) => void;
  onManageConnection: () => void;
}) {
  const [work, setWork] = useState<DriveWork>();
  const [workTitle, setWorkTitle] = useState('');
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  // A response that was requested before a newer read or write is not shown.
  const sequence = useRef(0);

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const issued = ++sequence.current;
      try {
        const next = await driveSyncApi.work(projectId, signal);
        if (issued !== sequence.current || signal?.aborted) return;
        setWork(next);
        setLoadError('');
      } catch (failure) {
        if (issued === sequence.current && !signal?.aborted) setLoadError(failureText(failure));
      }
    },
    [projectId],
  );

  useEffect(() => {
    if (sessionBlocked) return;
    const controller = new AbortController();
    void reload(controller.signal);
    api
      .persistenceProject(projectId, controller.signal)
      .then(({ project }) => setWorkTitle(project.title))
      .catch(() => {});
    return () => controller.abort();
  }, [projectId, reload, sessionBlocked]);

  const refreshing = !sessionBlocked && !busy && Boolean(work?.link && !work.link.paused && work.connection.state === 'active');
  useEffect(() => {
    if (!refreshing) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refreshing, reload]);

  const run = async (action: () => Promise<DriveWork | undefined>, done = '') => {
    setBusy(true);
    setError('');
    setNotice('');
    const issued = ++sequence.current;
    try {
      const next = await action();
      if (next && issued === sequence.current) setWork(next);
      else await reload();
      setNotice(done);
    } catch (failure) {
      setError(failureText(failure));
      await reload();
    }
    setBusy(false);
  };
  const disabled = busy || sessionBlocked;

  return (
    <>
      <p className={styles.hint}>
        {workTitle ? `作品: ${workTitle}　` : ''}
        <DesktopLink href={applicationPath('desktop', { projectId })} onNavigate={navigate}>
          原稿を開く
        </DesktopLink>
      </p>
      <p className={styles.hint}>
        原稿の確定正本はCodexiaに保存されます。現在の原稿をGoogleドキュメントとして公開します。バックアップではありません。同期が止まっていても執筆できます。
        <DesktopLink href={helpPath('drive-sync', { projectId, sceneId: focusDocumentId ?? undefined })} onNavigate={navigate}>
          Google連携の利用ガイド
        </DesktopLink>
      </p>
      <StatusMessage frame="notice">Google側での直接編集はCodexiaへ反映されず、同期により上書きされます</StatusMessage>
      {loadError ? (
        <StatusMessage tone="error" role="alert">
          {loadError}
        </StatusMessage>
      ) : null}
      {error ? (
        <StatusMessage tone="error" role="alert">
          {error}
        </StatusMessage>
      ) : null}
      {notice ? <StatusMessage role="status">{notice}</StatusMessage> : null}
      {!work && !loadError && <p role="status">同期の状態を読み込んでいます。</p>}
      {!work && loadError && (
        <Button type="button" tone="outline" size="control" onClick={() => void reload()}>
          再読み込み
        </Button>
      )}
      {work ? (
        <>
          <section className={styles.section}>
            <p className={styles.hint}>Googleアカウントの接続は管理コンソールで設定します。</p>
            <Button type="button" tone="outline" size="control" disabled={sessionBlocked} onClick={onManageConnection}>
              管理コンソールへ
            </Button>
          </section>
          {work.link ? (
            <LinkedWork
              work={work}
              link={work.link}
              disabled={disabled}
              focusDocumentId={focusDocumentId}
              navigate={navigate}
              onUpdate={change => void run(() => driveSyncApi.update(projectId, { expectedVersion: work.link?.version ?? 0, ...change }))}
              onRun={() => void run(() => driveSyncApi.run(projectId), '同期を受け付けました。結果はこの画面に反映されます。')}
              onUnlink={() =>
                void run(async () => {
                  await driveSyncApi.unlink(projectId);
                  return undefined;
                }, '連携を解除しました。')
              }
            />
          ) : (
            <LinkForm
              disabled={disabled || work.connection.state !== 'active'}
              onLink={() => void run(() => driveSyncApi.link(projectId), '連携しました。原稿を順にGoogleドキュメントとして公開します。')}
            />
          )}
        </>
      ) : null}
      <NotebookGuide />
    </>
  );
}

function NotebookGuide() {
  const id = useId();
  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <h2 className={styles.heading} id={`${id}-title`}>
        NotebookLMで参照する
      </h2>
      <p className={styles.hint}>
        公開されたGoogleドキュメントを、NotebookLMのソース追加でGoogleドライブから追加します（複数選択できます）。新しい原稿は自動では追加されないため、手動で追加してください。
      </p>
      <p className={styles.hint}>
        追加済みのソースの更新はNotebookLM側の自動更新に任されます。反映されない場合は、NotebookLMでソースを手動で再同期してください。
      </p>
    </section>
  );
}

function LinkForm({ disabled, onLink }: { disabled: boolean; onLink: () => void }) {
  const id = useId();
  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <h2 className={styles.heading} id={`${id}-title`}>
        この作品を連携する
      </h2>
      <p className={styles.hint}>Driveに作品用のフォルダを新しく作り、原稿をGoogleドキュメントとして公開します。</p>
      <div className={styles.actions}>
        <Button type="button" tone="outline" size="control" disabled={disabled} onClick={onLink}>
          フォルダを作成して同期を開始
        </Button>
      </div>
    </section>
  );
}

function LinkedWork({
  work,
  link,
  disabled,
  focusDocumentId,
  navigate,
  onUpdate,
  onRun,
  onUnlink,
}: {
  work: DriveWork;
  link: DriveLink;
  disabled: boolean;
  focusDocumentId: string | null;
  navigate: (path: string) => void;
  onUpdate: (change: { paused: boolean }) => void;
  onRun: () => void;
  onUnlink: () => void;
}) {
  const id = useId();
  const counts: [string, number][] = [
    ['対象', link.counts.total],
    ['同期済み', link.counts.synced],
    ['反映待ち', link.counts.pending],
    ['失敗', link.counts.failed],
  ];

  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <section className={styles.section} aria-labelledby={`${id}-state`}>
        <h2 className={styles.heading} id={`${id}-state`}>
          同期の状態: {workStateLabel(work.connection, link)}
        </h2>
        <p className={styles.hint}>
          フォルダ:{' '}
          <a href={link.folderUrl} target="_blank" rel="noreferrer">
            {link.folderName}
          </a>
          　最終成功: {link.lastSuccessAt ? formatDateTime(link.lastSuccessAt) : 'まだありません'}
        </p>
        <dl className={styles.counts}>
          {counts.map(([label, value]) => (
            <div className={styles.count} key={label}>
              <dt className={styles.countLabel}>{label}</dt>
              <dd className={styles.countValue}>{value}</dd>
            </div>
          ))}
        </dl>
        <div className={styles.actions}>
          <Button
            type="button"
            tone="outline"
            size="control"
            disabled={disabled || link.paused || work.connection.state !== 'active'}
            onClick={onRun}
          >
            今すぐ同期（失敗分も再試行）
          </Button>
          <Button type="button" tone="outline" size="control" disabled={disabled} onClick={() => onUpdate({ paused: !link.paused })}>
            {link.paused ? '同期を再開' : '同期を停止'}
          </Button>
          <Button type="button" tone="dangerOutline" size="control" disabled={disabled} onClick={() => setConfirming(true)}>
            連携を解除
          </Button>
        </div>
      </section>
      <FileList files={link.files} focusDocumentId={focusDocumentId} projectId={work.projectId} navigate={navigate} />
      {confirming ? (
        <ConfirmDialog
          title="この作品の連携を解除しますか"
          description="Drive上のファイルとCodexiaの原稿はどちらも残ります。Google側の共有設定は変わりません。"
          confirmLabel="解除する"
          onConfirm={onUnlink}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </>
  );
}

function FileList({
  files,
  focusDocumentId,
  projectId,
  navigate,
}: {
  files: readonly DriveFileView[];
  focusDocumentId: string | null;
  projectId: string;
  navigate: (path: string) => void;
}) {
  const id = useId();
  const reveal = useCallback((element: HTMLLIElement | null) => element?.scrollIntoView({ block: 'nearest' }), []);
  return (
    <section className={styles.section} aria-labelledby={`${id}-files`}>
      <h2 className={styles.heading} id={`${id}-files`}>
        原稿ファイル
      </h2>
      {files.length === 0 && <p className={styles.hint}>対象の原稿はまだありません。</p>}
      <ul className={styles.list}>
        {files.map(file => {
          const focused = file.documentId === focusDocumentId;
          return (
            <li className={styles.item} key={file.documentId} aria-current={focused || undefined} ref={focused ? reveal : undefined}>
              <div className={styles.itemMain}>
                <strong>{file.title}</strong>
                <span className={styles.hint}>
                  {file.fileUrl ? (
                    <a href={file.fileUrl} target="_blank" rel="noreferrer">
                      Googleドキュメントを開く
                    </a>
                  ) : null}
                  {file.syncedAt ? `　最終同期 ${formatDateTime(file.syncedAt)}` : ''}
                </span>
                {file.error ? <StatusMessage tone="error">{file.error}</StatusMessage> : null}
              </div>
              <div className={styles.actions}>
                <Badge tone={file.state === 'synced' ? 'neutral' : 'current'}>{FILE_STATE_LABELS[file.state]}</Badge>
                <DesktopLink href={applicationPath('desktop', { projectId, sceneId: file.documentId })} onNavigate={navigate}>
                  原稿を開く
                </DesktopLink>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
