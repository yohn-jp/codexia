import {
  type Assertion,
  type KnowledgeNodeId,
  PersistenceError,
  type PersistenceReader,
  type ProjectId,
} from '@codexia/persistence-contracts';
import { containsKnowledgeNodeReference } from './assertion-references.js';

export const MAX_ALIAS_INVENTORY = 1_000;
export const MAX_RELATION_INVENTORY = 1_000;
export const MAX_MENTION_INVENTORY = 500;
export const MAX_ASSERTION_INVENTORY = 1_000;

function requireValue<T>(value: T | undefined, message: string): T {
  if (!value) throw new PersistenceError('not_found', message);
  return value;
}

export async function loadKnowledgeMergeInventory(
  reader: PersistenceReader,
  projectId: ProjectId,
  requestedSourceId: KnowledgeNodeId,
  requestedTargetId: KnowledgeNodeId,
) {
  const project = requireValue(await reader.getProject(projectId), 'Project not found');
  if (requestedSourceId === requestedTargetId) throw new PersistenceError('validation', 'Select two different nodes');
  const source = requireValue(await reader.getKnowledgeNode(projectId, requestedSourceId), 'Source Knowledge not found');
  const target = requireValue(await reader.getKnowledgeNode(projectId, requestedTargetId), 'Target Knowledge not found');
  const sourceId = source.id;
  const targetId = target.id;
  if (sourceId === targetId) throw new PersistenceError('validation', 'Select two different nodes');
  const sourceAliases = await reader.listKnowledgeAliases(projectId, sourceId, MAX_ALIAS_INVENTORY);
  const targetAliases = await reader.listKnowledgeAliases(projectId, targetId, MAX_ALIAS_INVENTORY);
  const sourceRelations = await reader.listKnowledgeRelations(projectId, sourceId, MAX_RELATION_INVENTORY);
  const targetRelations = await reader.listKnowledgeRelations(projectId, targetId, MAX_RELATION_INVENTORY);
  const sourceMentions = await reader.listNodeMentions(projectId, sourceId, MAX_MENTION_INVENTORY);
  const targetMentions = await reader.listNodeMentions(projectId, targetId, MAX_MENTION_INVENTORY);
  // Each page is a SQL superset; completeness is judged on the rows that pass the shared reference rule.
  const assertions: Assertion[] = [];
  let afterId: string | undefined;
  let assertionBoundExceeded = false;
  for (;;) {
    const page = await reader.listAssertionsReferencingNode(projectId, sourceId, MAX_ASSERTION_INVENTORY + 1, afterId);
    for (const assertion of page) {
      if (
        containsKnowledgeNodeReference(assertion.proposition, sourceId) ||
        containsKnowledgeNodeReference(assertion.narrativeTime, sourceId) ||
        assertion.perspective === sourceId
      )
        assertions.push(assertion);
    }
    if (assertions.length > MAX_ASSERTION_INVENTORY) {
      assertionBoundExceeded = true;
      break;
    }
    if (page.length < MAX_ASSERTION_INVENTORY + 1) break;
    afterId = page[page.length - 1]?.id;
  }

  return {
    projectVersion: project.version,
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
  };
}
