import type { Document as PersistenceDocument } from '@codexia/persistence-contracts';
import { type RefObject, useRef } from 'react';
import { api } from '../api';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import type { Outline } from './useOutline';

/**
 * The structure commands of the selected project (rename, move, reorder, delete). One command runs at a time.
 * After a delete commits, the open document may be left only while the document is still the selection and no
 * newer input is unprotected: the generation seen at the request is compared again, and a changed generation is
 * protected before the selection moves. The Coordinator decides that protection; this only sequences the commands.
 */
export interface DocumentStructureScope {
  readonly projectId: string;
  readonly documents: readonly PersistenceDocument[];
  /** The project an asynchronous result is applied for, compared after an await. */
  readonly projectIdRef: RefObject<string>;
}

export interface DocumentStructureCommands {
  readonly protectTransition: () => Promise<boolean>;
  readonly setPageError: (message: string) => void;
  readonly closeActiveDocument: () => void;
  readonly commitSelection: (next: { projectId: string; documentId: string }, replaceRoute: boolean) => void;
  readonly setDocumentId: (documentId: string) => void;
  readonly outline: Pick<Outline, 'clearError' | 'read' | 'fail'>;
  readonly refreshModules: () => Promise<void>;
}

export type DocumentStructureUpdate = { title?: string; parentId?: string | null; position?: number };

export function useDocumentStructure(
  coordinator: WorkspaceAuthoringCoordinator,
  { projectId, documents, projectIdRef }: DocumentStructureScope,
  {
    protectTransition,
    setPageError,
    closeActiveDocument,
    commitSelection,
    setDocumentId,
    outline,
    refreshModules,
  }: DocumentStructureCommands,
): (update: DocumentStructureUpdate, remove?: boolean, requestedDocumentId?: string) => Promise<void> {
  const structureMutationRef = useRef(false);

  /**
   * The project version a sibling place is sent with. The place was chosen on the shown list, while the version also
   * advances with every manuscript save, so it is read now and the siblings are compared with the shown ones. The
   * version is read before the list: a later change conflicts on the server, an earlier one is found here.
   */
  async function readPlacementVersion(targetProjectId: string, parentId: string | null): Promise<number> {
    const siblings = (list: readonly PersistenceDocument[]): string =>
      list
        .filter(document => document.projectId === targetProjectId && document.parentId === parentId)
        .map(document => document.id)
        .join();
    const { project } = await api.persistenceProject(targetProjectId);
    const latest = await outline.read(targetProjectId, { failurePrefix: '目次を再取得できませんでした。', apply: true });
    if (!latest || siblings(latest.documents) !== siblings(documents))
      throw new Error('最新の構成を確認できないか、別の操作で変わったため、順序は変更していません。目次を確認してやり直してください。');
    return project.version;
  }

  async function editStructure(update: DocumentStructureUpdate, remove = false, requestedDocumentId?: string): Promise<void> {
    const selectedDocument = coordinator.readSession()?.document;
    const targetDocumentId = requestedDocumentId ?? selectedDocument?.id;
    const target =
      selectedDocument && selectedDocument.id === targetDocumentId && selectedDocument.projectId === projectId
        ? selectedDocument
        : documents.find(document => document.id === targetDocumentId && document.projectId === projectId);
    if (!target || projectIdRef.current !== projectId) return;
    if (structureMutationRef.current) {
      setPageError('前の構成変更を実行中のため、この操作は実行していません。完了後にもう一度操作してください。');
      return;
    }
    structureMutationRef.current = true;
    try {
      if (!(await protectTransition()) || projectIdRef.current !== projectId) return;
      const targetProjectId = target.projectId;
      const requestEditor = coordinator.readSession();
      const requestGeneration =
        requestEditor?.document.projectId === targetProjectId && requestEditor.document.id === target.id ? requestEditor.generation : -1;
      let committed = false;
      outline.clearError();
      try {
        let renumbered: readonly { id: string; version: number }[] = [];
        if (remove) await api.deletePersistenceDocument(targetProjectId, target.id, target.version);
        else {
          const placement =
            update.position === undefined
              ? {}
              : {
                  projectVersion: await readPlacementVersion(
                    targetProjectId,
                    update.parentId === undefined ? target.parentId : update.parentId,
                  ),
                };
          const updated = await api.updatePersistenceDocument(targetProjectId, target.id, {
            ...update,
            ...placement,
            expectedVersion: target.version,
          });
          renumbered = updated.renumbered ?? [];
        }
        committed = true;
        if (projectIdRef.current !== targetProjectId) return;
        // The server names the siblings it renumbered. Only a single step from the open version is this command's own,
        // so any other change stays unsynchronized and its conflict is still reported.
        const open = coordinator.readSession()?.document;
        const own = renumbered.find(item => item.id === open?.id);
        if (open && own && own.version === open.version + 1) coordinator.refreshDocument({ ...open, version: own.version });
        const changed = await outline.read(targetProjectId, {
          failurePrefix: remove
            ? '文書は削除済みですが、目次を再取得できませんでした。'
            : '構成は変更済みですが、目次を再取得できませんでした。',
          apply: true,
        });
        // A failed read has shown its reason; a replaced one leaves the list to the newer read, which decides nothing here.
        if (!changed?.commit() || projectIdRef.current !== targetProjectId) return;
        const nextDocuments = changed.documents;
        if (remove) {
          const targetStillSelected = (): boolean => {
            const selection = coordinator.selection();
            const activeDocument = coordinator.readSession()?.document;
            return (
              projectIdRef.current === targetProjectId &&
              selection?.projectId === targetProjectId &&
              selection.documentId === target.id &&
              activeDocument?.projectId === targetProjectId &&
              activeDocument.id === target.id
            );
          };
          let mayTransition = targetStillSelected();
          const latest = coordinator.readSession();
          if (mayTransition && latest && latest.generation !== requestGeneration) {
            if (!(await protectTransition())) {
              outline.fail(
                targetProjectId,
                '文書は削除済みですが、現在の入力を回復Journalへ保護できないため別の文書へ移動していません。',
                true,
              );
              mayTransition = false;
            } else if (projectIdRef.current !== targetProjectId) return;
            else mayTransition = targetStillSelected();
          }
          if (mayTransition) {
            closeActiveDocument();
            const nextDocumentId = nextDocuments[0]?.id ?? '';
            commitSelection({ projectId: targetProjectId, documentId: nextDocumentId }, true);
            setDocumentId(nextDocumentId);
          }
        } else if (coordinator.readSession()?.document.id === target.id) {
          const document = nextDocuments.find(item => item.id === target.id);
          if (document) coordinator.refreshDocument(document);
        }
        if (projectIdRef.current !== targetProjectId) return;
        await refreshModules();
      } catch (error) {
        if (projectIdRef.current !== targetProjectId) return;
        const message = error instanceof Error ? error.message : '構成を更新できませんでした。';
        if (committed) {
          outline.fail(
            targetProjectId,
            (remove ? '文書は削除済みですが、目次を再取得できませんでした。' : '構成は変更済みですが、目次を再取得できませんでした。') +
              message,
          );
        } else {
          setPageError(message);
          // A conflict or a lost response leaves the list and the versions unknown: read them again.
          const latest = await outline.read(targetProjectId, { failurePrefix: '目次を再取得できませんでした。', apply: true });
          if (!latest?.commit() || projectIdRef.current !== targetProjectId) return;
          const openId = coordinator.readSession()?.document.id;
          const document = latest.documents.find(item => item.id === openId);
          if (document) coordinator.refreshDocument(document);
        }
      }
    } finally {
      structureMutationRef.current = false;
    }
  }

  return editStructure;
}
