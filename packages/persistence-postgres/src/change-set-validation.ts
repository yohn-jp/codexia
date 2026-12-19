import { createHash } from 'node:crypto';
import {
  isPublishingRecordKey,
  NLP_FEATURE_SETTINGS_KEY,
  PUBLISHING_EPISODES_KEY,
  parseNlpFeatureSettings,
  parsePublishingEpisodesRecord,
  parsePublishingShareGrantIndex,
} from '@codexia/contracts';
import {
  type ChangeSetOperation,
  type ChangeSetReadSetEntry,
  type ChangeSetResource,
  type ChangeSetWriteSetEntry,
  CORE_DOCUMENT_PATHS,
  HIERARCHY_CREATE_SOURCE,
  type JsonObject,
  type KnowledgeMergeChangeCommand,
  NLP_FEATURE_SETTINGS_CHANGESET_SOURCE,
  type ProjectId,
  PUBLISHING_CHANGESET_SOURCE,
} from '@codexia/persistence-contracts';
import { isLiveKnowledgeAlias, isLiveKnowledgeRelation } from './knowledge-merge/conflicts.js';
import { generatedSourceNameAlias, type planKnowledgeMerge } from './knowledge-merge.js';
import { assertNonEmpty, validationError } from './persistence-errors.js';

export function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalValue(item)]);
    return Object.fromEntries(entries);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw validationError('JSON numbers must be finite');
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw validationError('Value is not JSON serializable');
  }
  return value;
}

export function digest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)), 'utf8')
    .digest('hex');
}

export function operationWriteTargets(operation: ChangeSetOperation): readonly ChangeSetWriteSetEntry[] {
  switch (operation.type) {
    case 'document.create':
      if (!operation.command.documentId) throw validationError('ChangeSet document creates require a stable documentId');
      return [
        { resource: 'document', id: operation.command.documentId },
        ...(operation.hierarchy
          ? [
              {
                resource: 'module_record' as const,
                id: JSON.stringify([CORE_DOCUMENT_PATHS, operation.command.documentId]),
              },
            ]
          : []),
      ];
    case 'document.update':
    case 'document.delete':
    case 'document.save':
    case 'document.restore':
      return [{ resource: 'document', id: operation.command.documentId }];
    case 'module.record.save':
      return [{ resource: 'module_record', id: JSON.stringify([operation.command.moduleId, operation.command.key]) }];
    case 'knowledge.node.save':
      return [{ resource: 'knowledge_node', id: operation.command.id }];
    case 'knowledge.alias.save':
      return [{ resource: 'knowledge_alias', id: operation.command.id }];
    case 'knowledge.relation.save':
      return [{ resource: 'knowledge_relation', id: operation.command.id }];
    case 'evidence.anchor.save':
      return [{ resource: 'evidence_anchor', id: operation.command.id }];
    case 'evidence.mention.save':
      return [
        {
          resource: 'mention_link',
          id: `${operation.command.evidenceId}:${operation.command.nodeId}`,
        },
      ];
    case 'evidence.assertion.save':
      return [{ resource: 'assertion', id: operation.command.id }];
    case 'evidence.assertion.link':
      return [
        {
          resource: 'assertion_evidence',
          id: `${operation.command.assertionId}:${operation.command.evidenceId}`,
        },
      ];
    case 'knowledge.merge':
      return knowledgeMergeWriteSet(operation.command);
    default: {
      const exhaustive: never = operation;
      throw validationError(`Unsupported ChangeSet operation: ${String(exhaustive)}`);
    }
  }
}

export function knowledgeMergeWriteSet(command: KnowledgeMergeChangeCommand): readonly ChangeSetWriteSetEntry[] {
  // The command plan is derived and persisted only by proposeKnowledgeMerge.
  const plan = command.plan as unknown as KnowledgeMergePlan;
  const { sourceAliases, sourceRelations, sourceMentions, targetMentions, assertions } = plan;
  const generatedAlias = generatedSourceNameAlias(plan) ? [{ resource: 'knowledge_alias' as const, id: command.generatedAliasId }] : [];
  return [
    { resource: 'knowledge_node', id: command.sourceId },
    { resource: 'knowledge_node', id: command.targetId },
    ...sourceAliases.filter(isLiveKnowledgeAlias).map(alias => ({ resource: 'knowledge_alias' as const, id: alias.id })),
    ...generatedAlias,
    ...sourceRelations.filter(isLiveKnowledgeRelation).map(relation => ({ resource: 'knowledge_relation' as const, id: relation.id })),
    ...sourceMentions
      .filter(mention => !targetMentions.some(target => target.evidenceId === mention.evidenceId))
      .map(mention => ({ resource: 'mention_link' as const, id: `${mention.evidenceId}:${command.targetId}` })),
    ...assertions.map(assertion => ({ resource: 'assertion' as const, id: assertion.id })),
    { resource: 'module_record', id: JSON.stringify(['core.knowledge-merge', command.auditId]) },
  ];
}

export type KnowledgeMergePlan = Awaited<ReturnType<typeof planKnowledgeMerge>>;

export function knowledgeMergeReadSet(plan: KnowledgeMergePlan, command: KnowledgeMergeChangeCommand): readonly ChangeSetReadSetEntry[] {
  const entries: ChangeSetReadSetEntry[] = [
    { resource: 'knowledge_node', id: command.sourceId, expectedVersion: plan.source.version },
    { resource: 'knowledge_node', id: command.targetId, expectedVersion: plan.target.version },
    ...plan.sourceAliases.map(alias => ({ resource: 'knowledge_alias' as const, id: alias.id, expectedVersion: 1 })),
    ...plan.targetAliases.map(alias => ({ resource: 'knowledge_alias' as const, id: alias.id, expectedVersion: 1 })),
    ...plan.sourceRelations.map(relation => ({
      resource: 'knowledge_relation' as const,
      id: relation.id,
      expectedVersion: relation.version,
    })),
    ...plan.targetRelations.map(relation => ({
      resource: 'knowledge_relation' as const,
      id: relation.id,
      expectedVersion: relation.version,
    })),
    ...plan.sourceMentions.map(link => ({
      resource: 'mention_link' as const,
      id: `${link.evidenceId}:${link.nodeId}`,
      expectedVersion: 1,
    })),
    ...plan.targetMentions.map(link => ({
      resource: 'mention_link' as const,
      id: `${link.evidenceId}:${link.nodeId}`,
      expectedVersion: 1,
    })),
    ...plan.sourceMentions
      .filter(link => !plan.targetMentions.some(target => target.evidenceId === link.evidenceId))
      .map(link => ({ resource: 'mention_link' as const, id: `${link.evidenceId}:${command.targetId}`, expectedVersion: null })),
    ...plan.assertions.map(assertion => ({ resource: 'assertion' as const, id: assertion.id, expectedVersion: assertion.version })),
    { resource: 'knowledge_alias', id: command.generatedAliasId, expectedVersion: null },
    { resource: 'module_record', id: JSON.stringify(['core.knowledge-merge', command.auditId]), expectedVersion: null },
  ];
  return [...new Map(entries.map(entry => [`${entry.resource}:${entry.id}`, entry])).values()];
}

export function changeSetResourceKey(resource: ChangeSetResource, id: string): string {
  return `${resource}:${id}`;
}

export function validateChangeSetOperations(
  projectId: ProjectId,
  operations: readonly ChangeSetOperation[],
  readSet: readonly ChangeSetReadSetEntry[],
  writeSet: readonly ChangeSetWriteSetEntry[],
  provenance: { source: string; actorId: string | null; details: JsonObject },
  allowKnowledgeMerge = false,
): void {
  if (operations.length === 0) throw validationError('A ChangeSet must contain at least one operation');
  const first = operations[0];
  if (provenance.source === HIERARCHY_CREATE_SOURCE && (operations.length !== 1 || first?.type !== 'document.create' || !first.hierarchy)) {
    throw validationError('A hierarchy create must be the only operation in its native ChangeSet');
  }
  if (provenance.source === PUBLISHING_CHANGESET_SOURCE || provenance.source === NLP_FEATURE_SETTINGS_CHANGESET_SOURCE) {
    const publishing = provenance.source === PUBLISHING_CHANGESET_SOURCE;
    const moduleId = publishing ? 'publishing' : 'nlp';
    const label = publishing ? 'Publishing' : 'NLP feature settings';
    const observation = readSet[0];
    if (
      operations.length !== 1 ||
      first?.type !== 'module.record.save' ||
      first.command.moduleId !== moduleId ||
      !(publishing ? isPublishingRecordKey(first.command.key) : first.command.key === NLP_FEATURE_SETTINGS_KEY) ||
      !provenance.actorId?.trim() ||
      readSet.length !== 1 ||
      observation?.resource !== 'module_record' ||
      observation.id !== JSON.stringify([moduleId, first.command.key]) ||
      observation.expectedVersion !== first.command.expectedVersion
    ) {
      throw validationError(`${label} ChangeSets require one versioned ${label} record update`);
    }
    if (!publishing && provenance.details.origin !== 'author' && provenance.details.origin !== 'external-agent') {
      throw validationError('NLP feature settings require a verified proposal origin');
    }
    const { key, value } = first.command;
    let normalized: JsonObject;
    try {
      if (!publishing) normalized = parseNlpFeatureSettings(value);
      else normalized = key === PUBLISHING_EPISODES_KEY ? parsePublishingEpisodesRecord(value) : parsePublishingShareGrantIndex(value);
    } catch {
      throw validationError(`${label} record does not match its canonical format`);
    }
    if (digest(normalized) !== digest(value)) throw validationError(`${label} record is not normalized`);
  }
  for (const operation of operations) {
    if (operation.type === 'document.create' && operation.hierarchy !== undefined && provenance.source !== HIERARCHY_CREATE_SOURCE) {
      throw validationError('Hierarchy documents require a native hierarchy ChangeSet');
    }
    if (operation.type === 'knowledge.merge' && !allowKnowledgeMerge)
      throw validationError('Knowledge merge operations require the native merge proposal entrypoint');
    if (operation.type === 'module.record.save' && operation.command.moduleId.startsWith('core.'))
      throw validationError('Core record namespaces cannot be mutated by ChangeSets');
    if (
      operation.type === 'module.record.save' &&
      operation.command.moduleId === 'publishing' &&
      isPublishingRecordKey(operation.command.key) &&
      provenance.source !== PUBLISHING_CHANGESET_SOURCE
    ) {
      throw validationError('Protected Publishing records require a Publishing ChangeSet');
    }
    if (
      operation.type === 'module.record.save' &&
      operation.command.moduleId === 'nlp' &&
      operation.command.key === NLP_FEATURE_SETTINGS_KEY &&
      provenance.source !== NLP_FEATURE_SETTINGS_CHANGESET_SOURCE
    ) {
      throw validationError('NLP feature settings require a scoped ChangeSet');
    }
    if (operation.command.projectId !== projectId) throw validationError('All ChangeSet operations must use its project scope');
  }
  assertNonEmpty(provenance.source, 'ChangeSet provenance source');
  digest(provenance.details);

  for (const entry of readSet) {
    assertNonEmpty(entry.id, 'ChangeSet read-set id');
    if (entry.expectedVersion !== null && (!Number.isInteger(entry.expectedVersion) || entry.expectedVersion < 1)) {
      throw validationError('ChangeSet read-set versions must be positive integers or null');
    }
    if (entry.expectedRevisionId !== undefined && entry.resource !== 'document') {
      throw validationError('Only document read-set entries can name a revision');
    }
  }
  const readKeys = readSet.map(entry => changeSetResourceKey(entry.resource, entry.id));
  if (new Set(readKeys).size !== readKeys.length) throw validationError('ChangeSet read-set entries must be unique');

  for (const entry of writeSet) assertNonEmpty(entry.id, 'ChangeSet write-set id');
  const declaredWriteKeys = writeSet.map(entry => changeSetResourceKey(entry.resource, entry.id));
  if (new Set(declaredWriteKeys).size !== declaredWriteKeys.length) throw validationError('ChangeSet write-set entries must be unique');
  const merge = operations.find(operation => operation.type === 'knowledge.merge');
  if (merge) {
    const command = merge.command;
    if (
      operations.length !== 1 ||
      provenance.source !== 'native-knowledge-merge' ||
      provenance.actorId !== command.actorId ||
      provenance.details.projectVersion !== command.projectVersion ||
      provenance.details.sourceId !== command.sourceId ||
      provenance.details.targetId !== command.targetId ||
      provenance.details.previewDigest !== command.previewDigest ||
      provenance.details.origin !== command.origin ||
      command.projectId !== projectId ||
      command.sourceId === command.targetId ||
      !Number.isSafeInteger(command.projectVersion) ||
      command.projectVersion < 1 ||
      !/^[0-9a-f]{64}$/u.test(command.previewDigest)
    ) {
      throw validationError('A Knowledge merge must be the only operation in a valid native merge ChangeSet');
    }
  }
  const operationWriteKeys = operations
    .flatMap(operation => operationWriteTargets(operation))
    .map(target => changeSetResourceKey(target.resource, target.id));
  if (JSON.stringify([...new Set(operationWriteKeys)].sort()) !== JSON.stringify([...declaredWriteKeys].sort())) {
    throw validationError('ChangeSet writeSet must exactly describe the operations');
  }
}
