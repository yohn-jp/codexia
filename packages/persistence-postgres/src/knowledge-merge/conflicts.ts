import type { KnowledgeAlias, KnowledgeNodeId, KnowledgeRelation } from '@codexia/persistence-contracts';
import { containsKnowledgeNodeReference } from './assertion-references.js';
import { type loadKnowledgeMergeInventory, MAX_ALIAS_INVENTORY, MAX_MENTION_INVENTORY, MAX_RELATION_INVENTORY } from './inventory.js';

type KnowledgeMergeInventory = Awaited<ReturnType<typeof loadKnowledgeMergeInventory>>;

/** A merge moves only aliases that are not retired and relations that are neither retired nor rejected. */
export const isLiveKnowledgeAlias = (alias: Pick<KnowledgeAlias, 'status'>): boolean => alias.status !== 'retired';
export const isLiveKnowledgeRelation = (relation: Pick<KnowledgeRelation, 'status'>): boolean =>
  relation.status !== 'retired' && relation.status !== 'rejected';

/** The collision check and writer must project the same directed endpoints. */
export function mergedRelationEndpoints(
  relation: Pick<KnowledgeRelation, 'sourceId' | 'targetId'>,
  sourceId: KnowledgeNodeId,
  targetId: KnowledgeNodeId,
): Pick<KnowledgeRelation, 'sourceId' | 'targetId'> {
  return {
    sourceId: relation.sourceId === sourceId ? targetId : relation.sourceId,
    targetId: relation.targetId === sourceId ? targetId : relation.targetId,
  };
}

export function findKnowledgeMergeConflicts(inventory: KnowledgeMergeInventory): string[] {
  const {
    source,
    target,
    sourceAliases,
    targetAliases,
    sourceRelations,
    targetRelations,
    sourceMentions,
    targetMentions,
    assertions,
    assertionBoundExceeded,
  } = inventory;
  const sourceId = source.id;
  const targetId = target.id;
  const conflicts: string[] = [];
  // The uniqueness constraint includes retired aliases and treats null/empty scope as the same key.
  for (const alias of sourceAliases) {
    if (isLiveKnowledgeAlias(alias)) {
      const equivalent = targetAliases.find(other => other.normalized === alias.normalized && (other.scope ?? '') === (alias.scope ?? ''));
      if (equivalent?.status === 'retired') conflicts.push(`Retired target alias requires author resolution: ${equivalent.id}`);
    }
  }
  if (source.deletedAt || target.deletedAt || source.status === 'retired' || target.status !== 'confirmed' || source.type !== target.type)
    conflicts.push('Source must be active and target must be confirmed with the same type');
  if (
    sourceAliases.length === MAX_ALIAS_INVENTORY ||
    targetAliases.length === MAX_ALIAS_INVENTORY ||
    sourceRelations.length === MAX_RELATION_INVENTORY ||
    targetRelations.length === MAX_RELATION_INVENTORY ||
    sourceMentions.length === MAX_MENTION_INVENTORY ||
    targetMentions.length === MAX_MENTION_INVENTORY ||
    assertionBoundExceeded
  )
    conflicts.push('Inventory exceeds safe complete merge bound');
  for (const [key, value] of Object.entries(source.attributes)) {
    if (key in target.attributes && JSON.stringify(target.attributes[key]) !== JSON.stringify(value))
      conflicts.push(`Conflicting attribute: ${key}`);
  }
  for (const mention of sourceMentions) {
    const existing = targetMentions.find(link => link.evidenceId === mention.evidenceId);
    if (existing && existing.status !== mention.status) conflicts.push(`Conflicting mention status: ${mention.evidenceId}`);
  }
  for (const assertion of assertions) {
    if (
      assertion.proposition.nodeId !== sourceId ||
      containsKnowledgeNodeReference(
        Object.fromEntries(Object.entries(assertion.proposition).filter(([key]) => key !== 'nodeId')),
        sourceId,
      ) ||
      containsKnowledgeNodeReference(assertion.narrativeTime, sourceId) ||
      assertion.perspective === sourceId
    )
      conflicts.push(`Unsupported assertion reference: ${assertion.id}`);
  }
  const movedRelations = sourceRelations.filter(isLiveKnowledgeRelation);
  for (const relation of movedRelations) {
    const { sourceId: from, targetId: to } = mergedRelationEndpoints(relation, sourceId, targetId);
    if (from === to) conflicts.push(`Merge would create a self-relation: ${relation.id}`);
    if (
      targetRelations.some(
        other =>
          other.id !== relation.id &&
          isLiveKnowledgeRelation(other) &&
          other.sourceId === from &&
          other.targetId === to &&
          other.type === relation.type,
      )
    )
      conflicts.push(`Duplicate relation requires author resolution: ${relation.id}`);
  }
  return conflicts;
}
