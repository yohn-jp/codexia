import { VOCABULARY_MODULE } from '@codexia/contracts/vocabulary';
import {
  type ChangeSet,
  type ChangeSetOperation,
  PersistenceError,
  replayDocumentTextChanges,
  type SaveEvidenceAnchorCommand,
} from '@codexia/persistence-contracts';
import { useActorRef, useSelector } from '@xstate/react';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type AuthorReviewFeedItem, api } from '../api';
import { ApiError, isVersionConflict } from '../api-error';
import { useSessionPrincipal } from '../session-access';
import { Button } from '../ui/Button';
import { formatDateTime } from '../ui/date-time';
import { StatusMessage } from '../ui/StatusMessage';
import { assertionModalityLabel, knowledgeStatusLabel, knowledgeTypeLabel, perspectiveLabel } from './knowledge-status-label';
import { persistenceLabels } from './labels';
import * as styles from './NativeChangeSetReview.css';
import { createNativeReviewMachine } from './native-review-machine';
import { ProjectAuditPanel } from './ProjectAuditPanel';

function errorText(error: unknown): string {
  if (error instanceof ApiError && isVersionConflict(error))
    return `提案の状態または前提条件が更新されています。最新状態を再確認してください。${error.message ? ` ${error.message}` : ''}`;
  if (error instanceof ApiError && error.status === 401) return '認証を確認できません。再ログインしてから状態を再確認してください。';
  return error instanceof Error ? error.message : 'ChangeSetの処理結果を確認できませんでした。';
}

function sourceProjectVersion(changeSet: ChangeSet): string {
  const value = changeSet.provenance.details.projectVersion;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '記録なし';
}

function changeActor(changeSet: ChangeSet): string {
  const { actorId, details } = changeSet.provenance;
  if (details.origin === 'external-agent') {
    const clientId = details.clientId;
    return typeof clientId === 'string' ? `外部AI: ${clientId}` : '外部AI（クライアント未記録）';
  }
  if (actorId === changeSet.authorId) return `作者: ${actorId}`;
  return actorId ? `記録された主体: ${actorId}` : '主体未記録';
}

function operationIdentity(operation: ChangeSetOperation): string {
  return JSON.stringify([operation.type, operation.command]);
}

function statusLabel(status: ChangeSet['status']): string {
  return { proposed: '提案', approved: '承認済み・未適用', applied: '適用済み', rejected: '却下' }[status];
}

function coreProposalStateLabel(state: Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }>['state']): string {
  return { proposed: '承認待ち', partially_approved: '一部承認済み', approved: '承認済み・適用待ち', applied: '適用済み' }[state];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergePlanName(plan: Record<string, unknown>, key: 'source' | 'target'): string {
  const value = plan[key];
  return isRecord(value) && typeof value.name === 'string' ? value.name : 'Knowledge node';
}

function mergePlanConflicts(plan: Record<string, unknown>): string[] {
  return Array.isArray(plan.conflicts) ? plan.conflicts.filter((item): item is string => typeof item === 'string') : [];
}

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

type ReviewField = { label: string; value: unknown };

type OperationDescriptor<O extends ChangeSetOperation> = {
  label: string;
  target(operation: O): string;
  fields(operation: O): ReviewField[];
};

/** The author reviews the words of a vocabulary proposal, not its stored form. */
function vocabularyFields(value: unknown): { label: string; value: unknown }[] {
  const entry = value as { removed?: boolean; expression?: string; rating?: string; memo?: string; source?: unknown };
  if (entry.removed) return [{ label: '語彙庫', value: 'この表現を解除' }];
  return [
    { label: '表現', value: entry.expression },
    ...(entry.rating ? [{ label: '評価', value: entry.rating === 'like' ? '好き' : '避けたい' }] : []),
    ...(entry.memo ? [{ label: 'メモ', value: entry.memo }] : []),
    { label: '出典', value: entry.source ? '原稿の版と範囲あり' : 'なし' },
  ];
}

const operationDescriptors: { [T in ChangeSetOperation['type']]: OperationDescriptor<Extract<ChangeSetOperation, { type: T }>> } = {
  'document.update': {
    label: '文書の情報を更新',
    target: operation => operation.command.documentId,
    fields: operation => {
      return [
        ...(operation.command.title !== undefined ? [{ label: '文書名', value: operation.command.title }] : []),
        ...(operation.command.parentId !== undefined ? [{ label: '親文書', value: operation.command.parentId ?? 'なし' }] : []),
        ...(operation.command.orderKey !== undefined ? [{ label: '並び順', value: operation.command.orderKey }] : []),
      ];
    },
  },
  'document.delete': {
    label: persistenceLabels.deleteDocument,
    target: operation => operation.command.documentId,
    fields: operation => [{ label: '文書ID', value: operation.command.documentId }],
  },
  'module.record.save': {
    label: 'モジュール記録を更新',
    target: operation => `${operation.command.moduleId} · ${operation.command.key}`,
    fields: operation => {
      if (operation.command.moduleId === VOCABULARY_MODULE) return vocabularyFields(operation.command.value);
      return [
        { label: 'モジュール', value: operation.command.moduleId },
        { label: '記録キー', value: operation.command.key },
        { label: '変更後の値', value: operation.command.value },
      ];
    },
  },
  'document.create': {
    label: '文書を作成',
    target: operation => operation.command.title,
    fields: operation => {
      return [
        { label: '文書名', value: operation.command.title },
        { label: '文書種別', value: operation.command.kind },
        { label: '親文書', value: operation.command.parentId ?? 'なし' },
      ];
    },
  },
  'document.save': {
    label: '原稿を変更',
    target: operation => operation.command.documentId,
    fields: operation => {
      return [
        { label: '変更箇所', value: `${operation.command.changes.length}件` },
        { label: '基準Revision', value: operation.command.baseRevisionId },
      ];
    },
  },
  'document.restore': {
    label: '原稿Revisionを復元',
    target: operation => operation.command.documentId,
    fields: operation => {
      return [
        { label: '現在の基準Revision', value: operation.command.baseRevisionId },
        { label: '復元元Revision', value: operation.command.sourceRevisionId },
      ];
    },
  },
  'knowledge.node.save': {
    label: '知識を更新',
    target: operation => operation.command.name || operation.command.id,
    fields: operation => {
      return [
        { label: '名前', value: operation.command.name },
        { label: '種類', value: knowledgeTypeLabel(operation.command.type) },
        { label: '状態', value: knowledgeStatusLabel(operation.command.status) },
        { label: '属性', value: operation.command.attributes },
      ];
    },
  },
  'knowledge.alias.save': {
    label: '別名を登録',
    target: operation => operation.command.surface || operation.command.nodeId,
    fields: operation => {
      return [
        { label: '別名', value: operation.command.surface },
        { label: '対象の知識ID', value: operation.command.nodeId },
        { label: '適用範囲', value: operation.command.scope ?? '指定なし' },
        { label: '状態', value: knowledgeStatusLabel(operation.command.status) },
      ];
    },
  },
  'knowledge.relation.save': {
    label: '関係を登録',
    target: operation => `${operation.command.sourceId} → ${operation.command.targetId}`,
    fields: operation => {
      return [
        { label: '関係元', value: operation.command.sourceId },
        { label: '関係先', value: operation.command.targetId },
        { label: '関係の種類', value: operation.command.type },
        { label: '状態', value: knowledgeStatusLabel(operation.command.status) },
        { label: '有効範囲', value: operation.command.validity },
      ];
    },
  },
  'evidence.anchor.save': {
    label: '引用根拠を登録',
    target: operation => `原稿 ${operation.command.documentId}`,
    fields: operation => {
      return [
        { label: '文書ID', value: operation.command.documentId },
        { label: 'Revision', value: operation.command.revisionId },
        { label: '引用範囲', value: `${operation.command.fromUtf16}–${operation.command.toUtf16}` },
        { label: '状態', value: knowledgeStatusLabel(operation.command.status) },
      ];
    },
  },
  'evidence.mention.save': {
    label: '根拠と知識を結ぶ',
    target: operation => `知識 ${operation.command.nodeId}`,
    fields: operation => {
      return [
        { label: '根拠ID', value: operation.command.evidenceId },
        { label: '知識ID', value: operation.command.nodeId },
        { label: '抽出元', value: operation.command.source },
        { label: '確度', value: operation.command.confidence },
        { label: '状態', value: knowledgeStatusLabel(operation.command.status) },
      ];
    },
  },
  'evidence.assertion.save': {
    label: '命題を更新',
    target: operation => operation.command.id,
    fields: operation => {
      return [
        { label: '命題', value: operation.command.proposition },
        {
          label: '種別',
          value: assertionModalityLabel(operation.command.modality),
        },
        { label: '確度', value: operation.command.confidence },
        { label: '視点', value: perspectiveLabel(operation.command.perspective) },
        { label: '物語上の時間', value: operation.command.narrativeTime },
        { label: '状態', value: knowledgeStatusLabel(operation.command.status) },
      ];
    },
  },
  'story.artifact.save': {
    label: '人物・設定の記録',
    target: operation => operation.command.path,
    fields: operation => [{ label: '変更後', value: operation.command.content ?? '削除' }],
  },
  'module.artifact.save': {
    label: 'モジュールの資料',
    target: operation => operation.command.path,
    fields: operation => [{ label: '変更後', value: operation.command.content ?? '削除' }],
  },
  'story.hierarchy.save': {
    label: '目次の設定',
    target: operation => operation.command.documentId,
    fields: operation => [{ label: '変更後', value: JSON.stringify(operation.command.metadata, null, 2) }],
  },
  'evidence.assertion.link': {
    label: '命題と根拠を結ぶ',
    target: operation => operation.command.assertionId,
    fields: operation => {
      return [
        { label: '命題ID', value: operation.command.assertionId },
        { label: '根拠ID', value: operation.command.evidenceId },
        { label: '根拠の役割', value: operation.command.role },
      ];
    },
  },
  'evidence.fact-review.save': {
    label: '根拠への判断を記録',
    target: operation => operation.command.assertionId,
    fields: operation =>
      operation.command.reviews.map(review => ({
        label: review.evidenceId,
        value: { revise: '要修正', checked: '確認済み', keep: '維持' }[review.decision],
      })),
  },
  'knowledge.merge': {
    label: '知識を統合',
    target: operation => `${mergePlanName(operation.command.plan, 'source')} → ${mergePlanName(operation.command.plan, 'target')}`,
    fields: operation => {
      return [
        { label: '統合元', value: mergePlanName(operation.command.plan, 'source') },
        { label: '統合先', value: mergePlanName(operation.command.plan, 'target') },
        { label: 'Preview snapshot', value: operation.command.projectVersion },
        { label: 'Preview digest', value: operation.command.previewDigest },
      ];
    },
  },
};

function operationDescriptor(operation: ChangeSetOperation): OperationDescriptor<ChangeSetOperation> | undefined {
  // 永続化済みpayloadは未知の種別を含みうるため、型の網羅に加えて実行時にも未対応を許容する。
  return (operationDescriptors as Record<string, OperationDescriptor<ChangeSetOperation> | undefined>)[operation.type];
}

function operationLabel(operation: ChangeSetOperation): string {
  return operationDescriptor(operation)?.label ?? '未対応の操作';
}

function operationTarget(operation: ChangeSetOperation): string {
  return operationDescriptor(operation)?.target(operation) ?? '対象を確認できません';
}

function operationFields(operation: ChangeSetOperation, operations: readonly ChangeSetOperation[] = []): ReviewField[] {
  const fields = operationDescriptor(operation)?.fields(operation) ?? [];
  if (operation.type !== 'document.create' || !operation.command.parentId) return fields;
  const parent = operations.find(
    candidate => candidate.type === 'document.create' && candidate.command.documentId === operation.command.parentId,
  );
  return parent?.type === 'document.create'
    ? fields.map(field => (field.label === '親文書' ? { ...field, value: parent.command.title } : field))
    : fields;
}

function versionValue(operation: ChangeSetOperation): number | null | undefined {
  const command = operation.command as unknown as { expectedVersion?: unknown };
  return command.expectedVersion === null || typeof command.expectedVersion === 'number' ? command.expectedVersion : undefined;
}

function beforeSummary(operation: ChangeSetOperation): string {
  if (operation.type === 'document.create') return '新規文書';
  const version = versionValue(operation);
  if (version === null) return '新規登録';
  if (typeof version === 'number') return `変更前の値は提案に含まれていません（version ${version}）`;
  if (operation.type === 'document.save') return '基準Revisionの本文を取得して照合します';
  if (operation.type === 'document.restore') return '基準Revisionの本文を取得して照合します';
  return '変更前を確認できません';
}

function readableValue(value: unknown): string {
  if (value === null) return '未設定';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '値を表示できません';
  }
}

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function loadVerifiedRevision(projectId: string, documentId: string, revisionId: string, signal: AbortSignal, mismatch: string) {
  const { revision } = await api.persistenceDocument(projectId, documentId, signal, revisionId);
  if (!revision || revision.id !== revisionId || revision.projectId !== projectId || revision.documentId !== documentId)
    throw new Error(mismatch);
  return revision;
}

function DocumentBodyReview({ projectId, operation }: { projectId: string; operation: ChangeSetOperation }) {
  const [result, setResult] = useState<{ before: string; after: string } | { error: string } | null>(null);
  useEffect(() => {
    if (operation.type !== 'document.save' && operation.type !== 'document.restore') return;
    const controller = new AbortController();
    setResult(null);
    const load = async () => {
      try {
        if (operation.type === 'document.save') {
          const command = operation.command;
          const revision = await loadVerifiedRevision(
            projectId,
            command.documentId,
            command.baseRevisionId,
            controller.signal,
            '基準Revisionの識別子を照合できません。',
          );
          const after = replayDocumentTextChanges(revision.markdown, command.changes);
          if ((await sha256(after)) !== command.resultingSha256) throw new Error('変更後本文のハッシュが提案と一致しません。');
          if (!controller.signal.aborted) setResult({ before: revision.markdown, after });
        } else {
          const command = operation.command;
          const mismatch = '復元元または基準Revisionの識別子を照合できません。';
          const [base, source] = await Promise.all([
            loadVerifiedRevision(projectId, command.documentId, command.baseRevisionId, controller.signal, mismatch),
            loadVerifiedRevision(projectId, command.documentId, command.sourceRevisionId, controller.signal, mismatch),
          ]);
          if (!controller.signal.aborted) setResult({ before: base.markdown, after: source.markdown });
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        const error =
          cause instanceof PersistenceError && cause.code === 'validation'
            ? '変更範囲を基準Revisionに照合できません。'
            : cause instanceof Error
              ? cause.message
              : 'Revisionを確認できません。';
        setResult({ error });
      }
    };
    void load();
    return () => controller.abort();
  }, [projectId, operation]);

  if (operation.type === 'document.create') {
    return (
      <details className={styles.bodyCopy}>
        <summary className={styles.summary()}>作成される本文を確認</summary>
        <ReviewText label="作成される本文">{operation.command.markdown}</ReviewText>
      </details>
    );
  }
  if (operation.type === 'document.save') {
    if (result && 'error' in result) return <p className={styles.notice({ tone: 'error' })}>変更前を確認できません。{result.error}</p>;
    if (!result) return <p className={styles.notice({ tone: 'pending' })}>基準Revisionを照合しています。</p>;
    return (
      <section className={styles.diffList} aria-label="検証済み原稿差分">
        {operation.command.changes.map((change, index) => (
          <div className={styles.diffRow} key={JSON.stringify([change.fromUtf16, change.toUtf16, change.insert])}>
            <div className={styles.diffCell}>
              <h5 className={styles.diffRowLabel}>変更前</h5>
              <ReviewText label={`変更前の本文、変更箇所${index + 1}`} variant="diffRow">
                {result.before.slice(change.fromUtf16, change.toUtf16) || '（この位置に本文はありません）'}
              </ReviewText>
            </div>
            <div className={styles.diffCell}>
              <h5 className={styles.diffRowLabel}>変更後</h5>
              <ReviewText label={`変更後の本文、変更箇所${index + 1}`} variant="diffRow">
                {change.insert || '（この範囲を削除）'}
              </ReviewText>
            </div>
          </div>
        ))}
      </section>
    );
  }
  if (operation.type === 'document.restore') {
    if (result && 'error' in result)
      return <p className={styles.notice({ tone: 'error' })}>復元する本文を確認できません。{result.error}</p>;
    if (!result) return <p className={styles.notice({ tone: 'pending' })}>基準と復元元のRevisionを照合しています。</p>;
    return (
      <div className={`${styles.diffRow} ${styles.revisionBodies}`}>
        <details className={styles.diffCell}>
          <summary className={styles.summary({ density: 'revision' })}>変更前の本文</summary>
          <ReviewText label="復元前の本文" variant="diffRow">
            {result.before}
          </ReviewText>
        </details>
        <details className={styles.diffCell}>
          <summary className={styles.summary({ density: 'revision' })}>復元後の本文</summary>
          <ReviewText label="復元後の本文" variant="diffRow">
            {result.after}
          </ReviewText>
        </details>
      </div>
    );
  }
  return null;
}

function ReviewText({
  label,
  children,
  variant = 'standard',
}: {
  label: string;
  children: ReactNode;
  variant?: 'standard' | 'field' | 'diffRow' | 'core';
}) {
  return (
    <section aria-label={label}>
      <pre className={styles.preBlock({ variant })}>{children}</pre>
    </section>
  );
}

export function NativeChangeSetReview({
  projectId,
  canWrite = true,
  showCoreReviews = false,
  requestedChangeSetId,
  documentNames,
  onApplied,
  onOpenSource,
  onOpenDocument,
}: {
  projectId: string;
  canWrite?: boolean;
  showCoreReviews?: boolean;
  requestedChangeSetId?: string;
  documentNames: ReadonlyMap<string, string>;
  onApplied: (changeSet: ChangeSet) => void;
  onOpenSource?: (anchor: SaveEvidenceAnchorCommand, quote: string) => Promise<void>;
  onOpenDocument?: (id: string) => Promise<void>;
}) {
  const principal = useSessionPrincipal();
  const uniqueElementId = useId();
  const [message, setMessage] = useState('');
  const [sourceQuote, setSourceQuote] = useState<{ key: string; quote: string } | null>(null);
  const reviewMachine = useMemo(
    () =>
      createNativeReviewMachine({
        load: async (idProject, ownerCanWrite, includeCore, signal) => {
          const feed = ownerCanWrite ? await api.authorReviewFeed(idProject, 100, signal) : null;
          const changeSets = feed
            ? feed.items
                .filter((item): item is Extract<AuthorReviewFeedItem, { kind: 'native-change-set' }> => item.kind === 'native-change-set')
                .map(item => item.changeSet)
            : (await api.nativeChangeSets(idProject, 100, signal)).changeSets;
          if (feed?.items.some(item => item.projectId !== idProject)) throw new Error('提案の作品スコープが一致しません。');
          const coreReviews = includeCore
            ? (feed?.items.filter(
                (item): item is Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }> => item.kind === 'core-proposal',
              ) ?? [])
            : [];
          return { changeSets, coreReviews };
        },
        approve: (idProject, id, version, signal) => api.approveNativeChangeSet(idProject, id, version, signal),
        reject: (idProject, id, version, signal) => api.rejectNativeChangeSet(idProject, id, version, signal),
        apply: (idProject, id, version, signal) => api.applyNativeChangeSet(idProject, id, version, signal),
        list: async (idProject, signal) => (await api.nativeChangeSets(idProject, 100, signal)).changeSets,
        get: (idProject, id, signal) => api.nativeChangeSet(idProject, id, signal),
      }),
    [projectId],
  );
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
    if (outcome?.kind !== 'confirmed' || outcome.detail?.changeSet.status !== 'applied' || !outcome.detail.receipt) return;
    const applicationKey = `${projectId}:${outcome.detail.changeSet.id}`;
    if (notifiedApplications.current.has(applicationKey)) return;
    notifiedApplications.current.add(applicationKey);
    onApplied(outcome.detail.changeSet);
  }, [onApplied, projectId, reviewActor, reviewOutcomeSequence]);

  useEffect(() => {
    if (!projectId) return;
    load(loadedRequest.current ?? undefined);
    return () => {
      cancelSourceInspection();
    };
  }, [cancelSourceInspection, load, projectId]);

  useEffect(() => {
    if (!projectId || busy || !requestedChangeSetId || requestedChangeSetId === loadedRequest.current) return;
    loadedRequest.current = requestedChangeSetId;
    load(requestedChangeSetId);
  }, [busy, load, projectId, requestedChangeSetId]);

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
          labelOperation={operation =>
            (operationDescriptors as Record<string, { label: string } | undefined>)[operation]?.label ?? operation
          }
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
                      <div className={`native-review-diff-overview ${styles.diffOverview}`}>
                        <div className={styles.diffSide({ side: 'before' })}>
                          <span className={styles.diffLabel}>変更前</span>
                          <p className={styles.diffText}>{beforeSummary(operation)}</p>
                        </div>
                        <span className={styles.diffArrow} aria-hidden="true">
                          →
                        </span>
                        <div className={styles.diffSide({ side: 'after' })}>
                          <span className={styles.diffLabel}>変更後</span>
                          <dl className={`native-review-fields ${styles.fields}`}>
                            {operationFields(operation, current.operations).map(field => (
                              <div className={styles.fieldRow} key={field.label}>
                                <dt className={styles.fieldLabel}>{field.label}</dt>
                                <dd className={styles.fieldValue}>
                                  {typeof field.value === 'object' && field.value !== null ? (
                                    <ReviewText label={`${field.label}の提案値`} variant="field">
                                      {readableValue(field.value)}
                                    </ReviewText>
                                  ) : (
                                    readableValue(field.value)
                                  )}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        </div>
                      </div>
                      <DocumentBodyReview projectId={projectId} operation={operation} />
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
                <div className={styles.actions}>
                  {current.status === 'proposed' && (
                    <>
                      <p className={styles.actionsNote}>承認後も正本は変わりません。適用前に同じ提案の内容とversionを再確認します。</p>
                      <Button
                        tone="outline"
                        size="control"
                        type="button"
                        data-ux-control="REV-02.A"
                        disabled={!canWrite || busy || reviewNeedsRefresh}
                        onClick={() => void updateAfterAction(current.id, 'approve')}
                      >
                        {!canWrite ? '閲覧専用' : busy ? '処理中…' : persistenceLabels.approve}
                      </Button>
                      <button
                        type="button"
                        className={styles.rejectAction}
                        data-ux-control="REV-02.A"
                        disabled={!canWrite || busy || reviewNeedsRefresh}
                        onClick={() => void updateAfterAction(current.id, 'reject')}
                      >
                        却下する
                      </button>
                    </>
                  )}
                  {current.status === 'approved' && (
                    <>
                      <p className={styles.actionsNote}>承認済みです。適用まではPostgreSQLの正本は変更されません。</p>
                      <Button
                        tone="outline"
                        size="control"
                        type="button"
                        data-ux-control="REV-02.A"
                        disabled={!canWrite || busy || reviewNeedsRefresh}
                        onClick={() => void updateAfterAction(current.id, 'apply')}
                      >
                        {!canWrite ? '閲覧専用' : busy ? '適用結果を照合中…' : persistenceLabels.applyApproved}
                      </Button>
                    </>
                  )}
                </div>
              </article>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
