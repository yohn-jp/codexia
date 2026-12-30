import type { KnowledgeNode, KnowledgeNodeId, KnowledgeRelation } from '@codexia/persistence-contracts';
import { type ReactNode, useEffect, useId, useMemo, useState } from 'react';
import { api, type PersistenceNodeRead } from '../api';
import { Button } from '../ui/Button';
import { StatusMessage } from '../ui/StatusMessage';
import * as styles from './KnowledgeContextInspector.css';
import { knowledgeStatusLabel, knowledgeTypeLabel } from './knowledge-status-label';

const MAX_VISIBLE_RELATIONS = 40;
const actionButtonClass = `${styles.button} ${styles.actionButton}`;

function endpointName(id: KnowledgeNodeId, nodesById: Map<KnowledgeNodeId, KnowledgeNode>): string {
  return nodesById.get(id)?.name ?? '未取得の知識';
}

function lineStatus(status: KnowledgeRelation['status']): 'active' | 'proposed' | 'inactive' {
  if (status === 'proposed') return 'proposed';
  if (status === 'retired' || status === 'rejected') return 'inactive';
  return 'active';
}

export function KnowledgeRelationProjection({
  node,
  nodes,
  relations,
  actionsDisabled,
  onStatusChange,
  onOpenNode,
}: {
  node: KnowledgeNode;
  nodes: KnowledgeNode[];
  relations: KnowledgeRelation[];
  actionsDisabled: boolean;
  onStatusChange: (relation: KnowledgeRelation, status: KnowledgeRelation['status']) => void;
  /** Moves the reference surface to this node. */
  onOpenNode: (node: KnowledgeNode) => void;
}) {
  const uniqueElementId = useId();
  const [showInactive, setShowInactive] = useState(false);
  const [relationPage, setRelationPage] = useState(0);
  const [openNodeId, setOpenNodeId] = useState<KnowledgeNodeId | ''>('');
  const [peek, setPeek] = useState<PersistenceNodeRead | null>(null);
  const [peekError, setPeekError] = useState('');
  const [peekLoading, setPeekLoading] = useState(false);
  const [peekReload, setPeekReload] = useState(0);
  const nodesById = useMemo(() => new Map(nodes.map(candidate => [candidate.id, candidate])), [nodes]);
  const localRelations = relations.filter(relation => relation.sourceId === node.id || relation.targetId === node.id);
  const inactiveRelations = localRelations.filter(relation => relation.status === 'retired' || relation.status === 'rejected');
  const filteredRelations = localRelations.filter(
    relation => showInactive || (relation.status !== 'retired' && relation.status !== 'rejected'),
  );
  const pageCount = Math.max(1, Math.ceil(filteredRelations.length / MAX_VISIBLE_RELATIONS));
  const currentPage = Math.min(relationPage, pageCount - 1);
  const firstIndex = currentPage * MAX_VISIBLE_RELATIONS;
  const visibleRelations = filteredRelations.slice(firstIndex, firstIndex + MAX_VISIBLE_RELATIONS);
  const openNode = openNodeId ? nodesById.get(openNodeId) : undefined;

  useEffect(() => {
    if (!openNodeId || !openNode) {
      setPeek(null);
      setPeekError('');
      setPeekLoading(false);
      return;
    }
    const abort = new AbortController();
    setPeek(null);
    setPeekError('');
    setPeekLoading(true);
    void api
      .persistenceNode(node.projectId, openNodeId, abort.signal)
      .then(result => {
        if (!abort.signal.aborted) setPeek(result);
      })
      .catch((reason: unknown) => {
        if (!abort.signal.aborted) setPeekError(reason instanceof Error ? reason.message : '関係先の詳細を取得できませんでした。');
      })
      .finally(() => {
        if (!abort.signal.aborted) setPeekLoading(false);
      });
    return () => abort.abort();
  }, [node.projectId, openNodeId, openNode?.version, peekReload]);

  const renderEndpoint = (id: KnowledgeNodeId): ReactNode => {
    const candidate = nodesById.get(id);
    if (id === node.id) {
      return (
        <span className={styles.endpoint({ kind: 'selected' })} aria-current="true">
          <strong className={styles.endpointTitle}>{node.name}</strong>
          <small className={styles.endpointMeta}>{knowledgeTypeLabel(node.type)} · 表示中</small>
        </span>
      );
    }
    if (!candidate) {
      return (
        <span className={styles.endpoint({ kind: 'missing' })}>
          <strong className={styles.endpointTitle}>{endpointName(id, nodesById)}</strong>
          <small className={styles.endpointMeta}>この作品の取得済み一覧にありません</small>
          <code className={styles.endpointMeta}>{id}</code>
        </span>
      );
    }
    return (
      <Button
        tone="outline"
        size="control"
        className={styles.endpoint({ kind: 'link' })}
        type="button"
        aria-label={`関係先の詳細を表示: ${candidate.name} · ${knowledgeTypeLabel(candidate.type)} · ${candidate.id}`}
        aria-expanded={openNodeId === id}
        aria-controls={openNodeId === id ? 'kci-neighbor-detail' : undefined}
        onClick={() => setOpenNodeId(current => (current === id ? '' : id))}
      >
        <strong className={styles.endpointTitle}>{candidate.name}</strong>
        <small className={styles.endpointMeta}>
          {knowledgeTypeLabel(candidate.type)} · {knowledgeStatusLabel(candidate.status)}
        </small>
      </Button>
    );
  };

  return (
    <>
      <div className={styles.graphIntro}>
        <p className={styles.graphIntroText}>矢印は保存された関係の向きです。確定・候補は状態名と線の形でも区別します。</p>
        {inactiveRelations.length > 0 && (
          <Button
            type="button"
            tone="quiet"
            size="compact"
            className={styles.button}
            aria-expanded={showInactive}
            onClick={() => {
              setShowInactive(current => !current);
              setRelationPage(0);
            }}
          >
            {showInactive ? '退役・却下を隠す' : `退役・却下も表示 · ${inactiveRelations.length}件`}
          </Button>
        )}
      </div>

      {visibleRelations.length === 0 ? (
        <p className={styles.empty}>
          {localRelations.length === 0
            ? '取得済みの直接関係はありません。関係一覧から追加できます。'
            : '表示できる関係はありません。退役・却下済みの関係を確認できます。'}
        </p>
      ) : (
        <ul className={styles.list} aria-label={`${node.name}の直接関係`}>
          {visibleRelations.map(relation => {
            const source = nodesById.get(relation.sourceId);
            const target = nodesById.get(relation.targetId);
            const relationStatus = knowledgeStatusLabel(relation.status);
            return (
              <li className={`kci__graph-row ${styles.graphRow}`} data-status={relation.status} key={relation.id}>
                <span className={styles.visuallyHidden}>
                  {endpointName(relation.sourceId, nodesById)}から{relation.type}を通って{endpointName(relation.targetId, nodesById)}へ
                </span>
                <div className={styles.graphPair}>
                  <div className={styles.graphSide}>{renderEndpoint(relation.sourceId)}</div>
                  <div
                    className={styles.graphEdge}
                    role="img"
                    aria-label={`${endpointName(relation.sourceId, nodesById)}から${endpointName(relation.targetId, nodesById)}へ: ${relation.type}`}
                  >
                    <span className={styles.graphEdgeLabel}>{relation.type}</span>
                    <span className={styles.graphLine({ status: lineStatus(relation.status) })} aria-hidden="true">
                      <span className={styles.graphArrow}>→</span>
                    </span>
                  </div>
                  <div className={styles.graphSide}>{renderEndpoint(relation.targetId)}</div>
                </div>
                <div className={styles.relationMeta}>
                  <span>{relationStatus}</span>
                  {relation.validity && Object.keys(relation.validity).length > 0 && (
                    <details className={styles.technical}>
                      <summary className={styles.technicalSummary}>有効範囲</summary>
                      <pre className={styles.codeBlock}>{JSON.stringify(relation.validity, null, 2)}</pre>
                    </details>
                  )}
                  {relation.attributes && Object.keys(relation.attributes).length > 0 && (
                    <details className={styles.technical}>
                      <summary className={styles.technicalSummary}>追加属性</summary>
                      <pre className={styles.codeBlock}>{JSON.stringify(relation.attributes, null, 2)}</pre>
                    </details>
                  )}
                </div>
                {relation.status === 'proposed' && (
                  <div className={styles.actions}>
                    <Button
                      type="button"
                      size="compact"
                      className={actionButtonClass}
                      disabled={actionsDisabled}
                      onClick={() => onStatusChange(relation, 'confirmed')}
                    >
                      関係を確定
                    </Button>
                    <Button
                      type="button"
                      tone="quiet"
                      size="compact"
                      className={actionButtonClass}
                      disabled={actionsDisabled}
                      onClick={() => onStatusChange(relation, 'rejected')}
                    >
                      関係を却下
                    </Button>
                  </div>
                )}
                {relation.status === 'confirmed' && (
                  <div className={styles.actions}>
                    <Button
                      type="button"
                      tone="quiet"
                      size="compact"
                      className={actionButtonClass}
                      disabled={actionsDisabled}
                      onClick={() => onStatusChange(relation, 'retired')}
                    >
                      関係を退役
                    </Button>
                  </div>
                )}
                {(!source || !target) && (
                  <p className={styles.graphNote}>相手の知識は現在の一覧に含まれていません。IDから別のノードを推定していません。</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {pageCount > 1 && (
        <nav className={styles.actions} aria-label="取得済み関係のページ">
          <Button
            type="button"
            tone="quiet"
            size="compact"
            className={actionButtonClass}
            disabled={currentPage === 0}
            onClick={() => setRelationPage(currentPage - 1)}
          >
            前の関係
          </Button>
          <span role="status">
            {firstIndex + 1}–{firstIndex + visibleRelations.length} / {filteredRelations.length}件（取得済み）
          </span>
          <Button
            type="button"
            tone="quiet"
            size="compact"
            className={actionButtonClass}
            disabled={currentPage + 1 >= pageCount}
            onClick={() => setRelationPage(currentPage + 1)}
          >
            次の関係
          </Button>
        </nav>
      )}

      {openNode != null && (
        <section
          id={`${uniqueElementId}-kci-neighbor-detail`}
          className={styles.neighbor}
          aria-label={`${openNode.name}の読み取り専用詳細`}
          aria-live="polite"
        >
          <header className={styles.neighborHeading}>
            <div className={styles.headingCopy}>
              <p className={styles.kicker}>関係先 · 読み取り専用</p>
              <h5 className={styles.headingTitle}>{openNode.name}</h5>
            </div>
            <Button type="button" tone="quiet" size="compact" className={styles.button} onClick={() => setOpenNodeId('')}>
              閉じる
            </Button>
          </header>
          <p className={styles.guidance}>知識一覧の選択と編集状態は変わっていません。</p>
          <Button type="button" tone="outline" size="compact" className={styles.button} onClick={() => onOpenNode(openNode)}>
            この知識の詳細へ移る
          </Button>
          {Boolean(peekLoading) && (
            <p className={styles.loading} role="status">
              関係先の詳細を読み込んでいます。
            </p>
          )}
          {Boolean(peekError) && (
            <div className={styles.alert} role="alert">
              <StatusMessage tone="error">{peekError}</StatusMessage>
              <Button
                type="button"
                tone="quiet"
                size="compact"
                className={styles.button}
                onClick={() => setPeekReload(current => current + 1)}
              >
                関係先を再読み込み
              </Button>
            </div>
          )}
          {peek != null && (
            <>
              <dl className={styles.facts}>
                <div className={styles.factRow}>
                  <dt className={styles.factTerm}>種類</dt>
                  <dd className={styles.factValue}>{knowledgeTypeLabel(peek.node.type)}</dd>
                </div>
                <div className={styles.factRow}>
                  <dt className={styles.factTerm}>状態</dt>
                  <dd className={styles.factValue}>{knowledgeStatusLabel(peek.node.status)}</dd>
                </div>
                <div className={styles.factRow}>
                  <dt className={styles.factTerm}>別名</dt>
                  <dd className={styles.factValue}>{peek.aliases.length}件</dd>
                </div>
                <div className={styles.factRow}>
                  <dt className={styles.factTerm}>関係</dt>
                  <dd className={styles.factValue}>{peek.relations.length}件</dd>
                </div>
              </dl>
              {peek.aliases.length > 0 && (
                <ul className={styles.neighborAliases}>
                  {peek.aliases.map(alias => (
                    <li key={alias.id}>
                      {alias.surface} · {knowledgeStatusLabel(alias.status)}
                    </li>
                  ))}
                </ul>
              )}
              <details className={styles.technical}>
                <summary className={styles.technicalSummary}>保存済み属性</summary>
                <pre className={styles.codeBlock}>{JSON.stringify(peek.node.attributes, null, 2)}</pre>
              </details>
              <details className={styles.technical}>
                <summary className={styles.technicalSummary}>関係一覧</summary>
                <ul>
                  {peek.relations.map(relation => (
                    <li key={relation.id}>
                      {endpointName(relation.sourceId, nodesById)} → {relation.type} → {endpointName(relation.targetId, nodesById)} ·{' '}
                      {knowledgeStatusLabel(relation.status)}
                    </li>
                  ))}
                </ul>
              </details>
            </>
          )}
        </section>
      )}
    </>
  );
}
