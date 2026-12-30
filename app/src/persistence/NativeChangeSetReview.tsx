import type { ChangeSet, SaveEvidenceAnchorCommand } from '@codexia/persistence-contracts';
import { useActorRef, useSelector } from '@xstate/react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { createNativeReviewMachine } from './native-review-machine';
import { nativeReviewServices } from './native-review-services';
import { ProjectAuditPanel } from './ProjectAuditPanel';
import { ChangeSetDecision } from './proposals/ChangeSetDecision';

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
  return { proposed: '承認待ち', partially_approved: '一部承認済み', approved: '承認済み・適用待ち', applied: '適用済み' }[state];
}

export function NativeChangeSetReview({
  projectId,
  canWrite = true,
  showCoreReviews = false,
  requestedChangeSetId,
  requestSequence = 0,
  externalDecisions = 0,
  documentNames,
  onApplied,
  onDecided,
  onOpenSource,
  onOpenDocument,
}: {
  projectId: string;
  canWrite?: boolean;
  showCoreReviews?: boolean;
  requestedChangeSetId?: string;
  /** 同じChangeSetを再び開く要求を区別する。 */
  requestSequence?: number;
  /** 対象近傍で確定した採否の回数。変わったら一覧を読み直す。 */
  externalDecisions?: number;
  documentNames: ReadonlyMap<string, string>;
  onApplied: (changeSet: ChangeSet) => void;
  /** 承認・却下・適用の結果を確認したとき。対象近傍の表示が読み直す。 */
  onDecided?: () => void;
  onOpenSource?: (anchor: SaveEvidenceAnchorCommand, quote: string) => Promise<void>;
  onOpenDocument?: (id: string) => Promise<void>;
}) {
  const principal = useSessionPrincipal();
  const uniqueElementId = useId();
  const [message, setMessage] = useState('');
  const [sourceQuote, setSourceQuote] = useState<{ key: string; quote: string } | null>(null);
  const reviewMachine = useMemo(() => createNativeReviewMachine(nativeReviewServices()), [projectId]);
  const reviewActor = useActorRef(reviewMachine, { input: { projectId } });
  const reviewSnapshot = useSelector(reviewActor, snapshot => snapshot);
  const reviewBusy = reviewSnapshot.matches('working');
  const loading = reviewSnapshot.matches('loading') || reviewSnapshot.matches('inspecting');
  const busy = reviewBusy || loading;
  const reviewNeedsRefresh =
    reviewSnapshot.matches('readFailed') ||
    reviewSnapshot.matches('conflict') ||
    reviewSnapshot.matches('unauthorized') ||
    reviewSnapshot.matches('forbidden');
  const changeSets = reviewSnapshot.context.changeSets;
  const coreReviews = reviewSnapshot.context.coreReviews;
  const selectedId = reviewSnapshot.context.selectedId;
  const detail = reviewSnapshot.context.detail;
  const feedback = message || reviewSnapshot.context.message;
  const confirmedFeedback = Boolean(feedback) && !message && reviewSnapshot.matches('confirmed');
  const reviewOutcomeSequence = reviewSnapshot.context.outcomeSequence;
  const sourceInspection = useRef<AbortController | null>(null);
  const cancelSourceInspection = useCallback(() => {
    sourceInspection.current?.abort();
    sourceInspection.current = null;
  }, []);
  useEffect(() => cancelSourceInspection, [cancelSourceInspection]);
  const loadedRequest = useRef(requestedChangeSetId);
  const loadedSequence = useRef(requestSequence);
  const loadedDecisions = useRef(externalDecisions);
  const projectIdRef = useRef(projectId);
  useLayoutEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);
  const notifiedApplications = useRef(new Set<string>());

  const load = useCallback(
    (requestedId?: string) => {
      cancelSourceInspection();
      setMessage('');
      setSourceQuote(null);
      reviewActor.send({ type: 'LOAD.REQUESTED', requestedId, canWrite, showCoreReviews });
    },
    [cancelSourceInspection, canWrite, reviewActor, showCoreReviews],
  );

  useEffect(() => {
    if (reviewOutcomeSequence === 0) return;
    const outcome = reviewActor.getSnapshot().context.outcome;
    if (outcome?.kind === 'confirmed') onDecided?.();
    if (outcome?.kind !== 'confirmed' || outcome.detail?.changeSet.status !== 'applied' || !outcome.detail.receipt) return;
    const applicationKey = `${projectId}:${outcome.detail.changeSet.id}`;
    if (notifiedApplications.current.has(applicationKey)) return;
    notifiedApplications.current.add(applicationKey);
    onApplied(outcome.detail.changeSet);
  }, [onApplied, onDecided, projectId, reviewActor, reviewOutcomeSequence]);

  useEffect(() => {
    if (!projectId) return;
    load(loadedRequest.current ?? undefined);
    return () => {
      cancelSourceInspection();
    };
  }, [cancelSourceInspection, load, projectId]);

  useEffect(() => {
    if (!projectId || busy || !requestedChangeSetId) return;
    if (requestedChangeSetId === loadedRequest.current && requestSequence === loadedSequence.current) return;
    loadedRequest.current = requestedChangeSetId;
    loadedSequence.current = requestSequence;
    load(requestedChangeSetId);
  }, [busy, load, projectId, requestedChangeSetId, requestSequence]);

  useEffect(() => {
    if (busy || externalDecisions === loadedDecisions.current) return;
    loadedDecisions.current = externalDecisions;
    load(selectedId || undefined);
  }, [busy, externalDecisions, load, selectedId]);

  const inspect = useCallback(
    (id: string) => {
      cancelSourceInspection();
      setSourceQuote(null);
      setMessage('');
      reviewActor.send({ type: 'SELECT.REQUESTED', id });
    },
    [cancelSourceInspection, reviewActor],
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

  const current = detail?.changeSet;
  const firstOperation = current?.operations[0];
  return (
    <section className={styles.root} aria-labelledby={`${uniqueElementId}-native-review-title`}>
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
        {Boolean(loading) && (
          <span role="status" className={styles.toolbarStatus}>
            提案を読み込んでいます。
          </span>
        )}
      </div>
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
      {Boolean(canWrite) && principal?.role === 'owner' && projectId.length > 0 && (
        <ProjectAuditPanel
          projectId={projectId}
          documentNames={documentNames}
          navigationDisabled={busy}
          labelOperation={operationTypeLabel}
          onOpenChangeSet={id => load(id)}
          {...(onOpenDocument ? { onOpenDocument } : {})}
        />
      )}
      {coreReviews.length > 0 && (
        <section className={styles.coreFeed} aria-label="Core提案の承認と適用状況">
          <div className={styles.queueHeading}>
            <h3 className={styles.queueTitle}>操作単位の提案記録</h3>
            <span className={styles.queueCount}>{coreReviews.length}件</span>
          </div>
          <p className={styles.coreFeedIntro}>
            保存済みのCore提案状態とPostgreSQL適用receiptを表示します。元の変更内容は、下の「確認待ちの提案」でブラウザー回復記録と照合して確認します。
          </p>
          <ul className={styles.coreList}>
            {coreReviews.map(item => {
              const operationCount = item.status.proposal.operations.length;
              const title = item.status.proposal.operations[0]?.message ?? '元の変更内容をこのブラウザーで確認できません';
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
                        PostgreSQL記録には承認済み操作だけがあります。元の提案内容は完全ではないため、回復記録との照合前に表示・承認できません。
                      </p>
                    )}
                    {Boolean(item.stale) && (
                      <p className={styles.coreNote} role="status">
                        基準snapshotより作品versionが進んでいます。適用時に前提条件を再確認します。
                      </p>
                    )}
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
        </section>
      )}
      {changeSets?.length === 0 && reviewSnapshot.matches('idle') && (
        <div className={styles.emptyState}>
          <span aria-hidden="true" className={styles.emptyMark}>
            —
          </span>
          <h3 className={styles.emptyTitle}>一括適用の提案はありません。</h3>
          <p className={styles.emptyText}>承認待ちや適用済みの変更が届くと、ここに表示されます。</p>
        </div>
      )}
      {changeSets !== null && changeSets.length > 0 && (
        <div className={styles.layout}>
          <aside className={styles.queue} aria-label="一括適用の提案一覧">
            <div className={styles.queueHeading}>
              <h3 className={styles.queueTitle}>提案一覧</h3>
              <span className={styles.queueCount}>{changeSets.length}件</span>
            </div>
            <ul className={`native-changeset-list ${styles.changesetList}`}>
              {changeSets.map(item => {
                const operation = item.operations[0];
                const headline = operation ? [...new Set(item.operations.map(operationLabel))].join(' / ') : '内容を確認できません';
                const target = operation ? [...new Set(item.operations.map(operationTarget))].join(' / ') : '提案payloadを確認してください';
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
          </aside>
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
              <article className={`native-changeset-card ${styles.changesetCard}`}>
                <header className={styles.detailHeader}>
                  <div>
                    <div className={styles.detailMeta}>
                      <span className={styles.reviewState({ status: current.status, context: 'detail' })}>
                        {statusLabel(current.status)}
                      </span>
                    </div>
                    <h3 className={styles.detailTitle}>{firstOperation ? operationLabel(firstOperation) : '提案内容を確認できません'}</h3>
                    {firstOperation != null && <p className={styles.target}>{operationTarget(firstOperation)}</p>}
                  </div>
                  <div className={styles.created}>
                    <span className={styles.createdLabel}>作成</span>
                    <time className={styles.createdTime} dateTime={current.createdAt}>
                      {formatDateTime(current.createdAt)}
                    </time>
                  </div>
                </header>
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
                    <section className={styles.operation} key={operationIdentity(operation)}>
                      <div className={styles.operationHeading}>
                        <span className={styles.operationNumber}>{index + 1}</span>
                        <div>
                          <h5 className={styles.operationTitle}>{operationLabel(operation)}</h5>
                          <p className={styles.operationSubject}>{operationTarget(operation)}</p>
                        </div>
                      </div>
                      <OperationDiff projectId={projectId} operation={operation} operations={current.operations} />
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
                            Preview snapshot: <code>{operation.command.projectVersion}</code> · Digest:{' '}
                            <code>{operation.command.previewDigest}</code>
                          </p>
                          <p className={styles.mergeText}>
                            実際の書き込み対象: 別名 {mergeWriteCount(current, 'knowledge_alias')} 件 · 関係{' '}
                            {mergeWriteCount(current, 'knowledge_relation')} 件 · 根拠リンク {mergeWriteCount(current, 'mention_link')} 件 ·
                            命題 {mergeWriteCount(current, 'assertion')} 件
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
                                    void onOpenSource(operation.command, sourceQuote.quote).catch(error => setMessage(errorText(error)))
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
                <details className={styles.technicalDetails}>
                  <summary className={styles.summary()}>read set・write set・作成元を確認</summary>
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
                    <ReviewText label="receiptの詳細JSON">{JSON.stringify(detail.receipt, null, 2)}</ReviewText>
                  </section>
                )}
                {current.status === 'applied' && !detail?.receipt && (
                  <p className={styles.notice({ tone: 'error' })} role="status">
                    適用済みの状態を確認しましたが、receiptを取得できませんでした。最新状態を再確認してください。
                  </p>
                )}
                <ChangeSetDecision
                  status={current.status}
                  canWrite={canWrite}
                  busy={busy}
                  needsRefresh={reviewNeedsRefresh}
                  onAction={action => void updateAfterAction(current.id, action)}
                />
              </article>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
