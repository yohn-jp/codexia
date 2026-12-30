import { VOCABULARY_MODULE } from '@codexia/contracts/vocabulary';
import type { ChangeSet, ChangeSetOperation } from '@codexia/persistence-contracts';

/** 画面上で提案を表示できる対象。idは各所有者の正規ID。 */
export interface ProposalSubject {
  kind: 'document' | 'knowledge' | 'assertion' | 'story-artifact' | 'vocabulary';
  id: string;
}

const subject = (kind: ProposalSubject['kind'], id: string): ProposalSubject => ({ kind, id });

/** 空配列は、対象を特定できない操作を表す。 */
export function operationSubjects(operation: ChangeSetOperation): ProposalSubject[] {
  switch (operation.type) {
    case 'document.create':
      // 作成予定の文書はまだ存在しないため、挿入先の親に表示する。
      return operation.command.parentId ? [subject('document', operation.command.parentId)] : [];
    case 'document.update':
    case 'document.delete':
    case 'document.save':
    case 'document.restore':
    case 'story.hierarchy.save':
    case 'evidence.anchor.save':
      return [subject('document', operation.command.documentId)];
    case 'story.artifact.save':
      return [subject('story-artifact', operation.command.path)];
    case 'module.record.save':
      return operation.command.moduleId === VOCABULARY_MODULE ? [subject('vocabulary', operation.command.key)] : [];
    case 'knowledge.node.save':
      return [subject('knowledge', operation.command.id)];
    case 'knowledge.alias.save':
      return [subject('knowledge', operation.command.nodeId)];
    case 'knowledge.relation.save':
      return [subject('knowledge', operation.command.sourceId), subject('knowledge', operation.command.targetId)];
    case 'knowledge.merge':
      return [subject('knowledge', operation.command.sourceId), subject('knowledge', operation.command.targetId)];
    case 'evidence.mention.save':
      return [subject('knowledge', operation.command.nodeId)];
    case 'evidence.assertion.save':
      return [subject('assertion', operation.command.id)];
    case 'evidence.assertion.link':
    case 'evidence.fact-review.save':
      return [subject('assertion', operation.command.assertionId)];
    default:
      return [];
  }
}

const same = (left: ProposalSubject, right: ProposalSubject) => left.kind === right.kind && left.id === right.id;

/** 採否が済んでいない提案。却下・適用済みは対象近傍に残さない。 */
export function pendingChangeSets(changeSets: readonly ChangeSet[]): ChangeSet[] {
  return changeSets.filter(changeSet => changeSet.status === 'proposed' || changeSet.status === 'approved');
}

export function changeSetsFor(changeSets: readonly ChangeSet[], target: ProposalSubject): ChangeSet[] {
  return changeSets.filter(changeSet =>
    changeSet.operations.some(operation => operationSubjects(operation).some(candidate => same(candidate, target))),
  );
}

/** 対象ごとの件数は一覧一回の走査で求め、対象ごとの追加読取をしない。 */
export function otherOperationCount(changeSet: ChangeSet, target: ProposalSubject): number {
  return changeSet.operations.filter(operation => {
    const subjects = operationSubjects(operation);
    return subjects.length === 0 || subjects.some(candidate => !same(candidate, target));
  }).length;
}

/**
 * 対象近傍だけで採否を決められるのは、全操作がこの対象に閉じ、追加の確認面を要しない場合に限る。
 * それ以外は全ChangeSetの確認面で決める。
 */
export function decidableNearSubject(changeSet: ChangeSet, target: ProposalSubject): boolean {
  return (
    changeSet.operations.length > 0 &&
    otherOperationCount(changeSet, target) === 0 &&
    changeSet.operations.every(operation => operation.type !== 'knowledge.merge' && operation.type !== 'evidence.anchor.save')
  );
}
