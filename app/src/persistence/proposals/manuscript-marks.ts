import type { ChangeSet } from '@codexia/persistence-contracts';

export interface ProposalMark {
  changeSetId: string;
  /** 基準Revision本文のUTF-16位置。 */
  from: number;
}

/**
 * 本文の位置を示せるのは、開いている原稿が提案の基準Revisionと一致し未保存の変更がない場合だけ。
 * それ以外は文書単位の入口から全体差分を確認する。
 */
export function manuscriptMarks(
  changeSets: readonly ChangeSet[],
  open: { documentId: string; revisionId: string; length: number; clean: boolean },
): ProposalMark[] {
  if (!open.clean) return [];
  return changeSets.flatMap(changeSet =>
    changeSet.operations.flatMap(operation =>
      operation.type === 'document.save' &&
      operation.command.documentId === open.documentId &&
      operation.command.baseRevisionId === open.revisionId
        ? operation.command.changes
            .filter(change => change.toUtf16 <= open.length)
            .map(change => ({ changeSetId: changeSet.id, from: change.fromUtf16 }))
        : [],
    ),
  );
}
