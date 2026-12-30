import type { SnapshotId } from '@codexia/contracts';
import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import type { PersistenceAnchorView } from '../../api';
import { useWorkAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { Select, TextInput } from '../../ui/Field';
import { fieldHeading } from '../../ui/field.css';
import { visuallyHidden } from '../../ui/visually-hidden.css';
import { ActiveEvidence } from '../ActiveTextViews';
import type { WorkspaceAuthoringCoordinator } from '../authoring-composition';
import { orphanedLabel } from '../evidence-source';
import { KnowledgeContextInspector } from '../KnowledgeContextInspector';
import { knowledgeStatusLabel, knowledgeTypeLabel } from '../knowledge-status-label';
import { persistenceLabels } from '../labels';
import * as knowledgeStyle from '../PersistenceKnowledge.css';
import * as linkActions from '../PersistenceLinkActions.css';
import * as noticeStyle from '../PersistenceNotice.css';
import { ProposalMarker } from '../proposals/SubjectProposals';
import { StorySubjectDetail, StorySubjectList, storyName, storyTypeLabel } from '../subject/StorySubjects';
import { SubjectTabs } from '../subject/SubjectTabs';
import { linkedKnowledge, soleKnowledgeSubject, soleStorySubject } from '../subject/subject';
import * as subjectStyle from '../subject/subject.css';
import { type StorySubject, useStoryLinks, useStoryList } from '../subject/useStorySubjects';
import type { SubjectHub } from '../subject/useSubjectHub';
import type { ActiveStructure, WorkspaceSaveProjection } from '../useAuthoringProjection';
import type { DocumentEvidence } from '../useDocumentEvidence';
import type { Knowledge } from '../useKnowledge';
import { KNOWLEDGE_QUERY_MAX_LENGTH } from '../useKnowledgeBrowse';

/** The evidence a Knowledge item or a review shows: where it is in which Revision, and the quoted text. */
export interface NodeEvidenceTarget {
  anchor: Pick<PersistenceAnchorView['anchor'], 'projectId' | 'documentId' | 'revisionId' | 'fromUtf16' | 'toUtf16' | 'status'>;
  quote: string;
  quoteSource?: PersistenceAnchorView['quoteSource'];
}

/** One identity for "not read", so that the reads derived from the evidence are not repeated on each render. */
const noEvidence: PersistenceAnchorView[] = [];

/** The landmark of the knowledge panel. The workspace places the knowledge and the evidence sections in it. */
export function KnowledgePanel({ children }: { children: ReactNode }) {
  return (
    <aside className={`pg-knowledge ${knowledgeStyle.aside}`} aria-label="知識と根拠">
      {children}
    </aside>
  );
}

/**
 * The knowledge of the work: candidates, search, the selected node's inspector and the evidence linked to it. The
 * reads and writes belong to the Knowledge feature; a chosen evidence is opened through the workspace's command.
 */
/** What the reference surface needs from the workspace to show Story entities; null without the Story module. */
export interface StorySurface {
  snapshot: SnapshotId | null;
  sceneOpener: (scene: StorySubject) => (() => void) | null;
  onEdit: (entityId: string) => void;
}

export function KnowledgeSection({
  idPrefix,
  project,
  projectId,
  knowledge,
  selectedNodeEvidence,
  documents,
  outlineReadyProject,
  outlineError,
  active,
  saveProjection,
  hasConflict,
  selectedEvidenceId,
  documentEvidence,
  openNodeEvidence,
  onReturnToManuscript,
  hub,
  story,
  termReference,
}: {
  hub: SubjectHub;
  story: StorySurface | null;
  /** The reference document of the manuscript term that led here, if any. */
  termReference: (() => void) | null;
  idPrefix: string;
  project: { id: string; version: number } | null;
  projectId: string;
  knowledge: Knowledge;
  selectedNodeEvidence: PersistenceAnchorView[] | null;
  documents: PersistenceDocument[];
  outlineReadyProject: string;
  outlineError: string;
  active: ActiveStructure | null;
  saveProjection: WorkspaceSaveProjection;
  hasConflict: boolean;
  selectedEvidenceId: string;
  documentEvidence: Pick<DocumentEvidence, 'savedAnchors' | 'issue' | 'reload' | 'ensureRevision' | 'reloadAfterNodeConfirmation'>;
  openNodeEvidence: (item: NodeEvidenceTarget) => Promise<void>;
  onReturnToManuscript?: () => void;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  const filtered = Boolean(knowledge.query || knowledge.typeFilter || knowledge.statusFilter);
  const { nodes, nodeId, selectedNode } = knowledge;
  const { canWrite } = useWorkAccess(projectId);
  const document = active?.document.projectId === selectedNode?.projectId ? active?.document : undefined;
  const storyList = useStoryList(projectId, story?.snapshot ?? null);
  const storyLinks = useStoryLinks(projectId, story?.snapshot ?? null);
  const storyById = useMemo(
    () => new Map((storyList.state === 'ready' ? storyList.data : []).map(entity => [entity.id, entity])),
    [storyList],
  );
  const associations = story && storyLinks.state === 'ready' ? storyLinks.data : { links: [], complete: false };
  const { links } = associations;
  const { subject, tab, replace } = hub;
  const storyEntityId = story && subject?.kind === 'story' ? subject.id : '';
  // An entity with one explicit association is the same subject as that Knowledge: one detail shows both.
  const sameKnowledge = storyEntityId ? soleKnowledgeSubject(associations, storyEntityId) : null;
  useEffect(() => {
    if (sameKnowledge) replace({ kind: 'knowledge', id: sameKnowledge });
  }, [sameKnowledge]);
  const linkedEntityIds = subject?.kind === 'knowledge' ? (links.find(link => link.knowledgeId === subject.id)?.storyEntityIds ?? []) : [];
  const soleEntityId = subject?.kind === 'knowledge' ? soleStorySubject(associations, subject.id) : null;
  const linkedEntity = soleEntityId ? storyById.get(soleEntityId) : undefined;
  const storyOnly = storyEntityId && !sameKnowledge ? storyById.get(storyEntityId) : undefined;
  const shownEntity = storyOnly ?? linkedEntity;
  const openStory = (entityId: string) => hub.open({ kind: 'story', id: entityId });
  const linkedName = (id: string): string => {
    const entity = storyById.get(id);
    return entity ? storyName(entity) : id;
  };
  const storyOptions = useMemo(
    () =>
      [...storyById.values()]
        .filter(entity => !['manuscript', 'volume', 'chapter', 'scene'].includes(entity.type))
        .map(entity => ({ id: entity.id, label: `${storyName(entity)}（${storyTypeLabel(entity.type)}）` })),
    [storyById],
  );
  const storyDetail = (entity: StorySubject) =>
    story && (
      <StorySubjectDetail
        projectId={projectId}
        snapshot={story.snapshot}
        entity={entity}
        entities={storyById}
        tab={tab}
        onOpen={openStory}
        sceneOpener={story.sceneOpener}
        onEdit={story.onEdit}
      />
    );
  return (
    <section className={knowledgeStyle.panel}>
      <h2 className={knowledgeStyle.heading}>作品内の知識</h2>
      <details className="pg-knowledge-tools">
        <summary className={knowledgeStyle.summary}>知識候補を追加・根拠に指定</summary>
        {Boolean(canWrite) && (
          <form className={knowledgeStyle.form} data-ux-control="KNO-01.B" onSubmit={event => void knowledge.create.submit(event)}>
            <label className={knowledgeStyle.label} htmlFor={`${idPrefix}-pg-knowledge-name`}>
              知識候補を追加
            </label>
            <TextInput
              id={`${idPrefix}-pg-knowledge-name`}
              value={knowledge.create.name}
              onChange={event => knowledge.create.setName(event.target.value)}
              maxCodePoints={512}
              required
              disabled={knowledge.create.pending || knowledge.create.uncertain}
              placeholder="人物・場所・用語"
            />
            <label className={knowledgeStyle.label} htmlFor={`${idPrefix}-pg-knowledge-type`}>
              種類
            </label>
            <Select
              className={knowledgeStyle.select}
              id={`${idPrefix}-pg-knowledge-type`}
              value={knowledge.create.type}
              onChange={event => knowledge.create.setType(event.target.value)}
              disabled={knowledge.create.pending || knowledge.create.uncertain}
            >
              <option value="person">人物</option>
              <option value="place">場所</option>
              <option value="event">出来事</option>
              <option value="setting">設定</option>
              <option value="term">用語</option>
            </Select>
            <Button
              tone="outline"
              size="control"
              type="submit"
              disabled={!project || !knowledge.create.name.trim() || knowledge.create.pending}
            >
              {knowledge.create.pending ? '保存中…' : knowledge.create.uncertain ? '保存結果を再確認' : persistenceLabels.saveCandidate}
            </Button>
          </form>
        )}
        <label className={knowledgeStyle.label} htmlFor={`${idPrefix}-pg-knowledge-target`}>
          本文の根拠の知識先
        </label>
        <Select
          className={knowledgeStyle.select}
          id={`${idPrefix}-pg-knowledge-target`}
          value={nodeId}
          onChange={event => {
            const selectedId = event.target.value;
            knowledge.select(nodes.find(item => item.id === selectedId && item.projectId === projectId) ?? null, selectedId);
          }}
          disabled={nodes.length === 0 && !selectedNode}
        >
          <option value="">知識を選択</option>
          {selectedNode && !nodes.some(item => item.id === selectedNode.id) && (
            <option value={selectedNode.id}>{selectedNode.name} · 選択中</option>
          )}
          {nodes.map(node => (
            <option key={node.id} value={node.id}>
              {node.name} · {knowledgeStatusLabel(node.status)}
            </option>
          ))}
        </Select>
      </details>
      {Boolean(knowledge.create.error) && (
        <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
          {knowledge.create.error}
        </p>
      )}
      <search aria-label="知識を検索・絞り込み">
        <form className={knowledgeStyle.form} onSubmit={event => event.preventDefault()}>
          <div className={fieldHeading}>
            <label className={knowledgeStyle.label} htmlFor={`${idPrefix}-pg-knowledge-search`}>
              名前または別名で検索
            </label>
            {onReturnToManuscript ? (
              <Button type="button" tone="ghost" size="inline" onClick={onReturnToManuscript}>
                本文へ戻る
              </Button>
            ) : null}
          </div>
          <TextInput
            id={`${idPrefix}-pg-knowledge-search`}
            ref={searchInput}
            data-ux-control="KNO-01.A"
            type="search"
            maxCodePoints={KNOWLEDGE_QUERY_MAX_LENGTH}
            value={knowledge.query}
            onChange={event => knowledge.setQuery(event.target.value)}
          />
          <div className={knowledgeStyle.filters}>
            <div>
              <label className={knowledgeStyle.label} htmlFor={`${idPrefix}-pg-knowledge-filter-type`}>
                種類で絞り込み
              </label>
              <Select
                className={knowledgeStyle.select}
                id={`${idPrefix}-pg-knowledge-filter-type`}
                value={knowledge.typeFilter}
                onChange={event => knowledge.setTypeFilter(event.target.value)}
              >
                <option value="">すべての種類</option>
                <option value="person">人物</option>
                <option value="place">場所</option>
                <option value="event">出来事</option>
                <option value="setting">設定</option>
                <option value="term">用語</option>
                <option value="organization">組織</option>
                <option value="item">道具</option>
                <option value="thread">伏線</option>
                {knowledge.extraTypes
                  .filter(type => !['organization', 'item', 'thread'].includes(type))
                  .map(type => (
                    <option key={type} value={type}>
                      {type}
                    </option>
                  ))}
              </Select>
            </div>
            <div>
              <label className={knowledgeStyle.label} htmlFor={`${idPrefix}-pg-knowledge-filter-status`}>
                状態で絞り込み
              </label>
              <Select
                className={knowledgeStyle.select}
                id={`${idPrefix}-pg-knowledge-filter-status`}
                value={knowledge.statusFilter}
                onChange={event => knowledge.setStatusFilter(event.target.value)}
              >
                <option value="">すべての状態</option>
                <option value="confirmed">作者確定</option>
                <option value="proposed">未確認候補</option>
                <option value="retired">退役</option>
              </Select>
            </div>
          </div>
          {filtered && (
            <Button
              type="button"
              tone="quiet"
              size="compact"
              onClick={() => {
                knowledge.setQuery('');
                knowledge.setTypeFilter('');
                knowledge.setStatusFilter('');
                searchInput.current?.focus();
              }}
            >
              検索条件をクリア
            </Button>
          )}
        </form>
      </search>
      <p
        className={
          !knowledge.listLoading && !knowledge.listError && knowledge.complete && nodes.length > 0 ? visuallyHidden : knowledgeStyle.note
        }
        role="status"
        aria-live="polite"
      >
        {knowledge.listLoading
          ? '知識を検索しています。'
          : knowledge.listError
            ? `${nodes.length}件取得済み。知識の取得に失敗しました。`
            : nodes.length === 0 && knowledge.complete
              ? filtered
                ? '条件に合う知識はありません。'
                : 'この作品にはまだ知識がありません。「知識候補を追加・根拠に指定」から追加できます。'
              : knowledge.complete
                ? `すべての絞り込み結果を取得済み（${nodes.length}件）。`
                : `${nodes.length}件取得済み。続きがあります。`}
      </p>
      <ul className={`pg-knowledge-list ${knowledgeStyle.list}`}>
        {knowledge.listLoading && nodes.length === 0 && (
          <li className={knowledgeStyle.listItem} role="status">
            知識一覧を読み込んでいます。
          </li>
        )}
        {nodes.map(node => (
          <li className={knowledgeStyle.listItem} key={node.id}>
            <button
              type="button"
              className={`${knowledgeStyle.item} ${node.id === nodeId ? 'is-selected' : ''}`}
              onClick={() => hub.open({ kind: 'knowledge', id: node.id }, node)}
            >
              <span>{node.name}</span>
              <small className={knowledgeStyle.meta}>
                <span>{knowledgeTypeLabel(node.type)}</span>
                <span>{knowledgeStatusLabel(node.status)}</span>
              </small>
            </button>
            <ProposalMarker subject={{ kind: 'knowledge', id: node.id }} label={node.name} />
            {canWrite && node.status === 'proposed' && (
              <Button
                tone="outline"
                size="control"
                type="button"
                onClick={async () => {
                  if (await knowledge.confirm(node)) await documentEvidence.reloadAfterNodeConfirmation(node.projectId, node.id);
                }}
              >
                内容を確認して確定
              </Button>
            )}
          </li>
        ))}
      </ul>
      {Boolean(knowledge.nextCursor) && (
        <Button tone="outline" size="control" type="button" onClick={knowledge.loadMore} disabled={knowledge.pageLoading}>
          {knowledge.pageLoading ? '読み込み中…' : persistenceLabels.loadMoreKnowledge}
        </Button>
      )}
      {Boolean(knowledge.writeError) && (
        <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
          {knowledge.writeError}
        </p>
      )}
      {Boolean(knowledge.listError) && (
        <div className={`pg-alert ${noticeStyle.alert}`} role="alert">
          <p>知識一覧を読み込めませんでした。{knowledge.listError}</p>
          <Button tone="outline" size="control" type="button" onClick={() => knowledge.refresh()} disabled={knowledge.listLoading}>
            再試行
          </Button>
        </div>
      )}
      {story ? (
        <StorySubjectList
          read={storyList}
          links={storyLinks}
          query={knowledge.query}
          typeFilter={knowledge.typeFilter}
          statusFilter={knowledge.statusFilter}
          selectedId={storyEntityId}
          onOpen={openStory}
        />
      ) : null}
      {/* One element names the subject shown, so that a surface beside it can find its canonical identity. */}
      <div data-subject-kind={subject?.kind} data-subject-id={subject?.id}>
        {subject !== null && (
          <div className={subjectStyle.header}>
            {hub.canGoBack ? (
              <Button type="button" tone="ghost" size="compact" onClick={hub.back}>
                前の対象へ戻る
              </Button>
            ) : null}
            {storyOnly ? <h3 className={subjectStyle.title}>{storyName(storyOnly)}</h3> : null}
            {subject.kind === 'knowledge' && (
              <ProposalMarker
                subject={{ kind: 'knowledge', id: subject.id }}
                label={selectedNode?.id === subject.id ? selectedNode.name : 'この知識'}
              />
            )}
            {shownEntity?.filePath !== undefined && (
              <ProposalMarker subject={{ kind: 'story-artifact', id: shownEntity.filePath }} label={storyName(shownEntity)} />
            )}
            {termReference && subject.kind === 'knowledge' && (
              <Button type="button" tone="ghost" size="compact" onClick={termReference}>
                用語の参照文書を開く
              </Button>
            )}
          </div>
        )}
        {storyEntityId && !storyOnly && storyList.state === 'ready' && !sameKnowledge && (
          <p role="status">このStoryの項目は現在の版にありません。</p>
        )}
        {storyOnly ? (
          <SubjectTabs idPrefix={idPrefix} tab={tab} onTab={hub.setTab}>
            {linkedKnowledge(links, storyOnly.id).length > 0 ? (
              <div className={subjectStyle.group}>
                <p className={subjectStyle.note}>
                  {associations.complete
                    ? '関連が一対一ではありません。表示する知識を選んでください。'
                    : '知識の一覧が上限に達しているため、一対一の関連か確認できません。候補を表示します。'}
                </p>
                {linkedKnowledge(links, storyOnly.id).map(link => (
                  <Button
                    key={link.knowledgeId}
                    type="button"
                    tone="outline"
                    size="compact"
                    onClick={() => hub.open({ kind: 'knowledge', id: link.knowledgeId })}
                  >
                    知識「{link.name}」を開く
                  </Button>
                ))}
              </div>
            ) : (
              storyLinks.state === 'ready' && (
                <p className={subjectStyle.note}>
                  {associations.complete
                    ? '関連付けられた知識はありません（Storyのみ）。'
                    : '知識の一覧が上限に達しているため、関連する知識の有無を確認できません。'}
                </p>
              )
            )}
            {storyDetail(storyOnly)}
          </SubjectTabs>
        ) : null}
        {nodeId &&
          !selectedNode &&
          (knowledge.selectionError ? (
            <p className={`pg-alert ${noticeStyle.alert}`} role="alert">
              {knowledge.selectionError}
            </p>
          ) : (
            <p role="status">知識詳細を読み込んでいます。</p>
          ))}
        {selectedNode !== null && knowledge.draftKey !== null && (
          <SubjectTabs idPrefix={idPrefix} tab={tab} onTab={hub.setTab}>
            <KnowledgeContextInspector
              tab={tab}
              onOpenNode={node => hub.open({ kind: 'knowledge', id: node.id }, node)}
              storyOptions={storyOptions}
              key={knowledge.draftKey}
              node={selectedNode}
              nodes={nodes}
              draft={knowledge.draft}
              onDraftChange={knowledge.updateDraft}
              documentId={document?.id}
              revisionId={document ? active?.revision.id : undefined}
              clean={Boolean(active && !saveProjection.dirty && !hasConflict && saveProjection.save === 'saved')}
              selectedEvidenceId={selectedEvidenceId ?? ''}
              anchors={document ? documentEvidence.savedAnchors : noEvidence}
              anchorsError={document ? (documentEvidence.issue?.message ?? '') : ''}
              ensureRevision={documentEvidence.ensureRevision}
              onOpenEvidence={item => void openNodeEvidence(item)}
              onDataChanged={() => knowledge.refresh({ projectId: selectedNode.projectId })}
              onChanged={() => {
                knowledge.reloadSelected({ projectId: selectedNode.projectId, nodeId: selectedNode.id });
                void documentEvidence.reload({ projectId: selectedNode.projectId });
              }}
              detail={knowledge.detail}
              linked={knowledge.linkedEvidence ?? noEvidence}
              projectVersion={project?.version}
              readError={knowledge.detailError || knowledge.evidenceError}
              documents={outlineReadyProject === projectId ? documents : null}
              documentsError={outlineError}
              onNodeUpdate={knowledge.nodeChanged}
              onMerge={(target, source) => knowledge.merged(target, source)}
            />
            <section hidden={tab !== 'appearances'} className={knowledgeStyle.nested} aria-label={persistenceLabels.nodeEvidence}>
              <h3>{selectedNode.name}の根拠</h3>
              {Boolean(knowledge.evidenceError) && <p role="alert">{knowledge.evidenceError}</p>}
              {!knowledge.evidenceError && selectedNodeEvidence === null && <p role="status">根拠を読み込んでいます。</p>}
              {selectedNodeEvidence?.length === 0 && <p className={knowledgeStyle.note}>この知識にリンクされた根拠はありません。</p>}
              <ul className={`pg-node-evidence-list ${knowledgeStyle.list}`}>
                {selectedNodeEvidence?.map(item => {
                  const { anchor, quote } = item;
                  const link = item.mentions.find(({ link }) => link.nodeId === selectedNode.id)?.link;
                  const title = documents.find(document => document.id === anchor.documentId)?.title;
                  const status =
                    anchor.status === 'confirmed'
                      ? '確認済みの根拠'
                      : anchor.status === 'orphaned'
                        ? orphanedLabel(anchor.fromUtf16, anchor.toUtf16)
                        : anchor.status === 'needs_review'
                          ? '位置の再確認が必要'
                          : '確認待ち';
                  return (
                    <li className={knowledgeStyle.listItem} key={anchor.id}>
                      <button className={knowledgeStyle.item} type="button" disabled={!title} onClick={() => void openNodeEvidence(item)}>
                        <span>{title ?? '文書不明'}</span>
                        <q className={knowledgeStyle.quote}>{quote || '引用なし'}</q>
                        <small className={knowledgeStyle.meta}>
                          {link?.status === 'confirmed' ? '確定リンク' : '候補リンク'} · {status}
                          {item.quoteSource?.historical ? ' · 過去の版からの引用' : ''}
                          {item.quoteSource === null ? ' · 引用の出典を確認できません' : ''}
                        </small>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
            {linkedEntity ? storyDetail(linkedEntity) : null}
            {linkedEntityIds.length > 0 && !soleEntityId && (
              <div className={subjectStyle.group}>
                <p className={subjectStyle.note}>
                  {associations.complete
                    ? 'Storyとの関連が一対一ではありません。概要の「Storyとの明示的な関連付け」で一つに定めてください。'
                    : '知識の一覧が上限に達しているため、一対一の関連か確認できません。候補を表示します。'}
                </p>
                {linkedEntityIds.map(id => (
                  <Button key={id} type="button" tone="outline" size="compact" onClick={() => openStory(id)}>
                    {linkedName(id)}を開く
                  </Button>
                ))}
              </div>
            )}
          </SubjectTabs>
        )}
      </div>
    </section>
  );
}

/** The 本文の根拠s of the open Revision, and linking one to the selected Knowledge. */
export function EvidenceSection({
  coordinator,
  active,
  selectedNode,
  documentEvidence,
  sessionBlocked,
  selectedEvidenceId,
  setSelectedEvidenceId,
  knowledge,
  linkKnowledge,
}: {
  coordinator: WorkspaceAuthoringCoordinator;
  active: ActiveStructure | null;
  selectedNode: Knowledge['selectedNode'];
  documentEvidence: Pick<DocumentEvidence, 'loading' | 'issue' | 'retry'>;
  sessionBlocked: boolean;
  selectedEvidenceId: string;
  setSelectedEvidenceId: (id: string) => void;
  knowledge: Pick<Knowledge, 'select'>;
  linkKnowledge: (anchorId: string, status: 'proposed' | 'confirmed') => Promise<void>;
}) {
  const { canWrite } = useWorkAccess(active?.document.projectId ?? '');
  return (
    <section className={knowledgeStyle.panel} aria-busy={documentEvidence.loading}>
      <h2 className={knowledgeStyle.heading}>本文の根拠</h2>
      {!active && <p className={knowledgeStyle.note}>文書を開くと、この作品の知識と根拠を利用できます。</p>}
      {Boolean(documentEvidence.loading) && <p className={knowledgeStyle.note}>本文の根拠を読み込んでいます。</p>}
      {!documentEvidence.loading && documentEvidence.issue && (
        <div className={`pg-alert ${noticeStyle.alert}`}>
          <p>本文の根拠を取得できませんでした。{documentEvidence.issue.message}</p>
          <Button tone="outline" size="control" type="button" disabled={sessionBlocked} onClick={() => documentEvidence.retry()}>
            本文の根拠を再試行
          </Button>
        </div>
      )}
      {active !== null && (
        <ActiveEvidence coordinator={coordinator}>
          {evidence => (
            <>
              {!documentEvidence.loading && !documentEvidence.issue && evidence.anchors.length === 0 && (
                <p className={knowledgeStyle.note}>このRevisionに本文の根拠はありません。本文で範囲を選び、作成してください。</p>
              )}
              {evidence.anchors.length > 0 && (
                <ul className={`pg-evidence-list ${knowledgeStyle.list}`}>
                  {evidence.anchors.map(anchor => (
                    <li className={knowledgeStyle.listItem} key={anchor.id}>
                      <button
                        type="button"
                        className={`${knowledgeStyle.item} ${selectedEvidenceId === anchor.id ? 'is-selected' : ''}`}
                        onClick={() => setSelectedEvidenceId(anchor.id)}
                      >
                        <q className={knowledgeStyle.quote}>{anchor.quote || '引用位置を確認できません'}</q>
                        <small className={knowledgeStyle.meta}>
                          {anchor.status === 'current'
                            ? '現在のRevision'
                            : anchor.status === 'proposed'
                              ? '確認待ち'
                              : anchor.status === 'needs_review'
                                ? '再確認が必要'
                                : anchor.status === 'orphaned'
                                  ? orphanedLabel(anchor.from, anchor.to)
                                  : 'Revision不一致'}
                        </small>
                      </button>
                      {(anchor.targets ?? (anchor.target ? [anchor.target] : [])).map(target => (
                        <p className={knowledgeStyle.paragraph} key={target.id}>
                          確定先: {target.label}{' '}
                          <Button tone="outline" size="control" type="button" onClick={() => knowledge.select(null, target.id)}>
                            知識の根拠を表示
                          </Button>
                        </p>
                      ))}
                      {anchor.candidates?.map(candidate => (
                        <p className={knowledgeStyle.paragraph} key={candidate.id}>
                          候補: {candidate.label}
                        </p>
                      ))}
                      {canWrite && anchor.status === 'current' && selectedNode && (
                        <div className={`pg-link-actions ${linkActions.row}`}>
                          <Button tone="outline" size="inline" type="button" onClick={() => void linkKnowledge(anchor.id, 'proposed')}>
                            候補としてリンク
                          </Button>
                          <Button
                            tone="outline"
                            size="inline"
                            type="button"
                            data-ux-control="KNO-02.B"
                            disabled={selectedNode.status !== 'confirmed'}
                            onClick={() => void linkKnowledge(anchor.id, 'confirmed')}
                          >
                            知識リンクを確定
                          </Button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </ActiveEvidence>
      )}
    </section>
  );
}
