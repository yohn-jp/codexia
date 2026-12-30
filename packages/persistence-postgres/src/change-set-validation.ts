import { createHash } from 'node:crypto';
import {
  assertProjectPath,
  isModulePreservationArchivePath,
  isPublishingRecordKey,
  NATIVE_CHANGE_SET_LIMITS,
  PUBLISHING_EPISODES_KEY,
  parsePublishingEpisodesRecord,
  parsePublishingShareGrantIndex,
} from '@codexia/contracts';
import { factReviewBatchInput } from '@codexia/contracts/fact-review';
import { isStoryMetadataPath } from '@codexia/contracts/story-notes';
import { VOCABULARY_MODULE, vocabularyRecord } from '@codexia/contracts/vocabulary';
import {
  type ChangeSetOperation,
  type ChangeSetReadSetEntry,
  type ChangeSetResource,
  type ChangeSetWriteSetEntry,
  CORE_DOCUMENT_PATHS,
  FACT_REVIEW_MODULE,
  HIERARCHY_CREATE_SOURCE,
  HIERARCHY_UPDATE_SOURCE,
  type HierarchyDocumentCreate,
  hierarchyDocumentPaths,
  type JsonObject,
  type KnowledgeMergeChangeCommand,
  MODULE_CHANGESET_SOURCE,
  type ProjectId,
  PUBLISHING_CHANGESET_SOURCE,
  SCRATCH_CHANGESET_SOURCE,
  STORY_ARTIFACTS,
  STORY_CHANGESET_SOURCE,
  VOCABULARY_CHANGESET_SOURCE,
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
    case 'story.artifact.save':
    case 'module.artifact.save':
    case 'scratch.file.save':
      return [{ resource: 'module_record', id: JSON.stringify([STORY_ARTIFACTS, operation.command.path]) }];
    case 'story.hierarchy.save':
      return [{ resource: 'module_record', id: JSON.stringify([CORE_DOCUMENT_PATHS, operation.command.documentId]) }];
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
    case 'evidence.fact-review.save':
      return [{ resource: 'module_record', id: JSON.stringify([FACT_REVIEW_MODULE, operation.command.assertionId]) }];
    case 'knowledge.merge':
      return knowledgeMergeWriteSet(operation.command);
    default: {
      const exhaustive: never = operation;
      throw validationError(`Unsupported ChangeSet operation: ${String(exhaustive)}`);
    }
  }
}

/** A state file under the module's own root. */
function isModuleArtifactPath(moduleId: string, path: string): boolean {
  if (!path.startsWith(`meta/scriptorium/modules/${moduleId}/`) || isModulePreservationArchivePath(path)) return false;
  try {
    assertProjectPath(path);
    return true;
  } catch {
    return false;
  }
}

/** Story metadata outside the hierarchy, whose documents own their own title, parent and order. */
function isStoryArtifactPath(path: string): boolean {
  if (!isStoryMetadataPath(path) || path.startsWith('plot/volumes/')) return false;
  try {
    assertProjectPath(path);
    return true;
  } catch {
    return false;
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
  if (provenance.source === HIERARCHY_CREATE_SOURCE) {
    if (first?.type !== 'document.create' || !first.hierarchy)
      throw validationError('A hierarchy create requires a canonical native document creation');
    if (operations.length > 1) {
      const parent = first.hierarchy;
      if (
        parent.kind !== 'chapter' ||
        operations.length > NATIVE_CHANGE_SET_LIMITS.operations ||
        Buffer.byteLength(JSON.stringify(operations), 'utf8') > NATIVE_CHANGE_SET_LIMITS.operationsJsonBytes
      )
        throw validationError('A hierarchy batch must create one chapter and bounded child scenes');
      const logicalIds = new Set([parent.logicalId]);
      const documentIds = new Set([first.command.documentId]);
      for (const child of operations.slice(1)) {
        if (
          child.type !== 'document.create' ||
          child.hierarchy?.kind !== 'scene' ||
          child.hierarchy.volume.documentId !== parent.volume.documentId ||
          child.hierarchy.volume.lookupId !== parent.volume.lookupId ||
          child.hierarchy.chapter.documentId !== first.command.documentId ||
          child.hierarchy.chapter.lookupId !== parent.logicalId ||
          logicalIds.has(child.hierarchy.logicalId) ||
          documentIds.has(child.command.documentId)
        )
          throw validationError('A hierarchy batch must create distinct scenes under its new chapter');
        logicalIds.add(child.hierarchy.logicalId);
        documentIds.add(child.command.documentId);
      }
    }
  }
  if (
    provenance.source === HIERARCHY_UPDATE_SOURCE &&
    operations.some(
      operation =>
        operation.type !== 'document.update' ||
        operation.command.position !== undefined ||
        !readSet.some(
          entry =>
            entry.resource === 'document' &&
            entry.id === operation.command.documentId &&
            entry.expectedVersion === operation.command.expectedVersion,
        ),
    )
  ) {
    throw validationError('A hierarchy update must contain explicit, versioned document updates');
  }
  if (provenance.source === PUBLISHING_CHANGESET_SOURCE) {
    const observation = readSet[0];
    if (
      operations.length !== 1 ||
      first?.type !== 'module.record.save' ||
      first.command.moduleId !== 'publishing' ||
      !isPublishingRecordKey(first.command.key) ||
      !provenance.actorId?.trim() ||
      readSet.length !== 1 ||
      observation?.resource !== 'module_record' ||
      observation.id !== JSON.stringify(['publishing', first.command.key]) ||
      observation.expectedVersion !== first.command.expectedVersion
    ) {
      throw validationError('Publishing ChangeSets require one versioned Publishing record update');
    }
    const { key, value } = first.command;
    let normalized: JsonObject;
    try {
      normalized = key === PUBLISHING_EPISODES_KEY ? parsePublishingEpisodesRecord(value) : parsePublishingShareGrantIndex(value);
    } catch {
      throw validationError('Publishing record does not match its canonical format');
    }
    if (digest(normalized) !== digest(value)) throw validationError('Publishing record is not normalized');
  }
  if (provenance.source === VOCABULARY_CHANGESET_SOURCE) {
    const observation = readSet[0];
    if (
      operations.length !== 1 ||
      first?.type !== 'module.record.save' ||
      first.command.moduleId !== VOCABULARY_MODULE ||
      !vocabularyRecord.safeParse(first.command.value).success ||
      !provenance.actorId?.trim() ||
      readSet.length !== 1 ||
      observation?.resource !== 'module_record' ||
      observation.id !== JSON.stringify([VOCABULARY_MODULE, first.command.key]) ||
      observation.expectedVersion !== first.command.expectedVersion
    ) {
      throw validationError('Vocabulary ChangeSets require one versioned vocabulary record update');
    }
  }
  const createdDocuments = new Map<string, HierarchyDocumentCreate>();
  const createdLogicalIds = new Set<string>();
  for (const operation of operations) {
    if (provenance.source === STORY_CHANGESET_SOURCE && operation.type === 'document.create' && operation.hierarchy) {
      const { documentId } = operation.command;
      if (!documentId || createdDocuments.has(documentId) || createdLogicalIds.has(operation.hierarchy.logicalId))
        throw validationError('A Story ChangeSet must create distinct hierarchy documents');
      createdDocuments.set(documentId, operation.hierarchy);
      createdLogicalIds.add(operation.hierarchy.logicalId);
    }
    // Attributes saved beside a creation replace its initial record, so they keep its identity and paths.
    if (operation.type === 'story.hierarchy.save') {
      const created = createdDocuments.get(operation.command.documentId);
      if (created) {
        const paths = hierarchyDocumentPaths(created);
        if (
          operation.command.expectedVersion !== null ||
          operation.command.metadataPath !== paths.metadataPath ||
          operation.command.manuscriptPath !== paths.manuscriptPath ||
          operation.command.metadata.id !== created.logicalId
        )
          throw validationError('Attributes of a new hierarchy document must keep its identity and paths');
      }
    }
    if (
      operation.type === 'story.artifact.save' ||
      operation.type === 'story.hierarchy.save' ||
      operation.type === 'module.artifact.save' ||
      operation.type === 'scratch.file.save'
    ) {
      const admitted =
        operation.type === 'module.artifact.save'
          ? (provenance.source === STORY_CHANGESET_SOURCE || provenance.source === MODULE_CHANGESET_SOURCE) &&
            provenance.details.moduleId === operation.command.moduleId &&
            isModuleArtifactPath(operation.command.moduleId, operation.command.path)
          : operation.type === 'scratch.file.save'
            ? provenance.source === SCRATCH_CHANGESET_SOURCE && operation.command.path.startsWith('meta/scratch/')
            : provenance.source === STORY_CHANGESET_SOURCE;
      if (!admitted || !provenance.actorId?.trim()) throw validationError('Source file operations require their owning module ChangeSet');
      const [target] = operationWriteTargets(operation);
      if (
        !readSet.some(
          entry =>
            entry.resource === 'module_record' && entry.id === target?.id && entry.expectedVersion === operation.command.expectedVersion,
        )
      )
        throw validationError('Source file operations must declare their observed record version');
      if (operation.type === 'story.artifact.save' && !isStoryArtifactPath(operation.command.path))
        throw validationError('A Story source file must be Story metadata');
    }
    if (
      operation.type === 'document.create' &&
      operation.hierarchy !== undefined &&
      provenance.source !== HIERARCHY_CREATE_SOURCE &&
      provenance.source !== STORY_CHANGESET_SOURCE
    ) {
      throw validationError('Hierarchy documents require a native hierarchy ChangeSet');
    }
    if (
      operation.type === 'evidence.fact-review.save' &&
      (provenance.source !== 'native-knowledge-service' ||
        !factReviewBatchInput.safeParse(operation.command.reviews).success ||
        (operation.command.expectedVersion !== null &&
          (!Number.isSafeInteger(operation.command.expectedVersion) || operation.command.expectedVersion < 1)))
    )
      throw validationError('Fact reviews require a typed native Knowledge ChangeSet');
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
      operation.command.moduleId === VOCABULARY_MODULE &&
      provenance.source !== VOCABULARY_CHANGESET_SOURCE
    ) {
      throw validationError('Vocabulary records require a vocabulary ChangeSet');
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
