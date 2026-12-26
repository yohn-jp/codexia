import type { ChangeSet } from '@codexia/persistence-contracts';

interface ReviewRefresh {
  projectId: string;
  documentId: string;
  readDocument(): { projectId: string; id: string } | undefined;
  refreshOutline(): void;
  refreshKnowledge(): void;
  refreshModules(): void;
  syncActiveDocument(): void;
  reloadEvidence(): void;
  reloadProject(projectId: string): Promise<void>;
  notify(message: string): void;
}

/** A confirmed application invalidates the project views. The coordinator still owns the actual head sync. */
export function refreshAfterReview(changeSet: Pick<ChangeSet, 'projectId' | 'operations'>, view: ReviewRefresh): void {
  const { operations, projectId } = changeSet;
  if (projectId !== view.projectId) return;
  if (operations.some(({ type }) => type === 'document.update' || type === 'document.create' || type === 'document.delete')) {
    view.refreshOutline();
  }
  view.refreshKnowledge();
  view.refreshModules();
  const open = view.readDocument();
  if (open?.projectId === projectId) {
    const headChanged =
      open.id === view.documentId &&
      operations.some(
        operation =>
          (operation.type === 'document.save' || operation.type === 'document.restore') && operation.command.documentId === open.id,
      );
    const metadataChanged =
      open.id === view.documentId &&
      operations.some(operation => operation.type === 'document.update' && operation.command.documentId === open.id);
    if (headChanged || metadataChanged) view.syncActiveDocument();
    if (!headChanged) view.reloadEvidence();
  }
  view.reloadProject(projectId).catch((error: unknown) => {
    view.notify(
      error instanceof Error
        ? `適用後の作品状態を再読み込みできませんでした。${error.message}`
        : '適用後の作品状態を再読み込みできませんでした。',
    );
  });
}
