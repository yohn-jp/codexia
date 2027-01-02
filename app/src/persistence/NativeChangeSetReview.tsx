import type { ChangeSet, SaveEvidenceAnchorCommand } from '@codexia/persistence-contracts';
import { useSelector } from '@xstate/react';
import { useCallback, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import type { AuthorReviewFeedItem } from '../api';
import { useSessionPrincipal } from '../session-access';
import { Button } from '../ui/Button';
import { formatDateTime } from '../ui/date-time';
import { StatusMessage } from '../ui/StatusMessage';
import {
  changeActor,
  errorText,
  loadVerifiedRevision,
  mergePlanConflicts,
  mergePlanName,
  OperationDiff,
  operationIdentity,
  operationLabel,
  operationTarget,
  operationTypeLabel,
  ReviewText,
  sha256,
  sourceProjectVersion,
  statusLabel,
} from './change-set-operation-view';
import { knowledgeStatusLabel } from './knowledge-status-label';
import { persistenceLabels } from './labels';
import * as styles from './NativeChangeSetReview.css';
import { reviewNeedsRefresh } from './native-review-machine';
import { ProjectAuditPanel } from './ProjectAuditPanel';
import { ChangeSetDecision } from './proposals/ChangeSetDecision';
import { operationSubjects } from './proposals/change-set-subjects';
import { DIFF_VIEWS, type DiffView } from './proposals/DocumentDiff';
import type { NativeReviewActor } from './useNativeReview';

function mergeWriteCount(changeSet: ChangeSet, resource: ChangeSet['writeSet'][number]['resource']): number {
  return changeSet.writeSet.filter(entry => entry.resource === resource).length;
}

function sourceLabel(source: string): string {
  if (source === 'native-knowledge-service') return '知識機能';
  if (source === 'native-vocabulary-change') return '語彙庫';
  if (source.startsWith('story.')) return '物語支援';
  if (source.startsWith('speaker.')) return '話者支援';
  if (source.startsWith('search.')) return '検索支援';
  return '作品内の提案';
}

function coreProposalStateLabel(state: Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }>['state']): string {
  return { proposed: '未適用', partially_approved: '一部承認・未適用', approved: '承認済み・未適用', applied: '適用済み' }[state];
}

/** 旧記録の未適用操作。作者が内容を確認して出し直すための閲覧表示で、ここから登録や適用はしない。 */
function UnappliedOperations({ status }: { status: Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }>['status'] }) {
  const applied = new Set(status.appliedOperationIds ?? []);
  const operations = status.proposal.operations.filter(operation => !applied.has(operation.id));
  if (!operations.length) return null;
  return (
    <details>
      <summary>未適用の変更内容（{operations.length}件）</summary>
      {operations.map(operation => (
        <ReviewText key={operation.id} label={operation.message} variant="core">
          {[
            operation.message,
            ...operation.writes.map(
              write =>
                `--- ${write.path}\n${write.content === null ? '（削除）' : write.encoding === 'base64' ? '（バイナリ内容）' : write.content}`,
            ),
          ].join('\n')}
        </ReviewText>
      ))}
    </details>
  );
}

export function NativeChangeSetReview({
  projectId,
  review: reviewActor,
  canWrite = true,
  requestedChangeSetId,
  requestSequence = 0,
  documentNames,
  onOpenSource,
  onOpenDocument,
  applyBlocked,
  workspace,
}: {
  projectId: string;
  review: NativeReviewActor;
  canWrite?: boolean;
  requestedChangeSetId?: string;
  /** 同じChangeSetを再び開く要求を区別する。 */
  requestSequence?: number;
  documentNames: ReadonlyMap<string, string>;
  onOpenSource?: (anchor: SaveEvidenceAnchorCommand, quote: string, operation: number) => Promise<void>;
  onOpenDocument?: (id: string) => Promise<void>;
  /** 未保存の原稿など、この画面の状態から適用できない理由。 */
  applyBlocked?: ((changeSet: ChangeSet) => string | undefined) | undefined;
  /** 指定すると独立作業画面の配置にする。 */
  workspace?: {
    view: DiffView;
    onViewChange(view: DiffView): void;
    /** 開く要求ごとに示す操作の順番。 */
    operation: number | null;
    onSelectedChange(changeSetId: string): void;
    onOpenTarget(changeSet: ChangeSet, index: number): Promise<void>;
  };
}) {
  const principal = useSessionPrincipal();
  const uniqueElementId = useId();
  const [message, setMessage] = useState('');
  const [sourceQuote, setSourceQuote] = useState<{ key: string; quote: string } | null>(null);
  const reviewSnapshot = useSelector(reviewActor, snapshot => snapshot);
  const reviewBusy = reviewSnapshot.matches('working');
  const loading = reviewSnapshot.matches('loading') || reviewSnapshot.matches('inspecting');
  const busy = reviewBusy || loading;
  const needsRefresh = reviewNeedsRefresh(reviewSnapshot);
  const changeSets = reviewSnapshot.context.changeSets;
  const coreReviews = reviewSnapshot.context.coreReviews;
  const selectedId = reviewSnapshot.context.selectedId;
  const { hasMore, truncated } = reviewSnapshot.context;
  const unresolvedCoreCount = coreReviews.filter(item => item.state !== 'applied').length;
  const detail = reviewSnapshot.context.detail;
  const feedback = message || reviewSnapshot.context.message;
  const confirmedFeedback = Boolean(feedback) && !message && reviewSnapshot.matches('confirmed');
  const sourceInspection = useRef<AbortController | null>(null);
  const cancelSourceInspection = useCallback(() => {
    sourceInspection.current?.abort();
    sourceInspection.current = null;
  }, []);
  useEffect(() => cancelSourceInspection, [cancelSourceInspection]);
  const loadedRequest = useRef(requestedChangeSetId);
  const loadedSequence = useRef(requestSequence);
  const load = useCallback(
    (requestedId?: string, more?: boolean) => {
      cancelSourceInspection();
      setMessage('');
      setSourceQuote(null);
      reviewActor.send({ type: 'LOAD.REQUESTED', requestedId, canWrite, more });
    },
    [cancelSourceInspection, canWrite, reviewActor],
  );

  // 対象近傍の操作中は読込要求が受理されないため、完了後に一覧を読み込む。
  const loadedWith = useRef<typeof load | null>(null);
  useEffect(() => {
    if (!projectId || reviewBusy || loadedWith.current === load) return;
    loadedWith.current = load;
    load(loadedRequest.current ?? undefined);
  }, [load, projectId, reviewBusy]);

  useEffect(() => {
    if (!requestedChangeSetId) {
      loadedRequest.current = undefined;
      loadedSequence.current = requestSequence;
      return;
    }
    if (!projectId || busy) return;
    const reopened = requestSequence !== loadedSequence.current;
    if (requestedChangeSetId === loadedRequest.current && !reopened) return;
    loadedRequest.current = requestedChangeSetId;
    loadedSequence.current = requestSequence;
    // 画面内の選択を反映しただけの要求は読み直さず、確認の位置を保つ。
    if (reopened || reviewActor.getSnapshot().context.selectedId !== requestedChangeSetId) load(requestedChangeSetId);
  }, [busy, load, projectId, requestedChangeSetId, requestSequence, reviewActor]);

  const onSelectedChange = workspace?.onSelectedChange;
  const inspect = useCallback(
    (id: string) => {
      cancelSourceInspection();
      setSourceQuote(null);
      setMessage('');
      reviewActor.send({ type: 'SELECT.REQUESTED', id });
      onSelectedChange?.(id);
    },
    [cancelSourceInspection, onSelectedChange, reviewActor],
  );

  const updateAfterAction = useCallback(
    async (id: string, action: 'approve' | 'reject' | 'apply') => {
      if (!detail?.changeSet || detail.changeSet.id !== id || busy || !canWrite || detail.changeSet.projectId !== projectId) return;
      setMessage('');
      reviewActor.send({ type: 'ACTION', action });
    },
    [busy, canWrite, detail, projectId, reviewActor],
  );

  async function inspectSource(anchor: SaveEvidenceAnchorCommand, key: string) {
    cancelSourceInspection();
    const controller = new AbortController();
    sourceInspection.current = controller;
    setSourceQuote(null);
    try {
      const revision = await loadVerifiedRevision(
        projectId,
        anchor.documentId,
        anchor.revisionId,
        controller.signal,
        '提案の引用元Revisionまたは範囲を確認できません。',
      );
      if (anchor.fromUtf16 < 0 || anchor.toUtf16 <= anchor.fromUtf16 || anchor.toUtf16 > revision.markdown.length)
        throw new Error('提案の引用元Revisionまたは範囲を確認できません。');
      const quote = revision.markdown.slice(anchor.fromUtf16, anchor.toUtf16);
      const digest = await sha256(quote);
      if (controller.signal.aborted) return;
      if (digest !== anchor.quoteSha256) throw new Error('引用元のハッシュが提案と一致しません。');
      setSourceQuote({ key, quote });
    } catch (error) {
      if (!controller.signal.aborted) setMessage(errorText(error));
    }
  }

  /** 文書は名前で示し、名前を持たない対象は記録の値のまま示す。 */
  const targetName = (operation: Parameters<typeof operationTarget>[0]) => {
    const target = operationTarget(operation);
    return documentNames.get(target) ?? target;
  };
  const current = detail?.changeSet;
  // 本文の照合結果は、その変更記録の版にだけ有効。版が変われば照合し直す。
  const revisionKey = current ? `${current.id}:${current.version}` : '';
  const [verified, setVerified] = useState<{ key: string; operations: ReadonlySet<string> }>({ key: '', operations: new Set() });
  const markVerified = useCallback(
    (operation: Parameters<typeof operationIdentity>[0]) =>
      setVerified(previous => ({
        key: revisionKey,
        operations: new Set(previous.key === revisionKey ? previous.operations : []).add(operationIdentity(operation)),
      })),
    [revisionKey],
  );
  const unverified = current?.operations.some(
    operation =>
      (operation.type === 'document.save' || operation.type === 'document.restore') &&
      !(verified.key === revisionKey && verified.operations.has(operationIdentity(operation))),
  );
  const operationElements = useRef(new Map<number, HTMLElement>());
  const revealOperation = useCallback((index: number) => {
    const element = operationElements.current.get(index);
    element?.scrollIntoView({ block: 'start' });
    element?.focus({ preventScroll: true });
  }, []);
  // 起点で指定された操作は、詳細を読み込んだ後に一度だけ示す。
  const pendingOperation = useRef<number | null>(null);
  const requestedOperation = useEffectEvent(() => workspace?.operation ?? null);
  // requestSequence の変化が新しい要求である。
  useEffect(() => {
    pendingOperation.current = requestedOperation();
  }, [requestSequence]);
  const currentId = current?.id;
  useEffect(() => {
    if (pendingOperation.current === null || busy || !currentId || currentId !== requestedChangeSetId) return;
    // 読込要求を出した直後の描画は、読み直し前の詳細を示している。読込が終わるまで消費しない。
    const live = reviewActor.getSnapshot();
    if (live.matches('loading') || live.matches('inspecting')) return;
    revealOperation(pendingOperation.current);
    pendingOperation.current = null;
  }, [busy, currentId, requestedChangeSetId, requestSequence, revealOperation, reviewActor]);
  // 対象を指定せず開いた場合は、最初に表示した提案をアドレスへ書く。
  useEffect(() => {
    if (!requestedChangeSetId && currentId && currentId === selectedId) onSelectedChange?.(currentId);
  }, [requestedChangeSetId, currentId, selectedId, onSelectedChange]);
  const firstOperation = current?.operations[0];
  const reason = current?.provenance.details.reason;
  const groups = [
    { key: 'pending', label: '未確認', items: changeSets?.filter(item => item.status === 'proposed') ?? [] },
    { key: 'approved', label: '承認済み・適用待ち', items: changeSets?.filter(item => item.status === 'approved') ?? [] },
    { key: 'history', label: '履歴', items: changeSets?.filter(item => item.status === 'applied' || item.status === 'rejected') ?? [] },
  ];
  const feedbackNotice = (
    <>
      <div role="status" aria-label="提案の操作結果" aria-atomic="true">
        {confirmedFeedback ? (
          <StatusMessage frame="notice" tone="success">
            {feedback}
          </StatusMessage>
        ) : null}
      </div>
      {Boolean(feedback) && !confirmedFeedback && (
        <StatusMessage frame="notice" role="alert" tone="error">
          {feedback}
        </StatusMessage>
      )}
    </>
  );
  const headerSection = (current: ChangeSet) => (
    <>
      <header className={styles.detailHeader}>
        <div>
          <div className={styles.detailMeta}>
            <span className={styles.reviewState({ status: current.status, context: 'detail' })}>{statusLabel(current.status)}</span>
          </div>
          <h3 className={styles.detailTitle}>{firstOperation ? operationLabel(firstOperation) : '提案内容を確認できません'}</h3>
          {firstOperation != null && <p className={styles.target}>{targetName(firstOperation)}</p>}
        </div>
        <div className={styles.created}>
          <span className={styles.createdLabel}>作成</span>
          <time className={styles.createdTime} dateTime={current.createdAt}>
            {formatDateTime(current.createdAt)}
          </time>
        </div>
      </header>
    </>
  );
  const decisionSection = (current: ChangeSet) => (
    <>
      <div className={current.status === 'proposed' || current.status === 'approved' || feedback ? styles.decision : undefined}>
        {feedbackNotice}
        {(current.status === 'proposed' || current.status === 'approved') && (
          <ChangeSetDecision
            status={current.status}
            canWrite={canWrite}
            busy={busy}
            needsRefresh={needsRefresh}
            applyBlocked={applyBlocked?.(current)}
            approveBlocked={unverified ? '本文の変更前後を照合できるまで、承認と適用はできません。' : undefined}
            onAction={action => void updateAfterAction(current.id, action)}
          />
        )}
      </div>
    </>
  );
  const reasonSection = (current: ChangeSet) => (
    <>
      <section className={styles.changes} aria-label="提案理由と作成主体">
        <p className={styles.coreNote}>
          {changeActor(current)} · {sourceLabel(current.provenance.source)}
        </p>
        <p className={styles.target}>{typeof reason === 'string' && reason ? reason : '提案理由の記録はありません。'}</p>
      </section>
    </>
  );
  const changesSection = (current: ChangeSet) => (
    <>
      <section className={styles.changes} aria-labelledby={`${uniqueElementId}-native-review-changes-title`}>
        <div className={styles.sectionHeading}>
          <h4 className={styles.sectionTitle} id={`${uniqueElementId}-native-review-changes-title`}>
            変更内容
          </h4>
          <span className={styles.sectionCount}>{current.operations.length}件の変更</span>
        </div>
        {current.operations.length === 0 && (
          <p className={styles.notice({ tone: 'error' })}>提案に操作が含まれていないため、変更内容を確認できません。</p>
        )}
        {current.operations.map((operation, index) => (
          <section
            className={`${styles.operation} ${workspace ? styles.workspaceOperation : ''}`}
            key={operationIdentity(operation)}
            data-operation-index={index}
            tabIndex={-1}
            ref={element => {
              if (element) operationElements.current.set(index, element);
              else operationElements.current.delete(index);
            }}
          >
            <div className={styles.operationHeading}>
              <span className={styles.operationNumber}>{index + 1}</span>
              <div>
                <h5 className={styles.operationTitle}>{operationLabel(operation)}</h5>
                <p className={styles.operationSubject}>{targetName(operation)}</p>
              </div>
            </div>
            <OperationDiff
              projectId={projectId}
              operation={operation}
              operations={current.operations}
              onVerified={markVerified}
              view={workspace?.view}
            />
            {workspace !== undefined && operationSubjects(operation).length > 0 && (
              <Button
                tone="outline"
                size="control"
                type="button"
                disabled={busy}
                onClick={() => void workspace.onOpenTarget(current, index).catch(error => setMessage(errorText(error)))}
              >
                対象の画面で見る
              </Button>
            )}
            {current.status === 'applied' &&
              onOpenDocument != null &&
              (operation.type === 'document.save' || operation.type === 'document.restore') && (
                <Button
                  tone="outline"
                  size="control"
                  type="button"
                  disabled={busy}
                  onClick={() => void onOpenDocument(operation.command.documentId).catch(error => setMessage(errorText(error)))}
                >
                  原稿を開く
                </Button>
              )}
            {operation.type === 'knowledge.merge' && (
              <section className={styles.mergeSection} aria-label="知識の統合提案">
                <p className={styles.mergeText}>
                  <strong>{mergePlanName(operation.command.plan, 'source')}</strong> (<code>{operation.command.sourceId}</code>) →{' '}
                  <strong>{mergePlanName(operation.command.plan, 'target')}</strong> (<code>{operation.command.targetId}</code>)
                </p>
                <p className={styles.mergeText}>
                  実際の書き込み対象: 別名 {mergeWriteCount(current, 'knowledge_alias')} 件 · 関係{' '}
                  {mergeWriteCount(current, 'knowledge_relation')} 件 · 根拠リンク {mergeWriteCount(current, 'mention_link')} 件 · 命題{' '}
                  {mergeWriteCount(current, 'assertion')} 件
                </p>
                {mergePlanConflicts(operation.command.plan).length > 0 ? (
                  <div role="alert" className={styles.mergeAlert}>
                    <strong>競合</strong>
                    <ul>
                      {mergePlanConflicts(operation.command.plan).map(conflict => (
                        <li key={conflict}>{conflict}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className={styles.mergeText}>Preview conflicts: なし</p>
                )}
                <details className={styles.mergeDetails}>
                  <summary className={styles.summary()}>統合計画と対象リソースを確認</summary>
                  <p className={styles.mergeText}>
                    Preview snapshot: <code>{operation.command.projectVersion}</code> · Digest:{' '}
                    <code>{operation.command.previewDigest}</code>
                  </p>
                  <ReviewText label="知識統合計画">{JSON.stringify(operation.command.plan, null, 2)}</ReviewText>
                </details>
              </section>
            )}
            {operation.type === 'evidence.anchor.save' && (
              <div className={styles.evidence}>
                <Button
                  tone="outline"
                  size="control"
                  type="button"
                  className={styles.evidenceAction}
                  disabled={busy || loading}
                  onClick={() => void inspectSource(operation.command, `${current.id}:${index}`)}
                >
                  引用元Revisionを確認
                </Button>
                {sourceQuote?.key === `${current.id}:${index}` && (
                  <div className={styles.quote}>
                    <q className={styles.quoteText}>{sourceQuote.quote}</q>
                    <p className={styles.quoteMeta}>
                      Revision: <code>{operation.command.revisionId}</code> · {knowledgeStatusLabel(operation.command.status)}
                    </p>
                    {onOpenSource != null && (
                      <Button
                        tone="outline"
                        size="control"
                        type="button"
                        className={styles.evidenceAction}
                        onClick={() =>
                          void onOpenSource(operation.command, sourceQuote.quote, index).catch(error => setMessage(errorText(error)))
                        }
                      >
                        原稿で確認
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
            <details className={styles.operationPayload}>
              <summary className={styles.summary()}>操作payloadと期待versionを確認</summary>
              <ReviewText label="操作payloadと期待version">{JSON.stringify(operation.command, null, 2)}</ReviewText>
            </details>
          </section>
        ))}
      </section>
    </>
  );
  const impactSection = (current: ChangeSet) => (
    <section className={styles.changes} aria-label="全操作と影響範囲">
      <h4 className={styles.sectionTitle}>全操作（{current.operations.length}件）</h4>
      <ol className={styles.operationIndex}>
        {current.operations.map((operation, index) => (
          <li key={operationIdentity(operation)}>
            <Button tone="quiet" size="compact" type="button" onClick={() => revealOperation(index)}>
              {operationLabel(operation)}: {targetName(operation)}
            </Button>
          </li>
        ))}
      </ol>
      <p className={styles.coreNote}>
        基準の作品版: {sourceProjectVersion(current)} · 書き込み対象 {current.writeSet.length}件 · 読み取り前提 {current.readSet.length}件
      </p>
    </section>
  );
  const recordSection = (current: ChangeSet) => (
    <>
      <details className={styles.technicalDetails}>
        <summary className={styles.summary()}>操作の記録・技術詳細</summary>
        <section className={`native-review-facts ${styles.facts}`} aria-label="変更操作の記録">
          <p className={styles.factItem}>
            <span className={styles.factLabel}>{current.provenance.details.mode === 'coauthor' ? '実行主体' : '提案作成主体'}</span>
            <strong className={styles.factValue}>{changeActor(current)}</strong>
          </p>
          {current.provenance.details.mode !== 'coauthor' && current.approvedBy !== null && (
            <p className={styles.factItem}>
              <span className={styles.factLabel}>承認主体</span>
              <strong className={styles.factValue}>{current.approvedBy}</strong>
            </p>
          )}
          {current.appliedAt !== null && (
            <p className={styles.factItem}>
              <span className={styles.factLabel}>適用日時</span>
              <strong className={styles.factValue}>{formatDateTime(current.appliedAt)}</strong>
            </p>
          )}
          <p className={styles.factItem}>
            <span className={styles.factLabel}>変更記録の版</span>
            <strong className={styles.factValue}>{current.version}</strong>
          </p>
          {current.provenance.details.mode === 'coauthor' && (
            <>
              <p className={styles.factItem}>
                <span className={styles.factLabel}>操作モード</span>
                <strong className={styles.factValue}>共同執筆モード（個別承認なし）</strong>
              </p>
              <p className={styles.factItem}>
                <span className={styles.factLabel}>作品の版（変更前 → 変更後）</span>
                <strong className={styles.factValue}>
                  {sourceProjectVersion(current)} →{' '}
                  {typeof current.provenance.details.appliedProjectVersion === 'number'
                    ? current.provenance.details.appliedProjectVersion
                    : '記録なし'}
                </strong>
              </p>
            </>
          )}
          <p className={styles.factItem}>
            <span className={styles.factLabel}>提案元</span>
            <strong className={styles.factValue}>{sourceLabel(current.provenance.source)}</strong>
          </p>
          <p className={styles.factItem}>
            <span className={styles.factLabel}>適用先</span>
            <strong className={styles.factValue}>この作品</strong>
          </p>
        </section>
        <div className={styles.technicalGrid}>
          <section className={styles.technicalCell}>
            <h4 className={styles.technicalTitle}>読み取り前提</h4>
            <ReviewText label="読み取り前提のJSON">{JSON.stringify(current.readSet, null, 2)}</ReviewText>
          </section>
          <section className={styles.technicalCell}>
            <h4 className={styles.technicalTitle}>書き込み対象</h4>
            <ReviewText label="書き込み対象のJSON">{JSON.stringify(current.writeSet, null, 2)}</ReviewText>
          </section>
          <section className={styles.technicalCell}>
            <h4 className={styles.technicalTitle}>作成元と権限</h4>
            <ReviewText label="作成元と権限のJSON">
              {JSON.stringify(
                {
                  id: current.id,
                  projectId: current.projectId,
                  authorId: current.authorId,
                  actorId: current.provenance.actorId,
                  origin: current.provenance.details.origin === 'external-agent' ? 'external-agent' : 'author',
                  mode: current.provenance.details.mode,
                  clientId: current.provenance.details.clientId,
                  appliedAt: current.appliedAt,
                  appliedProjectVersion: current.provenance.details.appliedProjectVersion,
                  source: current.provenance.source,
                  projectVersion: sourceProjectVersion(current),
                  version: current.version,
                  createdAt: current.createdAt,
                  approvedAt: current.approvedAt,
                  approvedBy: current.approvedBy,
                  rejectedAt: current.rejectedAt,
                  rejectedBy: current.rejectedBy,
                },
                null,
                2,
              )}
            </ReviewText>
          </section>
        </div>
      </details>
      {current.status === 'applied' && detail?.receipt && (
        <section className={styles.receipt} aria-label={persistenceLabels.applyReceipt}>
          <div className={styles.sectionHeading}>
            <h4 className={styles.sectionTitle}>{persistenceLabels.applyReceipt}</h4>
            <span className={styles.sectionCount}>{detail.receipt.replayed ? '再確認' : '適用結果'}</span>
          </div>
          <p className={styles.receiptText}>正本への適用結果をサーバーのreceiptで確認しました。</p>
          <details>
            <summary className={styles.summary()}>receiptの詳細</summary>
            <ReviewText label="receiptの詳細JSON">{JSON.stringify(detail.receipt, null, 2)}</ReviewText>
          </details>
        </section>
      )}
      {current.status === 'applied' && !detail?.receipt && (
        <p className={styles.notice({ tone: 'error' })} role="status">
          適用済みの状態を確認しましたが、receiptを取得できませんでした。最新状態を再確認してください。
        </p>
      )}
    </>
  );
  return (
    <section
      className={`${styles.root} ${workspace ? styles.workspaceRoot : ''}`}
      aria-labelledby={`${uniqueElementId}-native-review-title`}
    >
      <header className={styles.masthead}>
        <div>
          <h2 className={styles.mastheadTitle} id={`${uniqueElementId}-native-review-title`}>
            {persistenceLabels.changeProposals}
          </h2>
          <p className={styles.intro}>提案モードの承認と適用は別の操作です。適用済みの変更は記録から確認できます。</p>
        </div>
      </header>
      <div className={`native-review-toolbar ${styles.toolbar}`}>
        <Button
          tone="outline"
          size="control"
          type="button"
          className={styles.refreshButton}
          disabled={busy}
          onClick={() => load(selectedId)}
        >
          最新状態を再確認
        </Button>
        {workspace !== undefined && (
          <fieldset className={styles.viewSwitch}>
            <legend>原稿差分の表示</legend>
            {DIFF_VIEWS.map(option => (
              <label key={option.view}>
                <input
                  type="radio"
                  name={`${uniqueElementId}-diff-view`}
                  checked={workspace.view === option.view}
                  onChange={() => workspace.onViewChange(option.view)}
                />
                {option.label}
              </label>
            ))}
          </fieldset>
        )}
        {Boolean(loading) && (
          <span role="status" className={styles.toolbarStatus}>
            提案を読み込んでいます。
          </span>
        )}
      </div>
      {(!current || !changeSets?.length) && feedbackNotice}
      <div className={styles.layout}>
        <aside className={styles.queue} aria-label="一括適用の提案一覧">
          {changeSets !== null &&
            groups.map(group => (
              <section key={group.key} aria-labelledby={`${uniqueElementId}-${group.key}`} className={styles.queueGroup}>
                <div className={styles.queueHeading}>
                  <h3 id={`${uniqueElementId}-${group.key}`} className={styles.queueTitle}>
                    {group.label}
                  </h3>
                  <span className={styles.queueCount}>{group.items.length}件</span>
                </div>
                <ul className={`native-changeset-list ${styles.changesetList}`}>
                  {group.items.map(item => {
                    const operation = item.operations[0];
                    const headline = operation ? [...new Set(item.operations.map(operationLabel))].join(' / ') : '内容を確認できません';
                    const target = operation ? [...new Set(item.operations.map(targetName))].join(' / ') : '提案payloadを確認してください';
                    return (
                      <li key={item.id} className={styles.changesetItem}>
                        <Button
                          tone="outline"
                          size="control"
                          type="button"
                          className={`native-changeset-select ${styles.changesetSelect}`}
                          data-ux-control="REV-01.A"
                          data-status={item.status}
                          aria-pressed={selectedId === item.id}
                          onClick={() => void inspect(item.id)}
                          disabled={busy}
                        >
                          <span className={styles.rowMeta}>
                            <span className={styles.reviewState({ status: item.status })}>{statusLabel(item.status)}</span>
                          </span>
                          <strong className={styles.selectHeadline}>{headline}</strong>
                          <span className={styles.rowTarget}>{target}</span>
                          <small className={styles.selectSmall}>
                            <span className={styles.rowTarget}>{changeActor(item)}</span>
                            <span>{item.operations.length}件の変更</span>
                          </small>
                          <span className={styles.idToken} aria-hidden="true">
                            {item.id}
                          </span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          {changeSets?.length === 0 && reviewSnapshot.matches('idle') && (
            <h3 className={styles.queueTitle}>一括適用の提案はありません。</h3>
          )}
          {Boolean(canWrite) && principal?.role === 'owner' && projectId.length > 0 && (
            <ProjectAuditPanel
              projectId={projectId}
              documentNames={documentNames}
              navigationDisabled={busy}
              labelOperation={operationTypeLabel}
              onOpenChangeSet={id => {
                load(id);
                onSelectedChange?.(id);
              }}
              {...(onOpenDocument ? { onOpenDocument } : {})}
            />
          )}
          {Boolean(hasMore) && (
            <div>
              <p className={styles.coreNote}>さらに古い提案と過去の記録があります。表示中の件数は全件ではありません。</p>
              <Button tone="outline" size="control" type="button" disabled={busy} onClick={() => load(undefined, true)}>
                さらに読み込む
              </Button>
            </div>
          )}
          {Boolean(truncated) && (
            <p className={styles.coreNote}>直近の提案だけを表示しています。これより古い提案はこの一覧に含まれません。</p>
          )}
          {coreReviews.length > 0 && (
            <details className={styles.coreFeed}>
              <summary className={styles.summary()}>
                過去の提案記録（{coreReviews.length}件・未完了{unresolvedCoreCount}件）
              </summary>
              <p className={styles.coreFeedIntro}>以前の方式で保存した提案の状態と適用receiptです。閲覧のみで、承認や適用はできません。</p>
              {unresolvedCoreCount > 0 && (
                <p className={styles.coreNote} role="status">
                  未完了の記録が{unresolvedCoreCount}
                  件あります。未適用の変更内容を確認し、必要なものは通常の編集か新しい提案で出し直して、改めて承認してください。
                </p>
              )}
              <ul className={styles.coreList}>
                {coreReviews.map(item => {
                  const operationCount = item.status.proposal.operations.length;
                  const title = item.status.proposal.operations[0]?.message ?? '元の変更内容は残っていません';
                  return (
                    <li key={item.id}>
                      <article className={`proposal-card ${styles.coreCard}`}>
                        <header className={styles.coreMeta}>
                          <strong className={styles.coreTitle}>{title}</strong>
                          <span className={styles.metaLabel}>{coreProposalStateLabel(item.state)}</span>
                        </header>
                        <p className={styles.coreNote}>
                          {item.status.proposal.source} · {operationCount}件の操作 · {item.receipts.length}件の適用receipt
                          {item.status.createdBy !== undefined &&
                            ` · 提案主体ID: ${item.status.createdBy.subject}${item.status.createdBy.clientId ? `（クライアント: ${item.status.createdBy.clientId}）` : ''}`}
                        </p>
                        {item.status.payloadComplete === false && (
                          <p className={styles.coreNote} role="status">
                            承認済みの操作だけが残っています。元の提案内容は完全ではありません。
                          </p>
                        )}
                        {item.state !== 'applied' && <UnappliedOperations status={item.status} />}
                        <details>
                          <summary>保存済みの承認状態とreceipt</summary>
                          <ReviewText label="Core提案の承認状態とreceipt" variant="core">
                            {JSON.stringify(
                              {
                                proposalId: item.id,
                                approvedOperationIds: item.status.approvedOperationIds,
                                appliedOperationIds: item.status.appliedOperationIds,
                                receipts: item.receipts,
                                payloadComplete: item.status.payloadComplete ?? true,
                              },
                              null,
                              2,
                            )}
                          </ReviewText>
                        </details>
                      </article>
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
        </aside>
        {changeSets !== null && changeSets.length > 0 && (
          <div className={styles.detail}>
            {!current ? (
              loading ? (
                <p className={styles.notice({ tone: 'pending', placement: 'detail' })} role="status">
                  選択したChangeSetの詳細を取得しています。
                </p>
              ) : (
                <p className={styles.notice({ tone: 'error', placement: 'detail' })}>
                  提案の詳細を取得できません。最新状態を再確認してください。
                </p>
              )
            ) : (
              <article className={`native-changeset-card ${styles.changesetCard} ${workspace ? styles.workspaceCard : ''}`}>
                {workspace ? (
                  <>
                    <div className={styles.workspaceMain}>{changesSection(current)}</div>
                    <div className={styles.workspaceAside}>
                      {headerSection(current)}
                      {decisionSection(current)}
                      {reasonSection(current)}
                      {impactSection(current)}
                      {recordSection(current)}
                    </div>
                  </>
                ) : (
                  <>
                    {headerSection(current)}
                    {decisionSection(current)}
                    {reasonSection(current)}
                    {changesSection(current)}
                    {recordSection(current)}
                  </>
                )}
              </article>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
