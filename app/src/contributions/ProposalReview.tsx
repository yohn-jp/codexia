import type { ChangeOperation, ProposalStatus } from '@codexia/contracts';
import { useState } from 'react';
import { api } from '../api';
import { type BrowserJournal, type JournalEntry, type JournalProposal, proposalOperationEntry, stableJson } from '../storage/journal';
import { Button } from '../ui/Button';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './ProposalReview.css';

function operationKey(operation: ChangeOperation): string {
  return operation.id + '\u0000' + operation.generation;
}

function applicationFor(status: ProposalStatus | undefined, operation: ChangeOperation) {
  return status?.applications.find(receipt => receipt.operationId === operation.id && receipt.generation === operation.generation);
}

function effectLabel(effect: ChangeOperation['effect']): string {
  return {
    manuscript: '原稿',
    structure: '作品構成',
    metadata: '作品情報',
    settings: '設定',
    migration: '移行',
  }[effect];
}

function proposalSourceLabel(source: JournalProposal['proposal']['source']): string {
  if (source === 'author') return '作者の提案';
  if (source === 'module') return 'モジュールの提案';
  return '外部ツールの提案';
}

function beforeFileSummary(operation: ChangeOperation, path: string): string {
  const read = operation.reads.find(item => item.path === path);
  if (!read) return '変更前を示すread setがありません。';
  if (read.revision === null) return '基準snapshotに存在しない新規ファイルです。';
  return '変更前の本文は提案に含まれていません（基準revision: ' + read.revision + '）。現在の本文を変更前として表示しません。';
}

function fileChangeLabel(operation: ChangeOperation, path: string, content: string | null): string {
  if (content === null) return '削除';
  const read = operation.reads.find(item => item.path === path);
  if (read?.revision === null) return '新規作成';
  return read ? '更新' : '変更前不明';
}

function dateLabel(value: number): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? '日時を確認できません' : parsed.toLocaleString('ja-JP');
}

function PreviewRegion({
  label,
  children,
  placement = 'block',
}: {
  label: string;
  children: string;
  placement?: 'block' | 'definition';
}) {
  const rows = Math.min(12, children.split('\n').length);
  return <textarea aria-label={label} className={styles.preview({ placement })} readOnly rows={rows} value={children} />;
}

export function ProposalReview({
  projectId,
  authorScope,
  journal,
  proposals,
  canWrite = true,
  onChange,
  onStatus,
}: {
  projectId: string;
  authorScope: string;
  journal: BrowserJournal;
  proposals: JournalProposal[];
  canWrite?: boolean;
  onChange: () => void;
  onStatus: (message: string, kind?: 'normal' | 'error' | 'success') => void;
}) {
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');

  async function approve(record: JournalProposal): Promise<void> {
    if (!canWrite || busyId || record.authorScope !== authorScope) return;
    setBusyId(record.proposal.id);
    setError('');
    try {
      const pending = await journal.getProject(projectId, authorScope);
      let status = record.status;
      if (status?.payloadComplete === false) {
        if (
          !hasCompleteOriginal(
            record.proposal.operations.map(operation => operation.id),
            status.operationIds,
          )
        ) {
          throw new Error(
            'PostgreSQLの提案記録には承認済み操作だけがあり、未承認の元提案はこのブラウザー回復記録にありません。未承認分を復元できません。',
          );
        }
        const restored = await api.propose(projectId, record.proposal);
        if (stableJson(restored) !== stableJson(record.proposal)) {
          throw new Error('PostgreSQLに保存された元の提案がブラウザー回復記録と一致しません。');
        }
        const latest = (await api.proposalStatuses(projectId)).proposals.find(item => item.proposal.id === record.proposal.id);
        if (!latest || latest.payloadComplete === false || stableJson(latest.proposal) !== stableJson(record.proposal)) {
          throw new Error('元の提案をPostgreSQLに復元できませんでした。提案はブラウザー回復記録に保持しています。');
        }
        await journal.putProposal(projectId, authorScope, record.proposal, latest);
        status = latest;
      }
      const published = new Set(status?.appliedOperationIds ?? []);
      const alreadyApproved = new Set(status?.approvedOperationIds ?? []);
      const entries: JournalEntry[] = [];
      const needsApproval: string[] = [];
      for (const operation of record.proposal.operations) {
        if (published.has(operation.id) || applicationFor(status, operation)) continue;
        const current = pending.find(entry => entry.operation.id === operation.id && entry.operation.generation === operation.generation);
        const entry = current ?? proposalOperationEntry(projectId, authorScope, record.proposal, operation);
        // Persist the exact operation and author scope before either approval or applicationing.
        await journal.put(entry);
        const authorized = await journal.updateState(
          {
            ...entry,
            proposalId: record.proposal.id,
            authorizedAt: entry.authorizedAt ?? Date.now(),
          },
          'applying',
        );
        entries.push(authorized);
        if (!alreadyApproved.has(operation.id)) needsApproval.push(operation.id);
      }
      if (entries.length === 0) {
        onStatus('この提案の操作はすでに PostgreSQL Revision 済みです。保存結果は確認済みです。', 'normal');
        onChange();
        return;
      }
      if (needsApproval.length > 0) {
        await api.approve(projectId, {
          proposalId: record.proposal.id,
          operationIds: needsApproval,
          authorScope,
        });
      }
      for (const entry of entries) {
        const receipt = await api.apply(projectId, entry.operation);
        await journal.updateState(entry, 'applied', receipt);
      }
      onStatus('確認した操作をPostgreSQL Revision に保存しました。保存結果を確認しました。', 'success');
      onChange();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '提案を処理できませんでした。';
      setError(message);
      onStatus('提案はブラウザー回復記録に保持されています。' + message, 'error');
      onChange();
    } finally {
      setBusyId('');
    }
  }

  async function dismiss(record: JournalProposal): Promise<void> {
    if (
      busyId ||
      record.authorScope !== authorScope ||
      !window.confirm('この提案をこのブラウザーの一覧から隠しますか？PostgreSQL上の提案は保持され、却下されません。')
    )
      return;
    setBusyId(record.proposal.id);
    setError('');
    try {
      const status = record.status;
      if ((status?.approvedOperationIds.length ?? 0) > 0 || (status?.applications.length ?? 0) > 0) {
        throw new Error('承認済みまたは PostgreSQL Revision 済みの提案は一覧から隠せません。');
      }
      const pending = await journal.getProject(projectId, authorScope);
      const authorized = record.proposal.operations.some(operation =>
        pending.some(
          entry => entry.operation.id === operation.id && entry.operation.generation === operation.generation && entry.state !== 'draft',
        ),
      );
      if (authorized) throw new Error('承認処理が始まった提案は一覧から隠せません。');
      await journal.dismissProposal(projectId, authorScope, record.proposal.id);
      onStatus('提案をこのブラウザーの一覧から隠しました。PostgreSQL上の提案記録は保持しています（却下ではありません）。', 'success');
      onChange();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提案を隠せませんでした。');
    } finally {
      setBusyId('');
    }
  }

  if (proposals.length === 0) return null;
  return (
    <section className={`proposal-review ${styles.review}`} aria-labelledby="proposal-review-title">
      <header className={styles.masthead}>
        <div>
          <h2 id="proposal-review-title" className={styles.mastheadTitle}>
            確認待ちの提案
          </h2>
          <p className={styles.mastheadNote}>提案元、変更対象、根拠、状態を確認してから処理します。承認操作は適用まで続けて行います。</p>
        </div>
        <p className={styles.reviewCount}>{proposals.length}件</p>
      </header>
      <p className={styles.authorityNote}>
        作者承認後、既存のAPIが各操作をPostgreSQL
        Revisionへ適用します。この提案経路にはサーバー側の却下APIがありません。「このブラウザーの一覧から隠す」は却下ではなく、PostgreSQL上の提案を保持します。
      </p>
      {error && (
        <StatusMessage tone="error" className={styles.notice} data-kind="error" role="alert">
          {error}
        </StatusMessage>
      )}
      <ul className={styles.proposalList}>
        {proposals.map(record => {
          const status = record.status;
          const published = new Set(status?.appliedOperationIds ?? []);
          const pendingOperations = record.proposal.operations.filter(
            operation => !published.has(operation.id) && !applicationFor(status, operation),
          );
          const fullOriginalAvailable =
            status?.payloadComplete !== false ||
            hasCompleteOriginal(
              record.proposal.operations.map(operation => operation.id),
              status.operationIds,
            );
          const unacceptedPayloadMissing = status?.payloadComplete === false && !fullOriginalAvailable;
          const needsApproval = pendingOperations.some(operation => !status?.approvedOperationIds.includes(operation.id));
          const approvedPendingCount = pendingOperations.filter(operation => status?.approvedOperationIds.includes(operation.id)).length;
          const completed = pendingOperations.length === 0 && !unacceptedPayloadMissing;
          const stateLabel = unacceptedPayloadMissing
            ? '未承認内容を確認できません'
            : completed
              ? 'PostgreSQL Revision済み'
              : needsApproval && approvedPendingCount > 0
                ? '一部承認済み'
                : needsApproval
                  ? '承認待ち'
                  : '承認済み・PostgreSQL Revision待ち';
          const stateTone = unacceptedPayloadMissing || status?.stale ? 'attention' : completed ? 'complete' : 'pending';
          return (
            <li key={record.proposal.id} className={styles.proposalItem}>
              <article className={`module-proposal-card ${styles.card}`}>
                <header className={styles.cardHeading}>
                  <div>
                    <h3 className={styles.cardTitle}>{record.proposal.operations[0]?.message || '変更内容を確認できません'}</h3>
                    <p className={styles.origin}>{proposalSourceLabel(record.proposal.source)}</p>
                  </div>
                  <time className={styles.cardTime} dateTime={new Date(record.createdAt).toISOString()}>
                    {dateLabel(record.createdAt)}
                  </time>
                </header>
                <div className={styles.cardSummary}>
                  <span className={styles.state({ tone: stateTone })}>{stateLabel}</span>
                  <span className={styles.summaryItem}>{record.proposal.operations.length}件の操作</span>
                  <span className={styles.summaryItem}>適用先: PostgreSQL Revision</span>
                </div>
                {status?.stale && (
                  <StatusMessage
                    tone="error"
                    className={`${styles.notice} ${styles.warning}`}
                    data-kind="error"
                    role="status"
                  >
                    提案の基準snapshotが現在の状態より古い可能性があります。適用前にPostgreSQLがread setとrevisionを再確認します。
                  </StatusMessage>
                )}
                {unacceptedPayloadMissing ? (
                  <StatusMessage
                    tone="error"
                    className={`${styles.notice} ${styles.warning}`}
                    data-kind="error"
                    role="alert"
                  >
                    PostgreSQL側の提案記録に未承認操作がなく、完全な元提案をブラウザー回復記録から確認できません。未承認分は表示・承認できません。
                  </StatusMessage>
                ) : status?.payloadComplete === false ? (
                  <StatusMessage
                    tone="error"
                    className={`${styles.notice} ${styles.warning}`}
                    data-kind="error"
                    role="status"
                  >
                    PostgreSQL側の記録には承認済み操作だけがあります。承認前にブラウザー回復記録の完全な提案を照合します。
                  </StatusMessage>
                ) : null}
                <div className={styles.operations}>
                  {record.proposal.operations.map((operation, operationIndex) => {
                    const isPublished = published.has(operation.id);
                    const receipt = applicationFor(status, operation);
                    const isApproved = status?.approvedOperationIds.includes(operation.id) ?? false;
                    const operationState = isPublished
                      ? 'PostgreSQL 保存済み'
                      : receipt
                        ? 'PostgreSQL Revision 済み · ' + receipt.projectVersion
                        : isApproved
                          ? '作者承認済み · PostgreSQL Revision 待ち'
                          : '承認待ち';
                    return (
                      <section className={styles.operation} key={operationKey(operation)}>
                        <div className={styles.operationHeading}>
                          <span className={styles.operationNumber}>{operationIndex + 1}</span>
                          <div>
                            <h4 className={styles.operationTitle}>{operation.message || '操作内容を確認できません'}</h4>
                            <p className={styles.operationMeta}>
                              {effectLabel(operation.effect)} · {operation.writes.length}件のファイル変更
                            </p>
                          </div>
                          <span className={styles.operationState}>{operationState}</span>
                        </div>
                        <ul className={styles.changeList}>
                          {operation.writes.map(write => (
                            <li className={styles.changeEntry} key={write.path}>
                              <div className={styles.changeHeading}>
                                <span className={styles.changeKind({ kind: write.content === null ? 'delete' : 'write' })}>
                                  {fileChangeLabel(operation, write.path, write.content)}
                                </span>
                                <code className={styles.changePath}>{write.path}</code>
                              </div>
                              <div className={styles.changeBefore}>
                                <span className={styles.changeBeforeLabel}>変更前</span>
                                <p className={styles.changeBeforeText}>{beforeFileSummary(operation, write.path)}</p>
                              </div>
                              {write.content === null ? (
                                <p className={styles.changeDeleted}>
                                  <strong>変更後:</strong> ファイルを削除
                                </p>
                              ) : (
                                <details className={styles.changeAfter}>
                                  <summary className={styles.disclosureSummary}>変更後の内容を読む</summary>
                                  {write.encoding === 'base64' ? (
                                    <p>バイナリ内容を含みます。本文をテキストとして表示できません。</p>
                                  ) : (
                                    <PreviewRegion label={`${write.path}の変更後の内容`}>{write.content}</PreviewRegion>
                                  )}
                                </details>
                              )}
                            </li>
                          ))}
                        </ul>
                        <details className={styles.sectionBorder}>
                          <summary className={styles.disclosureSummary}>operation、snapshot、読み取り前提を確認</summary>
                          <dl className={styles.definitionList}>
                            <div className={styles.definitionRow}>
                              <dt className={styles.definitionTerm}>Operation ID</dt>
                              <dd className={styles.definitionValue}>
                                <code className={styles.code}>{operation.id}</code>
                              </dd>
                            </div>
                            <div className={styles.definitionRow}>
                              <dt className={styles.definitionTerm}>Generation</dt>
                              <dd className={styles.definitionValue}>{operation.generation}</dd>
                            </div>
                            <div className={styles.definitionRow}>
                              <dt className={styles.definitionTerm}>Base project version</dt>
                              <dd className={styles.definitionValue}>{operation.baseProjectVersion}</dd>
                            </div>
                            <div className={styles.definitionRow}>
                              <dt className={styles.definitionTerm}>Read set</dt>
                              <dd className={styles.definitionValue}>
                                <PreviewRegion label="Read setのJSON" placement="definition">
                                  {JSON.stringify(operation.reads, null, 2)}
                                </PreviewRegion>
                              </dd>
                            </div>
                            {operation.readScopes?.length ? (
                              <div className={styles.definitionRow}>
                                <dt className={styles.definitionTerm}>Read scopes</dt>
                                <dd className={styles.definitionValue}>
                                  <PreviewRegion label="Read scopesのJSON" placement="definition">
                                    {JSON.stringify(operation.readScopes, null, 2)}
                                  </PreviewRegion>
                                </dd>
                              </div>
                            ) : null}
                          </dl>
                        </details>
                      </section>
                    );
                  })}
                </div>
                {record.proposal.evidence?.length ? (
                  <details className={styles.sectionBorder}>
                    <summary className={styles.disclosureSummary}>根拠を確認 · {record.proposal.evidence.length}件</summary>
                    <ul className={styles.evidenceList}>
                      {record.proposal.evidence.map(evidence => (
                        <li key={evidence.id} className={styles.evidenceItem}>
                          <p className={styles.evidenceTitle}>
                            <strong>{evidence.kind}</strong> · {evidence.module}
                          </p>
                          <ul className={styles.evidencePathList}>
                            {evidence.paths.map(path => (
                              <li key={path.path} className={styles.evidencePath}>
                                <code className={styles.code}>{path.path}</code>
                                <span>revision: {path.revision ?? '新規'}</span>
                              </li>
                            ))}
                          </ul>
                          <details>
                            <summary className={styles.disclosureSummary}>根拠の詳細データ</summary>
                            <PreviewRegion label={`${evidence.kind}の根拠詳細JSON`}>
                              {JSON.stringify(evidence.details, null, 2)}
                            </PreviewRegion>
                          </details>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : (
                  <p className={styles.noEvidence}>根拠はこの提案に含まれていません。</p>
                )}
                <details className={styles.technical}>
                  <summary className={styles.disclosureSummary}>提案ID・作者scope・snapshotを確認</summary>
                  <dl className={styles.definitionList}>
                    <div className={styles.definitionRow}>
                      <dt className={styles.definitionTerm}>Proposal ID</dt>
                      <dd className={styles.definitionValue}>
                        <code className={styles.code}>{record.proposal.id}</code>
                      </dd>
                    </div>
                    <div className={styles.definitionRow}>
                      <dt className={styles.definitionTerm}>Source</dt>
                      <dd className={styles.definitionValue}>{record.proposal.source}</dd>
                    </div>
                    <div className={styles.definitionRow}>
                      <dt className={styles.definitionTerm}>Author scope</dt>
                      <dd className={styles.definitionValue}>
                        <code className={styles.code}>{record.authorScope ?? '未割り当て'}</code>
                      </dd>
                    </div>
                    <div className={styles.definitionRow}>
                      <dt className={styles.definitionTerm}>Snapshot</dt>
                      <dd className={styles.definitionValue}>
                        <code className={styles.code}>{JSON.stringify(record.proposal.snapshot)}</code>
                      </dd>
                    </div>
                    <div className={styles.definitionRow}>
                      <dt className={styles.definitionTerm}>Original digest</dt>
                      <dd className={styles.definitionValue}>
                        <code className={styles.code}>{status?.originalDigest ?? '記録なし'}</code>
                      </dd>
                    </div>
                  </dl>
                </details>
                <div className={styles.actionNote}>
                  <strong className={styles.actionNoteTitle}>承認とPostgreSQL適用</strong>
                  <p className={styles.actionNoteText}>
                    この操作は未承認の全操作を作者承認し、その後、同じproposal ID・operation
                    ID・generationの結果をPostgreSQLへ適用してreceiptを確認します。承認だけで画面を成功状態にはしません。
                  </p>
                </div>
                <div className={styles.actions}>
                  <Button
                    type="button"
                    onClick={() => void approve(record)}
                    disabled={!canWrite || Boolean(busyId) || completed || unacceptedPayloadMissing}
                  >
                    {!canWrite
                      ? '閲覧専用'
                      : busyId === record.proposal.id
                        ? '承認内容を保存中…'
                        : unacceptedPayloadMissing
                          ? '未承認分を回復できません'
                          : completed
                            ? 'PostgreSQL Revision 完了'
                            : needsApproval
                              ? status?.payloadComplete === false
                                ? '元の提案を照合して承認'
                                : '承認して PostgreSQL Revision'
                              : '承認済みを PostgreSQL Revision'}
                  </Button>
                  <Button
                    type="button"
                    tone="quiet"
                    data-ux-control="REV-02.B"
                    onClick={() => void dismiss(record)}
                    disabled={
                      Boolean(busyId) ||
                      unacceptedPayloadMissing ||
                      (status?.approvedOperationIds.length ?? 0) > 0 ||
                      (status?.applications.length ?? 0) > 0
                    }
                  >
                    このブラウザーの一覧から隠す
                  </Button>
                </div>
              </article>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A partial receipt must explicitly identify every original operation. */
function hasCompleteOriginal(localIds: readonly string[], originalIds: readonly string[] | undefined): boolean {
  return Boolean(
    originalIds &&
      originalIds.length === localIds.length &&
      new Set(originalIds).size === originalIds.length &&
      new Set(localIds).size === localIds.length &&
      localIds.every((id, index) => originalIds[index] === id),
  );
}
