import { presentableDiff } from '@codemirror/merge';
import { VOCABULARY_MODULE } from '@codexia/contracts/vocabulary';
import { type ChangeSet, type ChangeSetOperation, PersistenceError, replayDocumentTextChanges } from '@codexia/persistence-contracts';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { ApiError, isVersionConflict } from '../api-error';
import { assertionModalityLabel, knowledgeStatusLabel, knowledgeTypeLabel, perspectiveLabel } from './knowledge-status-label';
import { persistenceLabels } from './labels';
import * as styles from './NativeChangeSetReview.css';
import { type DiffView, DocumentDiff } from './proposals/DocumentDiff';

export function errorText(error: unknown): string {
  if (error instanceof ApiError && isVersionConflict(error))
    return `提案の状態または前提条件が更新されています。最新状態を再確認してください。${error.message ? ` ${error.message}` : ''}`;
  if (error instanceof ApiError && error.status === 401) return '認証を確認できません。再ログインしてから状態を再確認してください。';
  return error instanceof Error ? error.message : 'ChangeSetの処理結果を確認できませんでした。';
}

export function sourceProjectVersion(changeSet: ChangeSet): string {
  const value = changeSet.provenance.details.projectVersion;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '記録なし';
}

export function changeActor(changeSet: ChangeSet): string {
  const { actorId, details } = changeSet.provenance;
  if (details.origin === 'external-agent') {
    const clientId = details.clientId;
    return typeof clientId === 'string' ? `外部AI: ${clientId}` : '外部AI（クライアント未記録）';
  }
  if (actorId === changeSet.authorId) return `作者: ${actorId}`;
  return actorId ? `記録された主体: ${actorId}` : '主体未記録';
}

export function operationIdentity(operation: ChangeSetOperation): string {
  return JSON.stringify([operation.type, operation.command]);
}

export function statusLabel(status: ChangeSet['status']): string {
  return { proposed: '提案', approved: '承認済み・未適用', applied: '適用済み', rejected: '却下' }[status];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function mergePlanName(plan: Record<string, unknown>, key: 'source' | 'target'): string {
  const value = plan[key];
  return isRecord(value) && typeof value.name === 'string' ? value.name : 'Knowledge node';
}

export function mergePlanConflicts(plan: Record<string, unknown>): string[] {
  return Array.isArray(plan.conflicts) ? plan.conflicts.filter((item): item is string => typeof item === 'string') : [];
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
  'scratch.file.save': {
    label: 'メモの保存',
    target: operation => operation.command.path,
    fields: operation => [{ label: '内容', value: operation.command.encoding === 'base64' ? '添付ファイル' : operation.command.content }],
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

export function operationLabel(operation: ChangeSetOperation): string {
  return operationDescriptor(operation)?.label ?? '未対応の操作';
}

export function operationTarget(operation: ChangeSetOperation): string {
  return operationDescriptor(operation)?.target(operation) ?? '対象を確認できません';
}

export function operationFields(operation: ChangeSetOperation, operations: readonly ChangeSetOperation[] = []): ReviewField[] {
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

export function beforeSummary(operation: ChangeSetOperation): string {
  if (operation.type === 'document.create') return '新規文書';
  const version = versionValue(operation);
  if (version === null) return '新規登録';
  if (typeof version === 'number') return `変更前の値は提案に含まれていません（version ${version}）`;
  if (operation.type === 'document.save') return '基準Revisionの本文を取得して照合します';
  if (operation.type === 'document.restore') return '基準Revisionの本文を取得して照合します';
  return '変更前を確認できません';
}

export function readableValue(value: unknown): string {
  if (value === null) return '未設定';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '値を表示できません';
  }
}

export async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function loadVerifiedRevision(
  projectId: string,
  documentId: string,
  revisionId: string,
  signal: AbortSignal,
  mismatch: string,
) {
  const { revision } = await api.persistenceDocument(projectId, documentId, signal, revisionId);
  if (!revision || revision.id !== revisionId || revision.projectId !== projectId || revision.documentId !== documentId)
    throw new Error(mismatch);
  return revision;
}

export function DocumentBodyReview({
  projectId,
  operation,
  onVerified,
  view,
}: {
  projectId: string;
  operation: ChangeSetOperation;
  /** 本文を基準Revisionに照合できたとき。 */
  onVerified?: ((operation: ChangeSetOperation) => void) | undefined;
  /** 指定すると本文全体へ変更を投影する。 */
  view?: DiffView | undefined;
}) {
  const [loaded, setResult] = useState<
    ({ operation: ChangeSetOperation } & ({ before: string; after: string } | { error: string })) | null
  >(null);
  // 別の操作の結果を、この操作の照合結果として扱わない。
  const result = loaded?.operation === operation ? loaded : null;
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
          if (!controller.signal.aborted) setResult({ operation, before: revision.markdown, after });
        } else {
          const command = operation.command;
          const mismatch = '復元元または基準Revisionの識別子を照合できません。';
          const [base, source] = await Promise.all([
            loadVerifiedRevision(projectId, command.documentId, command.baseRevisionId, controller.signal, mismatch),
            loadVerifiedRevision(projectId, command.documentId, command.sourceRevisionId, controller.signal, mismatch),
          ]);
          if (!controller.signal.aborted) setResult({ operation, before: base.markdown, after: source.markdown });
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        const error =
          cause instanceof PersistenceError && cause.code === 'validation'
            ? '変更範囲を基準Revisionに照合できません。'
            : cause instanceof Error
              ? cause.message
              : 'Revisionを確認できません。';
        setResult({ operation, error });
      }
    };
    void load();
    return () => controller.abort();
  }, [projectId, operation]);

  const verified = result !== null && !('error' in result);
  useEffect(() => {
    if (verified) onVerified?.(operation);
  }, [verified, onVerified, operation]);

  if (operation.type === 'document.create') {
    if (view)
      return (
        <DocumentDiff
          view={view}
          label="作成される原稿"
          before=""
          changes={[{ fromUtf16: 0, toUtf16: 0, insert: operation.command.markdown }]}
        />
      );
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
    if (view) return <DocumentDiff view={view} label="検証済み原稿差分" before={result.before} changes={operation.command.changes} />;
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
    if (view) {
      const changes = presentableDiff(result.before, result.after, { scanLimit: 1000, timeout: 50 }).map(change => ({
        fromUtf16: change.fromA,
        toUtf16: change.toA,
        insert: result.after.slice(change.fromB, change.toB),
      }));
      return <DocumentDiff view={view} label="検証済み復元差分" before={result.before} changes={changes} />;
    }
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

export function ReviewText({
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

/** 一覧と対象近傍が同じ表示で変更前後を確認する。 */
export function OperationDiff({
  projectId,
  operation,
  operations,
  onVerified,
  view,
}: {
  projectId: string;
  operation: ChangeSetOperation;
  operations: readonly ChangeSetOperation[];
  onVerified?: (operation: ChangeSetOperation) => void;
  view?: DiffView | undefined;
}) {
  return (
    <>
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
            {operationFields(operation, operations).map(field => (
              <div className={styles.fieldRow} key={field.label}>
                <dt className={styles.fieldLabel}>{field.label}</dt>
                <dd className={styles.fieldValue}>
                  {(typeof field.value === 'object' && field.value !== null) ||
                  (typeof field.value === 'string' && field.value.includes('\n')) ? (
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
      <DocumentBodyReview projectId={projectId} operation={operation} onVerified={onVerified} view={view} />
    </>
  );
}

export function operationTypeLabel(type: string): string {
  return (operationDescriptors as Record<string, { label: string } | undefined>)[type]?.label ?? type;
}
