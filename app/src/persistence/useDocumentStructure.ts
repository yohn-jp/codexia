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

/**
 * Whether the open document changed only because placing `moved` renumbered its siblings: one version step and no
 * other metadata or head change. Anything else stays unsynchronized so that its conflict is still reported.
 */
function renumberedWith(open: PersistenceDocument, next: PersistenceDocument, moved: PersistenceDocument | undefined): boolean {
  return (
    moved?.parentId === next.parentId &&
    next.projectId === open.projectId &&
    next.version === open.version + 1 &&
    next.parentId === open.parentId &&
    next.title === open.title &&
    next.kind === open.kind &&
    next.headRevisionId === open.headRevisionId
  );
}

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

  async function editStructure(update: DocumentStructureUpdate, remove = false, requestedDocumentId?: string): Promise<void> {
    const selectedDocument = coordinator.readSession()?.document;
    const targetDocumentId = requestedDocumentId ?? selectedDocument?.id;
    const target =
      selectedDocument && selectedDocument.id === targetDocumentId && selectedDocument.projectId === projectId
        ? selectedDocument
        : documents.find(document => document.id === targetDocumentId && document.projectId === projectId);
    if (!target || projectIdRef.current !== projectId || structureMutationRef.current) return;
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
        if (remove) await api.deletePersistenceDocument(targetProjectId, target.id, target.version);
        else await api.updatePersistenceDocument(targetProjectId, target.id, { ...update, expectedVersion: target.version });
        committed = true;
        if (projectIdRef.current !== targetProjectId) return;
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
        } else {
          const open = coordinator.readSession()?.document;
          const document = nextDocuments.find(item => item.id === open?.id);
          const moved = nextDocuments.find(item => item.id === target.id);
          if (open && document && (open.id === target.id || (update.position !== undefined && renumberedWith(open, document, moved))))
            coordinator.refreshDocument(document);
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
        } else setPageError(message);
      }
    } finally {
      structureMutationRef.current = false;
    }
  }

  return editStructure;
}
