import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../api';
import { applicationPath } from '../application/navigation';
import { useSessionPrincipal } from '../session-access';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { DesktopLink } from '../ui/DesktopLink';
import { formatDateTime } from '../ui/date-time';
import * as page from '../ui/desktop-page.css';
import { CheckInput, Select } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import { CandidateReview } from './CandidateReview';
import { ConflictResolver } from './conflict/ConflictResolver';
import * as styles from './drive-sync.css';
import { type DriveEventView, type DriveFileView, type DriveLink, type DriveWork, driveSyncApi } from './drive-sync-client';
import { FILE_STATE_LABELS, failureText, fileStateHint, workStateLabel } from './drive-sync-labels';

/** While the screen is visible and the work syncs, its state is read again at this interval (#2508 §5). */
const REFRESH_MS = 15_000;

interface Open {
  readonly kind: 'review' | 'conflict';
  readonly candidateId: string;
}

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
  const [open, setOpen] = useState<Open>();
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
  const openConflict = useCallback(() => setOpen(current => current && { ...current, kind: 'conflict' }), []);
  const closeCandidate = () => {
    setOpen(undefined);
    void reload();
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
        原稿の確定正本はCodexiaに保存されます。Driveは外部の編集先で、バックアップではありません。同期が止まっていても執筆できます。
      </p>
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
            <Button type="button" tone="outline" size="control" onClick={onManageConnection}>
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
              onOpen={setOpen}
              onResolveFile={(documentId, body) => void run(() => driveSyncApi.resolveFile(projectId, documentId, body))}
              onResolveIncoming={(fileId, body) => void run(() => driveSyncApi.resolveIncoming(projectId, fileId, body))}
            />
          ) : (
            <LinkForm
              disabled={disabled || work.connection.state !== 'active'}
              onLink={autoApply => void run(() => driveSyncApi.link(projectId, autoApply), '連携しました。原稿を順にDriveへ送ります。')}
            />
          )}
        </>
      ) : null}
      {open?.kind === 'review' && (
        <CandidateReview
          projectId={projectId}
          candidateId={open.candidateId}
          disabled={sessionBlocked}
          onConflict={openConflict}
          onClose={closeCandidate}
        />
      )}
      {open?.kind === 'conflict' && <ConflictResolver projectId={projectId} candidateId={open.candidateId} onClose={closeCandidate} />}
    </>
  );
}

function AutoApplyInput({ checked, disabled, onChange }: { checked: boolean; disabled: boolean; onChange: (next: boolean) => void }) {
  return (
    <label className={styles.check}>
      <CheckInput type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      競合のない外部変更を自動で反映する（オフの場合は1件ずつ承認）
    </label>
  );
}

function LinkForm({ disabled, onLink }: { disabled: boolean; onLink: (autoApply: boolean) => void }) {
  const id = useId();
  const [autoApply, setAutoApply] = useState(false);
  return (
    <section className={styles.section} aria-labelledby={`${id}-title`}>
      <h2 className={styles.heading} id={`${id}-title`}>
        この作品を連携する
      </h2>
      <p className={styles.hint}>Driveに作品用のフォルダを新しく作り、原稿をMarkdownファイルとして送ります。</p>
      <AutoApplyInput checked={autoApply} disabled={disabled} onChange={setAutoApply} />
      <div className={styles.actions}>
        <Button type="button" tone="outline" size="control" disabled={disabled} onClick={() => onLink(autoApply)}>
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
  onOpen,
  onResolveFile,
  onResolveIncoming,
}: {
  work: DriveWork;
  link: DriveLink;
  disabled: boolean;
  focusDocumentId: string | null;
  navigate: (path: string) => void;
  onUpdate: (change: { autoApply?: boolean; paused?: boolean }) => void;
  onRun: () => void;
  onUnlink: () => void;
  onOpen: (open: Open) => void;
  onResolveFile: ResolveFile;
  onResolveIncoming: ResolveIncoming;
}) {
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const counts: [string, number][] = [
    ['対象', link.counts.total],
    ['同期済み', link.counts.synced],
    ['未送信', link.counts.pendingUpload],
    ['承認待ち', link.counts.awaitingApproval],
    ['競合', link.counts.conflict],
    ['要確認', link.counts.attention],
  ];
  const titles = new Map(link.files.map(file => [file.documentId, file.title]));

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
        <AutoApplyInput checked={link.autoApply} disabled={disabled} onChange={autoApply => onUpdate({ autoApply })} />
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
      <IncomingList files={link.incoming} chapters={link.chapters} disabled={disabled} onResolve={onResolveIncoming} />
      <FileList
        files={link.files}
        focusDocumentId={focusDocumentId}
        projectId={work.projectId}
        navigate={navigate}
        onOpen={onOpen}
        disabled={disabled}
        onResolve={onResolveFile}
      />
      <History events={link.events} titles={titles} />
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
  onOpen,
  disabled,
  onResolve,
}: {
  files: readonly DriveFileView[];
  focusDocumentId: string | null;
  projectId: string;
  navigate: (path: string) => void;
  onOpen: (open: Open) => void;
  disabled: boolean;
  onResolve: ResolveFile;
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
          const { candidateId } = file;
          return (
            <li className={styles.item} key={file.documentId} aria-current={focused || undefined} ref={focused ? reveal : undefined}>
              <div className={styles.itemMain}>
                <strong>{file.title}</strong>
                <span className={styles.hint}>
                  <a href={file.fileUrl} target="_blank" rel="noreferrer">
                    {file.name}
                  </a>
                  {file.syncedAt ? `　最終同期 ${formatDateTime(file.syncedAt)}` : ''}
                </span>
                {fileStateHint(file.state) && <span className={styles.hint}>{fileStateHint(file.state)}</span>}
                {file.error ? <StatusMessage tone="error">{file.error}</StatusMessage> : null}
              </div>
              <div className={styles.actions}>
                <Badge tone={file.state === 'synced' ? 'neutral' : 'current'}>{FILE_STATE_LABELS[file.state]}</Badge>
                {candidateId ? (
                  <Button
                    type="button"
                    tone="outline"
                    size="control"
                    onClick={() => onOpen({ kind: file.candidateKind === 'conflict' ? 'conflict' : 'review', candidateId })}
                  >
                    {file.candidateKind === 'conflict' ? '競合を解決' : '外部変更を確認'}
                  </Button>
                ) : null}
                <FileDecisions file={file} disabled={disabled} onResolve={onResolve} />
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

type ResolveFile = (documentId: string, body: Parameters<typeof driveSyncApi.resolveFile>[2]) => void;
type ResolveIncoming = (fileId: string, body: Parameters<typeof driveSyncApi.resolveIncoming>[2]) => void;

/** The explicit choices for a file that was renamed, moved, deleted or taken out of the sync. */
function FileDecisions({ file, disabled, onResolve }: { file: DriveFileView; disabled: boolean; onResolve: ResolveFile }) {
  const [confirming, setConfirming] = useState(false);
  const { revisionId, state } = file;
  // Waiting external content is decided first; the server refuses a file decision until then.
  if (!revisionId || file.candidateId) return null;
  const choose = (action: Parameters<ResolveFile>[1]['action']) => onResolve(file.documentId, { action, expectedRevisionId: revisionId });
  const choice = (label: string, action: Parameters<ResolveFile>[1]['action']) => (
    <Button type="button" tone="outline" size="control" disabled={disabled} onClick={() => choose(action)}>
      {label}
    </Button>
  );
  if (state === 'remote_renamed')
    return (
      <>
        <span className={styles.hint}>Driveでの名前: {file.remoteName}</span>
        {choice('原稿の題名に反映', 'rename_document')}
        {choice('題名は変えない', 'keep_title')}
      </>
    );
  if (state === 'detached') return choice('同期を再開', 'recreate');
  if (state === 'unexplained') return choice('確認済みにする', 'acknowledge');
  if (state === 'send_unknown')
    return (
      <>
        {choice('新しいファイルとして作り直す', 'recreate')}
        {choice('この原稿の同期をやめる', 'detach')}
      </>
    );
  if (state === 'upload_blocked' && file.externalRejected) return choice('却下した内容を上書きする', 'overwrite_external');
  if (state !== 'remote_deleted' && state !== 'remote_moved' && state !== 'permission_lost') return null;
  return (
    <>
      {choice('Driveに作り直す', 'recreate')}
      {choice('この原稿の同期をやめる', 'detach')}
      {state === 'remote_deleted' && (
        <Button type="button" tone="dangerOutline" size="control" disabled={disabled} onClick={() => setConfirming(true)}>
          Codexiaの原稿も削除
        </Button>
      )}
      {confirming ? (
        <ConfirmDialog
          title="Codexiaの原稿も削除しますか"
          description={`「${file.title}」を作品から削除します。`}
          confirmLabel="削除する"
          onConfirm={() => choose('delete_document')}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </>
  );
}

function IncomingList({
  files,
  chapters,
  disabled,
  onResolve,
}: {
  files: DriveLink['incoming'];
  chapters: DriveLink['chapters'];
  disabled: boolean;
  onResolve: ResolveIncoming;
}) {
  const id = useId();
  const [chosen, setChosen] = useState('');
  if (files.length === 0) return null;
  const parentDocumentId = chosen || chapters[0]?.documentId;
  return (
    <section className={styles.section} aria-labelledby={`${id}-incoming`}>
      <h2 className={styles.heading} id={`${id}-incoming`}>
        Driveで追加されたファイル
      </h2>
      <label className={styles.field}>
        取込先の章
        <Select value={parentDocumentId ?? ''} disabled={disabled} onChange={event => setChosen(event.target.value)}>
          {chapters.map(chapter => (
            <option key={chapter.documentId} value={chapter.documentId}>
              {chapter.title}
            </option>
          ))}
        </Select>
      </label>
      {chapters.length === 0 && <p className={styles.hint}>取り込むには、先に章を作成してください。</p>}
      <ul className={styles.list}>
        {files.map(file => (
          <li className={styles.item} key={file.fileId}>
            <div className={styles.itemMain}>
              <a href={file.fileUrl} target="_blank" rel="noreferrer">
                {file.name}
              </a>
            </div>
            <div className={styles.actions}>
              <Button
                type="button"
                tone="outline"
                size="control"
                disabled={disabled || !parentDocumentId}
                onClick={() => onResolve(file.fileId, { action: 'import', parentDocumentId })}
              >
                場面として取り込む
              </Button>
              <Button
                type="button"
                tone="outline"
                size="control"
                disabled={disabled}
                onClick={() => onResolve(file.fileId, { action: 'ignore' })}
              >
                無視する
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function History({ events, titles }: { events: readonly DriveEventView[]; titles: ReadonlyMap<string, string> }) {
  const id = useId();
  return (
    <section className={styles.section} aria-labelledby={`${id}-history`}>
      <h2 className={styles.heading} id={`${id}-history`}>
        最近の同期履歴
      </h2>
      {events.length === 0 && <p className={styles.hint}>履歴はまだありません。</p>}
      <ul className={styles.list}>
        {events.map(event => (
          <li className={styles.item} key={`${event.occurredAt}/${event.documentId}/${event.source}/${event.result}`}>
            <div className={styles.itemMain}>
              <span>
                {event.source === 'drive' ? 'Driveから' : 'Codexiaから'}: {event.result}
                {event.documentId ? `（${titles.get(event.documentId) ?? '削除された原稿'}）` : ''}
              </span>
              <span className={styles.hint}>
                {formatDateTime(event.occurredAt)}　実行: {event.actorId}
                {event.revisionId ? `　Revision ${event.revisionId}` : ''}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
