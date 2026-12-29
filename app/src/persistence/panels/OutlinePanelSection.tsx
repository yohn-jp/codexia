import { DOCUMENT_TITLE_MAX_LENGTH } from '@codexia/contracts';
import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { type Ref, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { formatHandoffHint, mergeContinueCandidates } from '../../resume/continueCandidates';
import type { RecentActivityResumeState } from '../../resume/useRecentActivityResume';
import { useWorkAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { Select, TextInput } from '../../ui/Field';
import { visuallyHidden } from '../../ui/visually-hidden.css';
import { DocumentOutlineTree, type OutlineTreeDocument } from '../DocumentOutlineTree';
import { persistenceLabels } from '../labels';
import { OutlineActions } from '../OutlineActions';
import { documentKindLabel, type OutlineDocument, outlineAncestors } from '../outline-projection';
import * as libraryStyle from '../PersistenceLibrary.css';
import * as noticeStyle from '../PersistenceNotice.css';
import type { ActiveStructure } from '../useAuthoringProjection';
import type { DocumentStructureUpdate } from '../useDocumentStructure';
import type { ContinuePosition } from '../useManuscriptNavigation';
import type { Outline } from '../useOutline';
import type { WorkCreation } from '../useWorkCreation';

/** What the host may focus in the outline half: the way into the panel, and the document creation form. */
export interface OutlinePanelHandle {
  focusEntry(): HTMLElement | undefined;
  openCreation(): HTMLElement | undefined;
}

/**
 * The outline half of the library panel: the way back into the writing, the outline tree, adding a document and
 * changing the structure of the selected one. The document list and its view state belong to the Outline feature,
 * the commands to the structure and creation features, and the selection to the Coordinator; this shows them.
 */
export function OutlinePanelSection({
  idPrefix,
  project,
  loading,
  authorScope,
  projectId,
  documentId,
  reading,
  documents,
  outline,
  outlineError,
  documentOutline,
  zoomAncestors,
  zoomNode,
  hasProjectMatches,
  outlineTreeItems,
  outlineFocusId,
  resume,
  active,
  canCreateDocument,
  creation,
  handle,
  selectDocument,
  revealHeading,
  editStructure,
}: {
  idPrefix: string;
  project: { id: string; title: string };
  loading: boolean;
  authorScope: string;
  projectId: string;
  documentId: string;
  reading: boolean;
  documents: readonly PersistenceDocument[];
  outline: Pick<Outline, 'view' | 'readyProject' | 'refresh'>;
  outlineError: string;
  documentOutline: readonly OutlineDocument[];
  zoomAncestors: readonly OutlineDocument[];
  zoomNode: OutlineDocument | null;
  hasProjectMatches: boolean;
  outlineTreeItems: OutlineTreeDocument[];
  outlineFocusId: string | null;
  resume: RecentActivityResumeState;
  active: ActiveStructure | null;
  canCreateDocument: boolean;
  creation: Pick<
    WorkCreation,
    | 'createDocument'
    | 'documentTitle'
    | 'setDocumentTitle'
    | 'documentKind'
    | 'setDocumentKind'
    | 'newDocumentParent'
    | 'setNewDocumentParent'
  >;
  handle?: Ref<OutlinePanelHandle>;
  selectDocument: (id: string, position?: ContinuePosition) => Promise<boolean>;
  revealHeading: (documentId: string, offset: number) => void;
  editStructure: (update: DocumentStructureUpdate, remove?: boolean, requestedDocumentId?: string) => Promise<void>;
}) {
  const searching = outline.view.query.trim().length > 0;
  const noResults = searching && !loading && !outlineError && outline.readyProject === projectId && outlineTreeItems.length === 0;
  const { createDocument, documentTitle, setDocumentTitle, documentKind, setDocumentKind, newDocumentParent, setNewDocumentParent } =
    creation;
  const [action, setAction] = useState<{ projectId: string; documentId: string } | null>(null);
  const openActions = (id: string) => setAction({ projectId, documentId: id });
  const target = action?.projectId === projectId && documents.find(item => item.id === action.documentId && item.projectId === projectId);
  const root = useRef<HTMLElement>(null);
  const { canWrite } = useWorkAccess(projectId);
  const searchInput = useRef<HTMLInputElement>(null);
  const creationDetails = useRef<HTMLDetailsElement>(null);
  const creationInput = useRef<HTMLInputElement>(null);
  const projectRef = useRef(projectId);
  useLayoutEffect(() => {
    projectRef.current = projectId;
    // Imported copies may retain document IDs. A vanished target or a changed work ends this intent.
    if (action && !target) setAction(null);
  }, [action, projectId, target]);
  const focusEntry = useCallback(
    () => root.current?.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"]') ?? searchInput.current ?? undefined,
    [],
  );
  async function editStructureRetainingFocus(update: DocumentStructureUpdate, id: string): Promise<void> {
    const panel = root.current;
    const focused = document.activeElement;
    const ownedFocus = focused instanceof HTMLElement && Boolean(panel?.contains(focused));
    await editStructure(update, false, id);
    // The native dialog restores its opener on close. A moved/filtered row may then be unmounted.
    if (!ownedFocus) return;
    requestAnimationFrame(() => {
      if (projectRef.current === projectId && root.current === panel && !focused.isConnected && document.activeElement === document.body)
        focusEntry()?.focus();
    });
  }
  useImperativeHandle(
    handle,
    () => ({
      focusEntry,
      openCreation: () => {
        if (!creationDetails.current) return undefined;
        creationDetails.current.open = true;
        return creationInput.current ?? undefined;
      },
    }),
    [focusEntry],
  );
  return (
    <section className={libraryStyle.panel} ref={root}>
      <h2 className={libraryStyle.heading}>目次</h2>
      <details className="pg-library-continue">
        <summary className={libraryStyle.summary}>続きを開く</summary>
        <section className={libraryStyle.continuePanel} aria-label="続きから">
          {Boolean(resume.error) && <p role="status">再開位置を同期できません: {resume.error}</p>}
          {mergeContinueCandidates(
            resume.localWriting,
            resume.items,
            { documents },
            {
              identity: {
                authorScope,
                projectScopeKey: projectId,
                projectId,
                documentId,
                viewTarget: reading ? 'reading' : 'writing',
              },
              snapshotIdentityKey: resume.snapshotIdentityKey,
            },
          ).map(candidate => {
            const title = documents.find(item => item.id === candidate.sceneId)?.title ?? candidate.sceneId;
            const path = outlineAncestors(documentOutline, candidate.sceneId)
              ?.map(item => item.title)
              .join(' › ');
            const contextId = `${idPrefix}-resume-${candidate.sceneId}`;
            const handoff = formatHandoffHint(candidate.deviceType, candidate.updatedAt, resume.itemsReadAtMs, resume.deviceType);
            return (
              <p key={candidate.sceneId} className={libraryStyle.continueItem}>
                <span id={contextId} className={libraryStyle.continueContext}>
                  {path ? <small className={libraryStyle.continueMeta}>{path}</small> : null}
                  <strong>{title}</strong>
                </span>
                {handoff ? <small className={libraryStyle.continueMeta}>{handoff}</small> : null}
                <span className={libraryStyle.continueActions}>
                  <Button
                    aria-describedby={contextId}
                    tone="outline"
                    size="control"
                    type="button"
                    onClick={() =>
                      void selectDocument(candidate.sceneId, {
                        kind: 'writing',
                        cursorSentenceIndex: candidate.sentenceOffset,
                        scrollTop: candidate.scrollTop ?? 0,
                        textHash: candidate.textHash,
                        remoteRevisionId: candidate.baseRevisionId,
                      })
                    }
                  >
                    続きを書く
                  </Button>
                  {candidate.pageIndex !== null && (
                    <Button
                      aria-describedby={contextId}
                      tone="outline"
                      size="control"
                      type="button"
                      onClick={() => void selectDocument(candidate.sceneId, { kind: 'reading' })}
                    >
                      {persistenceLabels.readDocument}
                    </Button>
                  )}
                </span>
              </p>
            );
          })}
        </section>
      </details>
      {Boolean(outlineError) && (
        <div className={`pg-alert ${noticeStyle.alert}`} role="alert">
          <p>{outlineError}</p>
          <Button
            tone="outline"
            size="control"
            type="button"
            onClick={() => {
              // The read clears the message and this button with it, so focus moves to a control that stays.
              searchInput.current?.focus();
              outline.refresh();
            }}
          >
            目次を再取得
          </Button>
        </div>
      )}
      {!outlineError && documents.length >= 999 && <p>現在の作品構成上限に達しています。文書を追加できません。</p>}
      <label className={`pg-outline-search ${visuallyHidden}`} htmlFor={`${idPrefix}-pg-outline-search`}>
        構成を検索
      </label>
      <input
        type="search"
        id={`${idPrefix}-pg-outline-search`}
        ref={searchInput}
        className={libraryStyle.searchInput}
        data-ux-control="OUT-01.A"
        value={outline.view.query}
        onChange={event => outline.view.setQuery(event.target.value)}
        placeholder="文書名を検索"
      />
      {project !== null && Boolean(outline.view.zoomRoot) && (
        <nav className={`pg-outline-breadcrumb ${libraryStyle.breadcrumb}`} aria-label="構成の階層">
          <Button
            type="button"
            tone="outline"
            size="control"
            className={libraryStyle.breadcrumbAction}
            onClick={() => {
              outline.view.setZoomRoot(null);
              searchInput.current?.focus();
            }}
          >
            全体
          </Button>
          {zoomAncestors.map(ancestor => (
            <span key={ancestor.id}>
              <span aria-hidden="true"> › </span>
              <Button tone="outline" size="control" type="button" onClick={() => outline.view.setZoomRoot(ancestor.id)}>
                {ancestor.title}
              </Button>
            </span>
          ))}
          {Boolean(zoomNode) && (
            <span>
              <span aria-hidden="true"> › </span>
              <strong>{zoomNode?.title}</strong>
            </span>
          )}
        </nav>
      )}
      {noResults ? (
        <p className={libraryStyle.searchHint} role="status">
          {zoomNode && hasProjectMatches
            ? 'この範囲にはありません。「全体」で他の巻や章の検索結果を表示できます。'
            : '一致する文書名はありません。'}
        </p>
      ) : null}
      <DocumentOutlineTree
        items={outlineTreeItems}
        documents={documents}
        selectedId={documentId}
        focusedId={outlineFocusId ?? ''}
        onFocusedIdChange={outline.view.setFocusedId}
        collapsedIds={outline.view.collapsedIds}
        onCollapsedIdsChange={outline.view.setCollapsedIds}
        forceExpanded={Boolean(searching || outline.view.zoomRoot)}
        busy={loading || !canWrite}
        onSelect={id => {
          void selectDocument(id);
        }}
        onSelectHeading={revealHeading}
        onZoom={outline.view.setZoomRoot}
        onActions={openActions}
        onRename={(id, title) => {
          void editStructure({ title }, false, id);
        }}
        onMove={async (id, parentId, position) => {
          await editStructureRetainingFocus({ parentId, position }, id);
        }}
        kindLabel={documentKindLabel}
      />
      {target ? (
        <OutlineActions
          key={target.id}
          target={target}
          documents={documents}
          busy={loading}
          onClose={() => setAction(current => (current === action ? null : current))}
          onApply={update => void editStructureRetainingFocus(update, target.id)}
        />
      ) : null}
      {Boolean(canWrite) && (
        <details className="pg-library-create-document" ref={creationDetails}>
          <summary className={libraryStyle.summary}>巻・章・シーンを追加</summary>
          <form className={libraryStyle.form} data-ux-control="OUT-01.C" onSubmit={event => void createDocument(event)}>
            <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-document-title`}>
              文書名
            </label>
            <TextInput
              id={`${idPrefix}-pg-document-title`}
              ref={creationInput}
              value={documentTitle}
              onChange={event => setDocumentTitle(event.target.value)}
              maxCodePoints={DOCUMENT_TITLE_MAX_LENGTH}
              required
              placeholder="章・シーン名"
            />
            <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-document-kind`}>
              種類
            </label>
            <Select
              className={libraryStyle.select}
              id={`${idPrefix}-pg-document-kind`}
              value={documentKind}
              onChange={event => setDocumentKind(event.target.value)}
            >
              <option value="volume">巻</option>
              <option value="chapter">章</option>
              <option value="scene">シーン</option>
              <option value="note">ノート</option>
            </Select>
            <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-document-parent`}>
              追加先
            </label>
            <Select
              className={libraryStyle.select}
              id={`${idPrefix}-pg-document-parent`}
              value={newDocumentParent}
              onChange={event => setNewDocumentParent(event.target.value)}
            >
              <option value="">作品の直下</option>
              {documents.map(item => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </Select>
            <Button tone="outline" size="control" type="submit" disabled={loading || !canCreateDocument || !documentTitle.trim()}>
              {persistenceLabels.create}
            </Button>
          </form>
        </details>
      )}
      {Boolean(canWrite) && active !== null && (
        <div className={libraryStyle.form}>
          <Button
            tone="outline"
            size="control"
            type="button"
            aria-haspopup="dialog"
            disabled={
              loading ||
              active.document.projectId !== projectId ||
              !documents.some(item => item.id === active.document.id && item.projectId === projectId)
            }
            onClick={() => openActions(active.document.id)}
          >
            選択文書の構成を変更
          </Button>
          <Button
            tone="outline"
            size="control"
            type="button"
            data-ux-control="OUT-01.E"
            onClick={() => {
              if (window.confirm(`「${active.document.title}」を削除しますか？保存済みRevisionは保持されます。`))
                void editStructure({}, true);
            }}
          >
            {persistenceLabels.deleteDocument}
          </Button>
        </div>
      )}
    </section>
  );
}
