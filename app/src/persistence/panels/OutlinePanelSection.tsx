import { DOCUMENT_TITLE_MAX_LENGTH } from '@codexia/contracts';
import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { type Ref, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { formatHandoffHint, mergeContinueCandidates } from '../../resume/continueCandidates';
import type { RecentActivityResumeState } from '../../resume/useRecentActivityResume';
import { useWorkAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { Select, TextInput } from '../../ui/Field';
import { Modal, useShownModal } from '../../ui/Modal';
import { visuallyHidden } from '../../ui/visually-hidden.css';
import { DocumentOutlineTree, type OutlineTreeDocument } from '../DocumentOutlineTree';
import { persistenceLabels } from '../labels';
import { OutlineActions } from '../OutlineActions';
import { documentKindLabel, documentPlaceNames, type OutlineDocument, outlineAncestors } from '../outline-projection';
import * as libraryStyle from '../PersistenceLibrary.css';
import * as noticeStyle from '../PersistenceNotice.css';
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
  canCreateDocument,
  creation,
  handle,
  selectDocument,
  openScene,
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
  openScene: (id: string) => void;
  revealHeading: (documentId: string, offset: number) => void;
  editStructure: (update: DocumentStructureUpdate, remove?: boolean, requestedDocumentId?: string) => Promise<void>;
}) {
  const searching = outline.view.query.trim().length > 0;
  const noResults = searching && !loading && !outlineError && outline.readyProject === projectId && outlineTreeItems.length === 0;
  const { createDocument, documentTitle, setDocumentTitle, documentKind, setDocumentKind, newDocumentParent, setNewDocumentParent } =
    creation;
  const [action, setAction] = useState<{ projectId: string; documentId: string; kind: 'edit' | 'create' | 'delete' } | null>(null);
  const openActions = (id: string) => setAction({ projectId, documentId: id, kind: 'edit' });
  const target = action?.projectId === projectId && documents.find(item => item.id === action.documentId && item.projectId === projectId);
  const rootCreation = action?.projectId === projectId && action.kind === 'create' && action.documentId === '';
  const parentId = target ? (target.kind === 'volume' || target.kind === 'chapter' ? target.id : (target.parentId ?? '')) : '';
  const parent = documents.find(item => item.id === parentId && item.projectId === projectId);
  const previousCreation = useRef<{ projectId: string; documentId: string } | null>(null);
  const openCreation = (id: string) => {
    const source = documents.find(item => item.id === id && item.projectId === projectId);
    if (id && !source) return;
    const destination = source && (source.kind === 'volume' || source.kind === 'chapter' ? source.id : source.parentId);
    const previous = previousCreation.current;
    if (previous?.projectId !== projectId || previous.documentId !== id) {
      setDocumentTitle('');
      setDocumentKind(source?.kind === 'volume' ? 'chapter' : source?.kind === 'note' ? 'note' : 'scene');
    }
    setNewDocumentParent(destination ?? '');
    previousCreation.current = { projectId, documentId: id };
    setAction({ projectId, documentId: id, kind: 'create' });
  };
  const root = useRef<HTMLElement>(null);
  const { canWrite } = useWorkAccess(projectId);
  const searchInput = useRef<HTMLInputElement>(null);
  const creationButton = useRef<HTMLButtonElement>(null);
  const projectRef = useRef(projectId);
  useLayoutEffect(() => {
    projectRef.current = projectId;
    // Imported copies may retain document IDs. A vanished target or a changed work ends this intent.
    if (action && (!canWrite || (!target && !rootCreation))) setAction(null);
  }, [action, canWrite, projectId, rootCreation, target]);
  const focusEntry = useCallback(
    () => root.current?.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"]') ?? searchInput.current ?? undefined,
    [],
  );
  async function editStructureRetainingFocus(update: DocumentStructureUpdate, id: string, remove = false): Promise<void> {
    const panel = root.current;
    const focused = document.activeElement;
    const ownedFocus = focused instanceof HTMLElement && Boolean(panel?.contains(focused));
    await editStructure(update, remove, id);
    // The native dialog restores its opener on close. A moved/filtered row may then be unmounted.
    if (!ownedFocus) return;
    requestAnimationFrame(() => {
      if (projectRef.current === projectId && root.current === panel && !focused.isConnected && document.activeElement === document.body)
        focusEntry()?.focus();
    });
  }
  useImperativeHandle(handle, () => ({
    focusEntry,
    openCreation: () => {
      if (!canWrite || !canCreateDocument) return undefined;
      creationButton.current?.focus();
      openCreation('');
      return creationButton.current ?? undefined;
    },
  }));
  return (
    <section className={libraryStyle.panel} ref={root}>
      <h2 className={libraryStyle.heading}>目次</h2>
      {Boolean(canWrite) && (
        <Button
          ref={creationButton}
          type="button"
          tone="outline"
          size="control"
          aria-haspopup="dialog"
          disabled={!canCreateDocument}
          onClick={() => openCreation('')}
        >
          ＋ 作品の直下に追加
        </Button>
      )}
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
          openScene(id);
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
      {target && action?.kind === 'edit' && canWrite ? (
        <OutlineActions
          key={target.id}
          target={target}
          documents={documents}
          busy={loading}
          canCreate={canCreateDocument}
          onClose={() => setAction(current => (current === action ? null : current))}
          onCreate={() => openCreation(target.id)}
          onDelete={() => setAction({ projectId, documentId: target.id, kind: 'delete' })}
          onApply={update => void editStructureRetainingFocus(update, target.id)}
        />
      ) : null}
      {canWrite && action?.kind === 'create' && (target || rootCreation) ? (
        <OutlineCreation
          key={action.documentId}
          idPrefix={idPrefix}
          destination={
            parentId ? (parent ? (documentPlaceNames(documents).get(parent.id) ?? parent.title) : '追加先が見つかりません') : '作品の直下'
          }
          title={documentTitle}
          kind={documentKind}
          setTitle={setDocumentTitle}
          setKind={setDocumentKind}
          disabled={loading || !canCreateDocument || newDocumentParent !== parentId || Boolean(parentId && !parent)}
          onClose={() => setAction(current => (current === action ? null : current))}
          onSubmit={createDocument}
        />
      ) : null}
      {canWrite && target && action?.kind === 'delete' ? (
        <OutlineDelete
          title={documentPlaceNames(documents).get(target.id) ?? target.title}
          busy={loading}
          onClose={() => setAction(current => (current === action ? null : current))}
          onDelete={() => void editStructureRetainingFocus({}, target.id, true)}
        />
      ) : null}
    </section>
  );
}

function OutlineCreation({
  idPrefix,
  destination,
  title,
  kind,
  setTitle,
  setKind,
  disabled,
  onClose,
  onSubmit,
}: {
  idPrefix: string;
  destination: string;
  title: string;
  kind: string;
  setTitle: (value: string) => void;
  setKind: (value: string) => void;
  disabled: boolean;
  onClose: () => void;
  onSubmit: WorkCreation['createDocument'];
}) {
  const dialog = useShownModal();
  const form = `${idPrefix}-pg-document-create`;
  return (
    <Modal
      ref={dialog}
      title="文書を追加"
      description={`「${destination}」の末尾に追加します。`}
      onClose={onClose}
      footer={
        <>
          <Button type="button" tone="outline" onClick={() => dialog.current?.close()}>
            キャンセル
          </Button>
          <Button type="submit" form={form} disabled={disabled || !title.trim()}>
            {persistenceLabels.create}
          </Button>
        </>
      }
    >
      <form
        id={form}
        className={libraryStyle.form}
        data-ux-control="OUT-01.C"
        onSubmit={event => {
          event.preventDefault();
          if (disabled || !title.trim()) return;
          dialog.current?.close();
          void onSubmit(event);
        }}
      >
        <label className={libraryStyle.label} htmlFor={`${idPrefix}-pg-document-title`}>
          文書名
        </label>
        <TextInput
          id={`${idPrefix}-pg-document-title`}
          value={title}
          onChange={event => setTitle(event.target.value)}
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
          value={kind}
          onChange={event => setKind(event.target.value)}
        >
          <option value="volume">巻</option>
          <option value="chapter">章</option>
          <option value="scene">シーン</option>
          <option value="note">ノート</option>
        </Select>
      </form>
    </Modal>
  );
}

function OutlineDelete({ title, busy, onClose, onDelete }: { title: string; busy: boolean; onClose: () => void; onDelete: () => void }) {
  const dialog = useShownModal();
  return (
    <Modal
      ref={dialog}
      size="confirm"
      title={persistenceLabels.deleteDocument}
      description={`「${title}」を削除しますか？保存済みRevisionは保持されます。`}
      onClose={onClose}
      footer={
        <>
          <Button type="button" tone="outline" onClick={() => dialog.current?.close()}>
            キャンセル
          </Button>
          <Button
            type="button"
            tone="danger"
            data-ux-control="OUT-01.E"
            disabled={busy}
            onClick={() => {
              dialog.current?.close();
              onDelete();
            }}
          >
            削除
          </Button>
        </>
      }
    />
  );
}
