import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ApiError } from '../api-error';
import { Button } from '../ui/Button';
import { formatDateTime } from '../ui/date-time';
import { StatusMessage } from '../ui/StatusMessage';
import { auditSubject } from './audit-subject';
import * as styles from './NativeChangeSetReview.css';

type AuditPage = Awaited<ReturnType<typeof api.persistenceProjectAudit>>;
type AuditEntry = AuditPage['entries'][number];

interface AuditActions {
  /** Current names of the open project's documents by ID. A document that is not listed has no entry. */
  readonly documentNames: ReadonlyMap<string, string>;
  readonly navigationDisabled: boolean;
  readonly labelOperation: (operation: string) => string;
  readonly onOpenChangeSet: (id: string) => void;
  readonly onOpenDocument?: (id: string) => Promise<void>;
}

function auditOperationLabel(operation: string, labelOperation: AuditActions['labelOperation']): string {
  if (operation === 'native.change-set.apply') return '一括変更を適用';
  if (operation === 'core.proposal.apply') return '操作単位の提案を適用';
  if (operation === 'project.create') return '作品を作成';
  if (operation === 'project.update') return '作品の情報を更新';
  if (operation === 'evidence.assertion.review') return '命題の確認結果を保存';
  if (operation === 'document.metadata') return labelOperation('document.update');
  if (operation === 'evidence.anchor.create') return labelOperation('evidence.anchor.save');
  if (operation === 'evidence.assertion.create') return labelOperation('evidence.assertion.save');
  return labelOperation(operation);
}

function describeVersion(version: number | null): string {
  return version === null ? '記録なし' : String(version);
}

function AuditHistory({
  projectId,
  documentNames,
  navigationDisabled,
  labelOperation,
  onOpenChangeSet,
  onOpenDocument,
}: AuditActions & { projectId: string }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [navigationError, setNavigationError] = useState('');
  const request = useRef<AbortController | null>(null);
  const load = useCallback(
    async (next?: string) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setError('');
      setLoading(true);
      if (next === undefined) {
        setEntries(null);
        setCursor(null);
      }
      try {
        const page = await api.persistenceProjectAudit(projectId, 50, next, controller.signal);
        if (controller.signal.aborted) return;
        setEntries(current => {
          if (!next || !current) return page.entries;
          const seen = new Set(current.map(entry => entry.id));
          return [...current, ...page.entries.filter(entry => !seen.has(entry.id))];
        });
        setCursor(page.nextCursor);
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
          setEntries(null);
          setCursor(null);
        }
        setError('変更監査ログを取得できませんでした。');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [projectId],
  );
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  return (
    <section aria-label="保存済みの変更監査ログ">
      <p className={styles.coreFeedIntro}>
        確定した変更を表示します。未適用・却下の提案は提案一覧、原稿の比較と復元は原稿を開いてRevision履歴を確認してください。
      </p>
      <div className={styles.toolbar}>
        <Button tone="outline" size="control" type="button" disabled={loading} onClick={() => void load()}>
          変更監査ログを再読み込み
        </Button>
        {Boolean(loading) && <span role="status">変更監査ログを取得しています。</span>}
      </div>
      {Boolean(error) && (
        <StatusMessage frame="notice" tone="error" role="alert">
          {error}
        </StatusMessage>
      )}
      {Boolean(navigationError) && (
        <StatusMessage frame="notice" tone="error" role="alert">
          {navigationError}
        </StatusMessage>
      )}
      {entries?.length === 0 && !loading && !error && <p className={styles.coreFeedIntro}>記録された変更はありません。</p>}
      {entries !== null && (
        <ul className={styles.coreList}>
          {entries.map(entry => {
            const { changeSetId, documentId } = entry;
            const operation = auditOperationLabel(entry.operation, labelOperation);
            const subject = auditSubject(entry, documentNames);
            const actor =
              entry.actorKind === 'owner'
                ? '作者'
                : entry.actorMember
                  ? '利用者'
                  : entry.actorKind === 'external-agent'
                    ? '外部AI'
                    : '主体不明';
            const occurredAt = formatDateTime(entry.occurredAt);
            return (
              <li key={entry.id}>
                <article className={styles.coreCard}>
                  <header>
                    <strong className={styles.coreTitle}>{operation}</strong>
                    <p className={styles.rowTarget}>{subject}</p>
                    <p className={styles.coreNote}>
                      {actor}・<time dateTime={entry.occurredAt ?? undefined}>{occurredAt}</time>
                    </p>
                  </header>
                  {changeSetId !== null && (
                    <Button
                      tone="outline"
                      size="control"
                      type="button"
                      aria-label={`変更の詳細を確認（${operation}、${subject}、${occurredAt}）`}
                      disabled={navigationDisabled}
                      onClick={() => onOpenChangeSet(changeSetId)}
                    >
                      変更の詳細を確認
                    </Button>
                  )}
                  {documentId !== null && entry.operation !== 'document.delete' && onOpenDocument && (
                    <Button
                      tone="quiet"
                      size="control"
                      type="button"
                      aria-label={`対象文書を開く（${documentNames.get(documentId) ?? documentId}）`}
                      disabled={navigationDisabled}
                      onClick={() => {
                        setNavigationError('');
                        void onOpenDocument(documentId).catch(cause =>
                          setNavigationError(cause instanceof Error ? cause.message : '原稿を開けませんでした。'),
                        );
                      }}
                    >
                      対象文書を開く
                    </Button>
                  )}
                  <details>
                    <summary className={styles.coreNote}>記録の詳細</summary>
                    <p className={styles.coreNote}>実行主体ID: {entry.actorId ?? '記録なし'}</p>
                    {entry.proposer !== undefined && (
                      <p className={styles.coreNote}>
                        提案主体ID: {entry.proposer.actorId}
                        {entry.proposer.clientId !== undefined && `（クライアント: ${entry.proposer.clientId}）`}
                      </p>
                    )}
                    {entry.clientId !== null && <p className={styles.rowTarget}>クライアント: {entry.clientId}</p>}
                    <p className={styles.coreNote}>
                      作品の版: {describeVersion(entry.beforeVersion)} → {describeVersion(entry.afterVersion)}
                    </p>
                    <p className={styles.rowTarget}>
                      対象: {entry.targets.map(target => `${target.resource}: ${target.id}`).join(' / ') || '記録なし'}
                    </p>
                    {entry.revisionId !== null && (
                      <p className={styles.rowTarget}>
                        Revision: {entry.baseRevisionId ?? '記録なし'} → {entry.revisionId}
                      </p>
                    )}
                    {entry.proposalId !== null && <p className={styles.rowTarget}>提案ID: {entry.proposalId}</p>}
                  </details>
                </article>
              </li>
            );
          })}
        </ul>
      )}
      {cursor !== null && (
        <Button tone="outline" size="control" type="button" disabled={loading} onClick={() => void load(cursor)}>
          古い変更を表示
        </Button>
      )}
    </section>
  );
}

/** The current owner/project-scoped read is mounted only while the audit disclosure is open. */
export function ProjectAuditPanel({ projectId, ...actions }: AuditActions & { projectId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className={styles.coreFeed} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>変更監査ログ</summary>
      {Boolean(open) && (
        <AuditHistory
          key={projectId}
          projectId={projectId}
          {...actions}
          onOpenChangeSet={id => {
            setOpen(false);
            actions.onOpenChangeSet(id);
          }}
        />
      )}
    </details>
  );
}
