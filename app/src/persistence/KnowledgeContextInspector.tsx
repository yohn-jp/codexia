import type {
  Assertion,
  KnowledgeAlias,
  KnowledgeAliasId,
  KnowledgeNode,
  KnowledgeRelation,
  KnowledgeRelationId,
} from '@codexia/persistence-contracts';
import { useEffect, useId, useMemo, useState } from 'react';
import { api, type PersistenceAnchorView, type PersistenceNodeRead } from '../api';
import { ApiError } from '../api-error';
import { useWorkAccess } from '../session-access';
import { Button } from '../ui/Button';
import { CheckInput, Select, TextArea, TextInput } from '../ui/Field';
import { StatusMessage } from '../ui/StatusMessage';
import { AssertionEvidenceList } from './AssertionEvidenceList';
import { revealableEvidence } from './evidence-source';
import { FactEditor } from './FactEditor';
import { type FactDraft, type FactDrafts, updateFactDraft } from './fact-fields';
import { factReviewFailure } from './fact-review';
import * as styles from './KnowledgeContextInspector.css';
import { KnowledgeEvidenceList } from './KnowledgeEvidenceList';
import { KnowledgeRelationProjection } from './KnowledgeRelationProjection';
import {
  ASSERTION_MODALITY_LABELS,
  assertionModalityLabel,
  knowledgeStatusLabel,
  knowledgeTypeLabel,
  perspectiveLabel,
} from './knowledge-status-label';
import { persistenceLabels } from './labels';
import { ProposalMarker } from './proposals/SubjectProposals';
import type { EvidenceRevisionIdentity } from './saved-evidence';
import type { SubjectTab } from './subject/subject';

type Modality = 'fact' | 'belief' | 'disclosure' | 'hypothesis';
type PersistenceDocuments = Awaited<ReturnType<typeof api.persistenceDocuments>>['documents'];
export type KnowledgeDraft = {
  facts: FactDrafts;
  alias: string;
  relationType: string;
  target: string;
  targetNode: KnowledgeNode | null;
  statement: string;
  modality: Modality;
  perspective: string;
};

export const emptyKnowledgeDraft: KnowledgeDraft = {
  facts: {},
  alias: '',
  relationType: '',
  target: '',
  targetNode: null,
  statement: '',
  modality: 'fact',
  perspective: 'author',
};

const actionClass = `${styles.button} ${styles.actionButton}`;

function documentPaths(documents: PersistenceDocuments): Record<string, string> {
  const byId = new Map(documents.map(document => [document.id, document]));
  const paths: Record<string, string> = {};
  for (const document of documents) {
    const segments: string[] = [];
    const visited = new Set<string>();
    let current = document;
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      segments.unshift(current.title);
      if (!current.parentId) break;
      const parent = byId.get(current.parentId);
      if (!parent) {
        segments.unshift('親文書未取得');
        break;
      }
      current = parent;
    }
    paths[document.id] = segments.join(' / ');
  }
  return paths;
}

export function KnowledgeContextInspector({
  node,
  nodes,
  documentId,
  revisionId,
  clean,
  selectedEvidenceId,
  anchors,
  anchorsError,
  ensureRevision,
  onOpenEvidence,
  onDataChanged,
  onChanged,
  detail,
  linked,
  projectVersion,
  readError,
  documents,
  documentsError,
  onMerge,
  onNodeUpdate,
  draft = emptyKnowledgeDraft,
  onDraftChange,
  tab,
  onOpenNode,
  storyOptions,
}: {
  /** The face shown. The others stay mounted, so their open disclosures and previews are kept. */
  tab: SubjectTab;
  onOpenNode: (node: KnowledgeNode) => void;
  /** Story entities the author can choose to associate, when the Story module is available. */
  storyOptions: readonly { id: string; label: string }[];
  node: KnowledgeNode;
  nodes: KnowledgeNode[];
  documentId?: string;
  revisionId?: string;
  clean: boolean;
  selectedEvidenceId: string;
  anchors: readonly PersistenceAnchorView[];
  anchorsError: string;
  ensureRevision: (identity: EvidenceRevisionIdentity) => Promise<void>;
  onOpenEvidence: (item: PersistenceAnchorView) => void;
  onDataChanged: () => void;
  /** The inspector wrote: the owner reads the detail and the evidence of the node again. */
  onChanged: () => void;
  /** The detail and the evidence of the node are read by the Knowledge feature, once for the selected node. */
  detail: PersistenceNodeRead | null;
  linked: PersistenceAnchorView[];
  projectVersion: number | undefined;
  readError: string;
  /** The documents of the project as the outline holds them; null until they are read. */
  documents: PersistenceDocuments | null;
  documentsError: string;
  onMerge: (target: KnowledgeNode, source: KnowledgeNode) => void;
  onNodeUpdate: (node: KnowledgeNode) => void;
  draft?: KnowledgeDraft;
  onDraftChange: (update: (draft: KnowledgeDraft) => KnowledgeDraft) => void;
}) {
  const uniqueElementId = useId();
  const projectId = node.projectId;
  const { canWrite } = useWorkAccess(node.projectId);
  const [mutationError, setMutationError] = useState('');
  const [busy, setBusy] = useState(false);
  const [mergeTarget, setMergeTarget] = useState('');
  const [mergeTargetNode, setMergeTargetNode] = useState<KnowledgeNode | null>(null);
  const [mergePreview, setMergePreview] = useState<Awaited<ReturnType<typeof api.previewPersistenceMerge>> | null>(null);
  const [mergeConfirm, setMergeConfirm] = useState(false);
  const [storyEntityId, setStoryEntityId] = useState(String(node.attributes.storyEntityId ?? ''));
  const documentLabels = useMemo(() => (documents ? documentPaths(documents) : {}), [documents]);
  const documentsLoading = documents === null && !documentsError;
  const error = mutationError || anchorsError || readError;

  useEffect(() => {
    if (documentId && revisionId) void ensureRevision({ projectId, documentId, revisionId });
  }, [documentId, ensureRevision, projectId, revisionId]);

  const { alias: surface, target, targetNode, relationType, statement, modality, perspective } = draft;

  const mutate = async (action: () => Promise<unknown>, refreshBrowse = false): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setMutationError('');
    try {
      await action();
      if (refreshBrowse) onDataChanged();
      onChanged();
    } catch (reason) {
      setMutationError(reason instanceof Error ? reason.message : '保存できませんでした。');
    } finally {
      setBusy(false);
    }
  };

  const inUse = node.status !== 'retired' && !node.deletedAt;
  const canEdit = canWrite && inUse;
  /** Every change goes through here, so a submission without permission sends nothing and keeps its draft. */
  const write = (action: () => Promise<unknown>, refreshBrowse = false): Promise<void> =>
    canEdit ? mutate(action, refreshBrowse) : Promise.resolve();

  const aliasSave = (alias: KnowledgeAlias, status: KnowledgeAlias['status']): Promise<void> =>
    write(
      () =>
        api.savePersistenceAlias(projectId, node.id, {
          id: alias.id,
          surface: alias.surface,
          normalized: alias.normalized,
          scope: alias.scope,
          status,
        }),
      true,
    );

  const relationSave = (relation: KnowledgeRelation, status: KnowledgeRelation['status']): Promise<void> =>
    write(
      () =>
        api.savePersistenceRelation(projectId, relation.sourceId, {
          id: relation.id,
          targetId: relation.targetId,
          type: relation.type,
          attributes: relation.attributes,
          validity: relation.validity,
          status,
          expectedVersion: relation.version,
        }),
      true,
    );

  const assertionSave = (
    assertion: Assertion,
    status: Assertion['status'],
    proposition = assertion.proposition,
    reviews?: FactDraft['reviews'],
    reviewsVersion?: number | null,
  ): Promise<void> =>
    write(async () => {
      try {
        await api.savePersistenceAssertion(projectId, assertion.id, {
          proposition,
          modality: assertion.modality,
          perspective: assertion.perspective,
          narrativeTime: assertion.narrativeTime,
          confidence: assertion.confidence,
          status,
          expectedVersion: assertion.version,
          reviews,
          reviewsVersion,
        });
      } catch (error) {
        if (error instanceof ApiError && error.code === 'ANCHOR_REQUIRES_AUTHOR_CONFIRMATION')
          throw new Error('現在の本文を支持する根拠を確認してから、命題を確定してください。');
        const reviewFailure = error instanceof ApiError && error.code?.startsWith('FACT_REVIEW_') && factReviewFailure(error.code);
        if (reviewFailure) {
          // Read the evidence and history again so that the author can choose against what is stored now.
          onChanged();
          throw new Error(reviewFailure);
        }
        throw error;
      }
      onDraftChange(previous =>
        status === 'proposed' && previous.facts[assertion.id] === draft.facts[assertion.id]
          ? { ...previous, facts: updateFactDraft(previous.facts, assertion.id, null) }
          : previous,
      );
    }, true);

  const current = anchors.find(
    item =>
      item.anchor.id === selectedEvidenceId &&
      item.anchor.documentId === documentId &&
      item.anchor.revisionId === revisionId &&
      item.anchor.status === 'confirmed' &&
      item.mentions.some(({ link }) => link.nodeId === node.id && link.status === 'confirmed'),
  );
  const evidence = useMemo(() => {
    const byId = new Map<string, PersistenceAnchorView>();
    for (const item of [...linked, ...anchors]) byId.set(item.anchor.id, item);
    return [...byId.values()];
  }, [linked, anchors]);
  // The evidence of an assertion can sit in another document: it is read again with the project and the node evidence.
  const evidenceVersion = useMemo(() => ({ projectVersion, evidence }), [projectVersion, evidence]);
  const [openEvidence, setOpenEvidence] = useState<ReadonlySet<string>>(() => new Set());
  const assertions = useMemo(() => {
    const byId = new Map<string, Assertion>();
    for (const item of evidence) {
      for (const { assertion } of item.assertions) {
        if (assertion?.proposition.nodeId === node.id) byId.set(assertion.id, assertion);
      }
    }
    return [...byId.values()];
  }, [evidence, node.id]);

  return (
    <section className={styles.root} aria-label={persistenceLabels.nodeDetail}>
      <header className={styles.header}>
        <h3 className={styles.title}>{node.name}</h3>
        <ProposalMarker subject={{ kind: 'knowledge', id: node.id }} label={node.name} />
        <p className={styles.kicker}>
          {knowledgeTypeLabel(node.type)} · {knowledgeStatusLabel(node.status)}
        </p>
        <p className={styles.lead}>作品内の知識。別名・関係・保存済み根拠・命題を、確定状態と一緒に確認できます。</p>
        {!canWrite && <p className={styles.guidance}>この作品の知識を変更する権限がありません。参照と影響の確認だけができます。</p>}
        <details className={styles.technical}>
          <summary className={styles.technicalSummary}>識別情報と保存済み属性</summary>
          <dl className={styles.technicalList}>
            <div className={styles.factRow}>
              <dt className={styles.factTerm}>知識ID</dt>
              <dd className={styles.factValue}>
                <code className={styles.inlineCode}>{node.id}</code>
              </dd>
            </div>
            <div className={styles.factRow}>
              <dt className={styles.factTerm}>状態</dt>
              <dd className={styles.factValue}>
                {knowledgeStatusLabel(node.status)} · version {node.version}
              </dd>
            </div>
          </dl>
          <section aria-label="知識の保存済み属性">
            <pre className={styles.codeBlock}>{JSON.stringify(node.attributes, null, 2)}</pre>
          </section>
        </details>
      </header>

      {Boolean(error) && (
        <div className={styles.alert} role="alert">
          <StatusMessage tone="error">{error}</StatusMessage>
          <Button
            type="button"
            tone="quiet"
            size="compact"
            className={styles.button}
            onClick={() => {
              setMutationError('');
              onChanged();
            }}
          >
            知識詳細を再読み込み
          </Button>
        </div>
      )}
      {!detail && !error && (
        <p className={styles.loading} role="status">
          知識詳細を読み込んでいます。
        </p>
      )}

      {detail != null && (
        <div className={styles.body}>
          <section hidden={tab !== 'overview'} className={styles.section} aria-labelledby={`${uniqueElementId}-kci-aliases-heading`}>
            <div className={styles.sectionHeading}>
              <div className={styles.headingCopy}>
                <p className={styles.kicker}>表記</p>
                <h4 id={`${uniqueElementId}-kci-aliases-heading`} className={styles.headingTitle}>
                  別名
                </h4>
              </div>
              <span className={styles.count}>{detail.aliases.length}件</span>
            </div>
            {detail.aliases.length === 0 ? (
              <p className={styles.empty}>この知識に登録された別名はありません。</p>
            ) : (
              <ul className={styles.list}>
                {detail.aliases.map(alias => (
                  <li className={styles.item} key={alias.id}>
                    <div className={styles.aliasCopy}>
                      <strong className={styles.aliasTitle}>
                        {alias.surface} · {knowledgeStatusLabel(alias.status)}
                      </strong>
                      {Boolean(alias.scope) && <small className={styles.meta}>範囲: {alias.scope}</small>}
                    </div>
                    <div className={styles.actions}>
                      {alias.status !== 'confirmed' && alias.status !== 'retired' && (
                        <Button
                          type="button"
                          size="compact"
                          className={actionClass}
                          disabled={busy || !canEdit}
                          onClick={() => void aliasSave(alias, 'confirmed')}
                        >
                          別名を確定
                        </Button>
                      )}
                      {alias.status !== 'retired' && (
                        <>
                          <Button
                            type="button"
                            tone="quiet"
                            size="compact"
                            className={actionClass}
                            disabled={busy || !canEdit}
                            onClick={() => void aliasSave(alias, 'ambiguous')}
                          >
                            曖昧にする
                          </Button>
                          <Button
                            type="button"
                            tone="quiet"
                            size="compact"
                            className={actionClass}
                            disabled={busy || !canEdit}
                            onClick={() => void aliasSave(alias, 'retired')}
                          >
                            別名を退役
                          </Button>
                        </>
                      )}
                    </div>
                    <details className={`${styles.technical} ${styles.technicalFull}`}>
                      <summary className={styles.technicalSummary}>別名の照合情報</summary>
                      <dl className={styles.technicalList}>
                        <div className={styles.factRow}>
                          <dt className={styles.factTerm}>正規化表記</dt>
                          <dd className={styles.factValue}>{alias.normalized}</dd>
                        </div>
                        <div className={styles.factRow}>
                          <dt className={styles.factTerm}>scope</dt>
                          <dd className={styles.factValue}>{alias.scope ?? '作品内'}</dd>
                        </div>
                        <div className={styles.factRow}>
                          <dt className={styles.factTerm}>別名ID</dt>
                          <dd className={styles.factValue}>
                            <code className={styles.inlineCode}>{alias.id}</code>
                          </dd>
                        </div>
                      </dl>
                    </details>
                  </li>
                ))}
              </ul>
            )}
            <details className="kci__edit-disclosure">
              <summary>別名を追加</summary>
              <form
                className={styles.form}
                onSubmit={event => {
                  event.preventDefault();
                  void write(async () => {
                    const authoredSurface = surface;
                    const value = authoredSurface.trim();
                    await api.savePersistenceAlias(projectId, node.id, {
                      id: crypto.randomUUID() as KnowledgeAliasId,
                      surface: value,
                      normalized: value.normalize('NFKC').toLocaleLowerCase('ja'),
                      scope: null,
                      status: 'proposed',
                    });
                    onDraftChange(current => (current.alias === authoredSurface ? { ...current, alias: '' } : current));
                  }, true);
                }}
              >
                <label className={styles.field}>
                  別名候補
                  <TextInput
                    disabled={!canEdit}
                    value={surface}
                    onChange={event => {
                      const alias = event.currentTarget.value;
                      onDraftChange(current => ({ ...current, alias }));
                    }}
                    maxCodePoints={512}
                    required
                  />
                </label>
                <Button type="submit" size="compact" className={styles.button} disabled={busy || !canEdit || !surface.trim()}>
                  別名候補を追加
                </Button>
              </form>
            </details>
          </section>

          <section hidden={tab !== 'relations'} className={styles.section} aria-labelledby={`${uniqueElementId}-kci-relation-heading`}>
            <div className={styles.sectionHeading}>
              <div className={styles.headingCopy}>
                <p className={styles.kicker}>1 hop · 取得済みデータ</p>
                <h4 id={`${uniqueElementId}-kci-relation-heading`} className={styles.headingTitle}>
                  関係
                </h4>
              </div>
            </div>
            <KnowledgeRelationProjection
              node={node}
              nodes={nodes}
              relations={detail.relations}
              actionsDisabled={busy || !canEdit}
              onOpenNode={onOpenNode}
              onStatusChange={(relation, status) => void relationSave(relation, status)}
            />
            <details className="kci__edit-disclosure">
              <summary>関係を追加</summary>
              <form
                className={`kci__form--relation ${styles.form}`}
                onSubmit={event => {
                  event.preventDefault();
                  const other =
                    nodes.find(
                      candidate => candidate.id === target && candidate.projectId === projectId && candidate.status !== 'retired',
                    ) ??
                    (targetNode?.id === target && targetNode.projectId === projectId && targetNode.status !== 'retired'
                      ? targetNode
                      : undefined);
                  if (!other) return;
                  void write(async () => {
                    await api.savePersistenceRelation(projectId, node.id, {
                      id: crypto.randomUUID() as KnowledgeRelationId,
                      targetId: other.id,
                      type: relationType.trim(),
                      attributes: {},
                      validity: {},
                      status: 'proposed',
                      expectedVersion: null,
                    });
                    onDraftChange(current =>
                      current.relationType === relationType && current.target === target
                        ? { ...current, relationType: '', target: '', targetNode: null }
                        : current,
                    );
                  }, true);
                }}
              >
                <p className={styles.formTitle}>関係候補を登録</p>
                <label className={styles.field}>
                  関係の種類
                  <TextInput
                    disabled={!canEdit}
                    value={relationType}
                    onChange={event => {
                      const relationType = event.currentTarget.value;
                      onDraftChange(current => ({ ...current, relationType }));
                    }}
                    maxCodePoints={128}
                    required
                  />
                </label>
                <label className={styles.field}>
                  関係先
                  <Select
                    disabled={!canEdit}
                    value={target}
                    onChange={event => {
                      const target = event.currentTarget.value;
                      const targetNode = nodes.find(candidate => candidate.id === target) ?? null;
                      onDraftChange(current => ({ ...current, target, targetNode }));
                    }}
                    required
                  >
                    <option value="">知識を選択</option>
                    {targetNode && targetNode.id === target && !nodes.some(candidate => candidate.id === targetNode.id) && (
                      <option value={targetNode.id}>
                        {targetNode.name} · {knowledgeTypeLabel(targetNode.type)} · 選択中
                      </option>
                    )}
                    {nodes
                      .filter(candidate => candidate.id !== node.id && candidate.projectId === projectId && candidate.status !== 'retired')
                      .map(candidate => (
                        <option value={candidate.id} key={candidate.id}>
                          {candidate.name} · {knowledgeTypeLabel(candidate.type)} · {knowledgeStatusLabel(candidate.status)}
                        </option>
                      ))}
                  </Select>
                </label>
                <Button
                  type="submit"
                  size="compact"
                  className={styles.button}
                  disabled={busy || !canEdit || !target || !relationType.trim()}
                >
                  関係候補を追加
                </Button>
              </form>
            </details>
          </section>

          <div hidden={tab !== 'appearances'}>
            <KnowledgeEvidenceList
              nodeId={node.id}
              items={linked}
              documentLabels={documentLabels}
              documentsLoading={documentsLoading}
              documentsError={documentsError}
              documentId={documentId}
              revisionId={revisionId}
              clean={clean}
              selectedEvidenceId={selectedEvidenceId}
              onOpenEvidence={onOpenEvidence}
            />
          </div>

          <section hidden={tab !== 'facts'} className={styles.section} aria-labelledby={`${uniqueElementId}-kci-assertions-heading`}>
            <div className={styles.sectionHeading}>
              <div className={styles.headingCopy}>
                <p className={styles.kicker}>作中事実と視点</p>
                <h4 id={`${uniqueElementId}-kci-assertions-heading`} className={styles.headingTitle}>
                  保存済み命題
                </h4>
              </div>
              <span className={styles.count}>{assertions.length}件</span>
            </div>
            {assertions.length === 0 ? (
              <p className={styles.empty}>この知識に結び付いた命題はありません。</p>
            ) : (
              <ul className={styles.list}>
                {assertions.map(assertion => {
                  const statementText = String(assertion.proposition.statement ?? '');
                  return (
                    <li className={styles.item} key={assertion.id}>
                      <p className={styles.assertionSummary}>
                        {statementText} · {assertionModalityLabel(assertion.modality)} · {perspectiveLabel(assertion.perspective)} ·{' '}
                        {knowledgeStatusLabel(assertion.status)}
                      </p>
                      <ProposalMarker subject={{ kind: 'assertion', id: assertion.id }} label={statementText || '命題'} />
                      {Object.keys(assertion.narrativeTime ?? {}).length > 0 && (
                        <p className={styles.meta}>時点: {JSON.stringify(assertion.narrativeTime)}</p>
                      )}
                      <FactEditor
                        canEdit={canEdit}
                        canWrite={canWrite}
                        key={`fact:${projectId}:${assertion.id}:${assertion.version}`}
                        assertion={assertion}
                        draft={draft.facts[assertion.id]}
                        onDraft={edit =>
                          onDraftChange(previous => ({
                            ...previous,
                            facts: updateFactDraft(previous.facts, assertion.id, edit),
                          }))
                        }
                        evidenceVersion={evidenceVersion}
                        documentLabels={documentLabels}
                        onOpenEvidence={onOpenEvidence}
                        busy={busy}
                        onSave={(proposition, reviews, reviewsVersion) =>
                          void assertionSave(assertion, 'proposed', proposition, reviews, reviewsVersion)
                        }
                      />
                      <AssertionEvidenceList
                        projectId={projectId}
                        assertionId={assertion.id}
                        busy={busy}
                        selected={
                          canEdit &&
                          clean &&
                          current &&
                          revealableEvidence(current) &&
                          (assertion.status === 'confirmed' || assertion.status === 'proposed')
                            ? current
                            : undefined
                        }
                        onLink={(item, role) =>
                          void write(async () => {
                            try {
                              await api.linkPersistenceAssertionEvidence(projectId, assertion.id, {
                                evidenceId: item.anchor.id,
                                role,
                                addOnly: true,
                              });
                            } catch (error) {
                              if (!(error instanceof ApiError) || error.status !== 409) throw error;
                              onChanged();
                              throw new Error('別の役割で登録済みです。根拠を再取得します。');
                            }
                          }, true)
                        }
                        documentLabels={documentLabels}
                        version={evidenceVersion}
                        open={openEvidence.has(assertion.id)}
                        onOpenChange={open =>
                          setOpenEvidence(current => {
                            const next = new Set(current);
                            if (open) next.add(assertion.id);
                            else next.delete(assertion.id);
                            return next;
                          })
                        }
                        onOpenEvidence={onOpenEvidence}
                      />
                      <details className={styles.technical}>
                        <summary className={styles.technicalSummary}>命題の保存内容</summary>
                        <section aria-label="命題の保存内容">
                          <pre className={styles.codeBlock}>{JSON.stringify(assertion.proposition, null, 2)}</pre>
                        </section>
                      </details>
                      {assertion.status === 'proposed' && (
                        <div className={styles.actions}>
                          <Button
                            type="button"
                            size="compact"
                            className={actionClass}
                            disabled={busy || !canEdit || Boolean(draft.facts[assertion.id]) || node.status !== 'confirmed'}
                            onClick={() => void assertionSave(assertion, 'confirmed')}
                          >
                            命題を確定
                          </Button>
                          <Button
                            type="button"
                            tone="quiet"
                            size="compact"
                            className={actionClass}
                            disabled={busy || !canEdit || Boolean(draft.facts[assertion.id])}
                            onClick={() => void assertionSave(assertion, 'rejected')}
                          >
                            命題を却下
                          </Button>
                        </div>
                      )}
                      {assertion.status === 'confirmed' && (
                        <div className={styles.actions}>
                          <Button
                            type="button"
                            tone="quiet"
                            size="compact"
                            className={actionClass}
                            disabled={busy || !canEdit || Boolean(draft.facts[assertion.id])}
                            onClick={() => void assertionSave(assertion, 'retired')}
                          >
                            命題を退役
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            <p className={styles.guidance}>
              {current
                ? '選択中の保存済みの本文の根拠から命題候補を作成します。'
                : '現在の保存済みRevisionで、この知識へのリンクが確定した本文の根拠を選択してください。'}
            </p>
            <details className="kci__edit-disclosure">
              <summary>命題候補を作成</summary>
              <form
                className={styles.form}
                onSubmit={event => {
                  event.preventDefault();
                  if (!current || !documentId || !revisionId || !clean || !statement.trim() || !perspective.trim()) return;
                  void write(async () => {
                    await api.createPersistenceAnchorAssertion(projectId, documentId, current.anchor.id, {
                      id: crypto.randomUUID(),
                      nodeId: node.id,
                      statement: statement.trim(),
                      modality,
                      perspective: perspective.trim(),
                      revisionId,
                      expectedAnchorVersion: current.anchor.version,
                    });
                    onDraftChange(current =>
                      current.statement === statement && current.perspective === perspective && current.modality === modality
                        ? { ...current, statement: '' }
                        : current,
                    );
                  }, true);
                }}
              >
                {current && clean && revealableEvidence(current) && (
                  <>
                    <p className={styles.guidance}>選択中の根拠「{current.quote}」</p>
                    {Array.from(current.quote).length <= 4000 ? (
                      <Button
                        type="button"
                        tone="quiet"
                        className={actionClass}
                        disabled={busy || !canEdit || Boolean(statement)}
                        onClick={() => onDraftChange(draft => (draft.statement ? draft : { ...draft, statement: current.quote }))}
                      >
                        引用を命題の下書きに使う
                      </Button>
                    ) : (
                      <p className={styles.guidance}>引用が4,000文字を超えるため、命題を要約して入力してください。</p>
                    )}
                  </>
                )}
                <label className={styles.field}>
                  命題
                  <TextArea
                    disabled={!canEdit}
                    value={statement}
                    onChange={event => {
                      const statement = event.currentTarget.value;
                      onDraftChange(current => ({ ...current, statement }));
                    }}
                    maxCodePoints={4000}
                    required
                  />
                </label>
                <div className={styles.formPair}>
                  <label className={styles.field}>
                    種別
                    <Select
                      disabled={!canEdit}
                      value={modality}
                      onChange={event => {
                        const modality = event.currentTarget.value as Modality;
                        onDraftChange(current => ({ ...current, modality }));
                      }}
                    >
                      {Object.entries(ASSERTION_MODALITY_LABELS).map(([value, label]) => (
                        <option value={value} key={value}>
                          {label}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className={styles.field}>
                    視点
                    <TextInput
                      disabled={!canEdit}
                      value={perspective}
                      onChange={event => {
                        const perspective = event.currentTarget.value;
                        onDraftChange(current => ({ ...current, perspective }));
                      }}
                      maxCodePoints={128}
                      required
                    />
                  </label>
                </div>
                <Button
                  type="submit"
                  size="compact"
                  className={styles.button}
                  disabled={busy || !canEdit || !clean || !current || !statement.trim() || !perspective.trim()}
                >
                  命題候補を保存
                </Button>
              </form>
            </details>
          </section>

          <details
            hidden={tab !== 'overview'}
            className={`kci__edit-disclosure ${styles.section}`}
            aria-labelledby={`${uniqueElementId}-kci-merge-heading`}
          >
            <summary>知識を統合</summary>
            <div className={styles.sectionHeading}>
              <div className={styles.headingCopy}>
                <p className={styles.kicker}>正本の統合</p>
                <h4 id={`${uniqueElementId}-kci-merge-heading`} className={styles.headingTitle}>
                  知識統合
                </h4>
              </div>
            </div>
            <p className={styles.guidance}>同じ型の確定済み知識を選び、統合先・影響・競合を確認してから適用します。</p>
            <label className={styles.field}>
              統合先
              <Select
                value={mergeTarget}
                onChange={event => {
                  setMergeTarget(event.target.value);
                  setMergeTargetNode(nodes.find(candidate => candidate.id === event.target.value) ?? null);
                  setMergePreview(null);
                  setMergeConfirm(false);
                }}
              >
                <option value="">選択</option>
                {mergeTargetNode && mergeTargetNode.id === mergeTarget && !nodes.some(candidate => candidate.id === mergeTargetNode.id) && (
                  <option value={mergeTargetNode.id}>
                    {mergeTargetNode.name} · {mergeTargetNode.type} · {mergeTargetNode.id}
                  </option>
                )}
                {nodes
                  .filter(
                    candidate =>
                      candidate.id !== node.id && candidate.type === node.type && candidate.status === 'confirmed' && !candidate.deletedAt,
                  )
                  .map(candidate => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name} · {candidate.type} · {candidate.id}
                    </option>
                  ))}
              </Select>
            </label>
            <Button
              type="button"
              size="compact"
              className={`${styles.button} ${styles.mergePreviewButton}`}
              disabled={busy || !inUse || !mergeTarget}
              onClick={() =>
                void mutate(async () => {
                  setMergeConfirm(false);
                  setMergePreview(await api.previewPersistenceMerge(projectId, node.id, mergeTarget));
                })
              }
            >
              統合内容を確認
            </Button>
            {mergePreview != null && (
              <div className={styles.mergePreview}>
                <p className={styles.mergeDirection}>
                  {mergePreview.source.name} <span aria-hidden="true">→</span> {mergePreview.target.name}
                </p>
                <p className={styles.mergeText}>
                  {mergePreview.sourceAliases.length} 別名 · {mergePreview.sourceRelations.length} 関係 ·{' '}
                  {mergePreview.sourceMentions.length} 根拠 · {mergePreview.assertions.length} 命題
                </p>
                {mergePreview.conflicts.length > 0 ? (
                  <ul className={styles.conflicts}>
                    {mergePreview.conflicts.map(conflict => (
                      <li key={conflict}>{conflict}</li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.mergeText}>現在確認できる競合はありません。適用前に以下の影響を確認してください。</p>
                )}
                <details className={styles.technical}>
                  <summary className={styles.technicalSummary}>統合対象とAPIプレビュー</summary>
                  <section aria-label="知識統合のAPIプレビュー">
                    <pre className={styles.codeBlock}>{JSON.stringify(mergePreview, null, 2)}</pre>
                  </section>
                </details>
                <label className={styles.confirm}>
                  <CheckInput
                    type="checkbox"
                    className={styles.confirmCheck}
                    checked={mergeConfirm}
                    disabled={!canEdit}
                    onChange={event => setMergeConfirm(event.target.checked)}
                  />
                  統合元を退役し、参照を統合先に移すことを確認しました。
                </label>
                <Button
                  type="button"
                  size="compact"
                  className={styles.button}
                  data-ux-control="KNO-02.C"
                  disabled={busy || !canEdit || !mergeConfirm || mergePreview.conflicts.length > 0}
                  onClick={() =>
                    void write(async () => {
                      const result = await api.applyPersistenceMerge(
                        projectId,
                        node.id,
                        mergeTarget,
                        mergePreview.projectVersion,
                        mergePreview.previewDigest,
                      );
                      onMerge(result.target, result.source);
                      setMergePreview(null);
                    })
                  }
                >
                  作者承認で統合
                </Button>
              </div>
            )}
          </details>

          <details hidden={tab !== 'overview'} className={styles.technicalAssociation}>
            <summary className={styles.technicalAssociationSummary}>Storyとの明示的な関連付け（詳細）</summary>
            <p className={styles.guidance}>IDを手入力する詳細操作です。同名の知識からStory実体を推定しません。</p>
            {storyOptions.length > 0 && (
              <label className={styles.field}>
                Storyの項目から選ぶ
                <Select
                  disabled={!canEdit}
                  value={storyOptions.some(option => option.id === storyEntityId) ? storyEntityId : ''}
                  onChange={event => setStoryEntityId(event.target.value)}
                >
                  <option value="">関連付けなし</option>
                  {storyOptions.map(option => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            <label className={styles.field}>
              Story entity ID
              <TextInput disabled={!canEdit} value={storyEntityId} onChange={event => setStoryEntityId(event.target.value)} />
            </label>
            <Button
              type="button"
              size="compact"
              className={styles.button}
              disabled={busy || !canEdit}
              onClick={() =>
                void write(async () => {
                  const result = await api.savePersistenceNode(projectId, node.id, {
                    type: node.type,
                    name: node.name,
                    attributes: { ...node.attributes, storyEntityId: storyEntityId.trim() || null },
                    status: node.status,
                    expectedVersion: node.version,
                  });
                  onNodeUpdate(result.node);
                })
              }
            >
              関連付けを保存
            </Button>
          </details>
        </div>
      )}
    </section>
  );
}
