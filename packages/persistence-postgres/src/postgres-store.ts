import { createHash, randomUUID } from 'node:crypto';
import {
  assertProjectPath,
  isHierarchyKind,
  isPublishingRecordKey,
  NLP_FEATURE_SETTINGS_KEY,
  NLP_LEGACY_FEATURE_SETTINGS_PATH,
  nextOrderKey,
  PRIVATE_PUBLISHING_PATHS,
  PUBLISHING_EPISODES_KEY,
  parseNlpFeatureSettings,
  parsePublishingEpisodesRecord,
  parsePublishingShareGrantIndex,
} from '@codexia/contracts';
import {
  type Assertion,
  type AssertionEvidence,
  type AssertionId,
  assertRevisionUtf16Boundary,
  type ChangeSet,
  type ChangeSetApplicationResult,
  type ChangeSetId,
  type ChangeSetOperation,
  type ChangeSetOperationResult,
  type ChangeSetReadSetEntry,
  type ChangeSetResource,
  type ChangeSetWriteSetEntry,
  CORE_DOCUMENT_PATHS,
  type CreateChangeSetCommand,
  type CreateDocumentCommand,
  type CreateProjectCommand,
  type DeleteDocumentCommand,
  type Document,
  type DocumentHeadRevisionHash,
  type DocumentHeadRevisionLookup,
  type DocumentId,
  type DocumentRevision,
  type DocumentRevisionKey,
  type DocumentRevisionPage,
  type DocumentWriteResult,
  type EvidenceAnchor,
  type EvidenceAnchorHistory,
  type EvidenceId,
  type EvidenceLinkPage,
  HIERARCHY_CREATE_SOURCE,
  HIERARCHY_DELETE_SOURCE,
  HIERARCHY_REORDER_SOURCE,
  type HierarchyDocumentCreate,
  hierarchyDocumentPaths,
  type IdempotencyKey,
  type JsonObject,
  type KnowledgeAlias,
  type KnowledgeGraphBatch,
  type KnowledgeGraphBatchLimits,
  type KnowledgeMergeChangeCommand,
  type KnowledgeNode,
  type KnowledgeNodeId,
  type KnowledgeNodeSearch,
  type KnowledgeProjectionBatch,
  type KnowledgeProjectionBatchLimits,
  type KnowledgeRelation,
  type KnowledgeRelationId,
  type LinkAssertionEvidenceCommand,
  type MentionLink,
  type ModuleRecord,
  NLP_FEATURE_SETTINGS_CHANGESET_SOURCE,
  type OpenWorkExportRows,
  type Persistence,
  PersistenceError,
  type PersistenceReader,
  type PersistenceTransaction,
  type Project,
  type ProjectId,
  type ProjectPageCursor,
  type ProposalReviewQueueOptions,
  type ProposeKnowledgeMergeCommand,
  PUBLISHING_CHANGESET_SOURCE,
  type RestoreDocumentRevisionCommand,
  type RevisionId,
  replayDocumentTextChanges,
  type SaveAssertionCommand,
  type SaveDocumentCommand,
  type SaveEvidenceAnchorCommand,
  type SaveKnowledgeAliasCommand,
  type SaveKnowledgeNodeCommand,
  type SaveKnowledgeRelationCommand,
  type SaveMentionLinkCommand,
  type SaveModuleRecordCommand,
  splitsUtf16SurrogatePair,
  type TextChange,
  type UpdateDocumentCommand,
  type UpdateProjectCommand,
} from '@codexia/persistence-contracts';
import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';
import { isLiveKnowledgeAlias, isLiveKnowledgeRelation } from './knowledge-merge/conflicts.js';
import { applyKnowledgeMerge, generatedSourceNameAlias, knowledgeMergeOperation, planKnowledgeMerge } from './knowledge-merge.js';

type DbRow = QueryResultRow;

const KNOWLEDGE_PROJECTION_NODE_BATCH_SIZE = 32;
const KNOWLEDGE_PROJECTION_EVIDENCE_BATCH_SIZE = 128;
const KNOWLEDGE_PROJECTION_REVISION_BATCH_SIZE = 32;
const MAX_ACTIVE_DOCUMENTS_PER_PROJECT = 999;

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) result.push(values.slice(offset, offset + size));
  return result;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  throw new Error(`Unexpected database string value: ${String(value)}`);
}

function asNullableString(value: unknown): string | null {
  return value === null ? null : asString(value);
}

function firstRow<Row>(result: { rows: Row[] }): Row {
  const row = result.rows[0];
  if (row === undefined) throw new Error('The statement returned no row');
  return row;
}

function asNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  throw new Error(`Unexpected database number value: ${String(value)}`);
}

function asNullableNumber(value: unknown): number | null {
  return value === null ? null : asNumber(value);
}

function asJsonObject(value: unknown): JsonObject {
  if (typeof value === 'string') return JSON.parse(value) as JsonObject;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
  throw new Error('Unexpected database JSON object value');
}

function asJsonArray<T>(value: unknown): T[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (Array.isArray(parsed)) return parsed as T[];
  throw new Error('Unexpected database JSON array value');
}

function mapProject(row: DbRow): Project {
  return {
    id: asString(row.id) as ProjectId,
    title: asString(row.title),
    settings: asJsonObject(row.settings),
    version: asNumber(row.version),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapDocument(row: DbRow): Document {
  return {
    id: asString(row.id) as DocumentId,
    projectId: asString(row.project_id) as ProjectId,
    parentId: asNullableString(row.parent_id) as DocumentId | null,
    kind: asString(row.kind),
    title: asString(row.title),
    orderKey: asString(row.order_key),
    headRevisionId: asNullableString(row.head_revision_id) as RevisionId | null,
    version: asNumber(row.version),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapRevision(row: DbRow): DocumentRevision {
  return {
    id: asString(row.id) as RevisionId,
    projectId: asString(row.project_id) as ProjectId,
    documentId: asString(row.document_id) as DocumentId,
    parentRevisionId: asNullableString(row.parent_revision_id) as RevisionId | null,
    markdown: asString(row.markdown),
    sha256: asString(row.sha256).trim(),
    authorId: asString(row.author_id),
    createdAt: asString(row.created_at),
  };
}

function mapKnowledgeNode(row: DbRow): KnowledgeNode {
  return {
    id: asString(row.id) as KnowledgeNodeId,
    projectId: asString(row.project_id) as ProjectId,
    type: asString(row.type),
    name: asString(row.name),
    attributes: asJsonObject(row.attributes),
    status: asString(row.status) as KnowledgeNode['status'],
    version: asNumber(row.version),
    deletedAt: asNullableString(row.deleted_at),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapKnowledgeAlias(row: DbRow): KnowledgeAlias {
  return {
    id: asString(row.id) as KnowledgeAlias['id'],
    projectId: asString(row.project_id) as ProjectId,
    nodeId: asString(row.node_id) as KnowledgeNodeId,
    surface: asString(row.surface),
    normalized: asString(row.normalized),
    scope: asNullableString(row.scope),
    status: asString(row.status) as KnowledgeAlias['status'],
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapKnowledgeRelation(row: DbRow): KnowledgeRelation {
  return {
    id: asString(row.id) as KnowledgeRelationId,
    projectId: asString(row.project_id) as ProjectId,
    sourceId: asString(row.source_id) as KnowledgeNodeId,
    targetId: asString(row.target_id) as KnowledgeNodeId,
    type: asString(row.type),
    attributes: asJsonObject(row.attributes),
    validity: asJsonObject(row.validity),
    status: asString(row.status) as KnowledgeRelation['status'],
    version: asNumber(row.version),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapEvidenceAnchor(row: DbRow): EvidenceAnchor {
  return {
    id: asString(row.id) as EvidenceId,
    projectId: asString(row.project_id) as ProjectId,
    documentId: asString(row.document_id) as DocumentId,
    revisionId: asString(row.current_revision_id) as RevisionId,
    fromUtf16: asNumber(row.from_utf16),
    toUtf16: asNumber(row.to_utf16),
    quoteSha256: asString(row.quote_sha256).trim(),
    status: asString(row.status) as EvidenceAnchor['status'],
    version: asNumber(row.version),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapAssertion(row: DbRow): Assertion {
  return {
    id: asString(row.id) as AssertionId,
    projectId: asString(row.project_id) as ProjectId,
    proposition: asJsonObject(row.proposition),
    modality: asString(row.modality),
    perspective: asString(row.perspective),
    narrativeTime: asJsonObject(row.narrative_time),
    confidence: asNullableNumber(row.confidence),
    status: asString(row.status) as Assertion['status'],
    version: asNumber(row.version),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapChangeSet(row: DbRow): ChangeSet {
  return {
    id: asString(row.id) as ChangeSetId,
    projectId: asString(row.project_id) as ProjectId,
    authorId: asString(row.author_id),
    status: asString(row.status) as ChangeSet['status'],
    operations: asJsonArray<ChangeSetOperation>(row.operations),
    readSet: asJsonArray<ChangeSet['readSet'][number]>(row.read_set),
    writeSet: asJsonArray<ChangeSet['writeSet'][number]>(row.write_set),
    provenance: asJsonObject(row.provenance) as unknown as ChangeSet['provenance'],
    version: asNumber(row.version),
    idempotencyKey: asString(row.idempotency_key),
    createdAt: asString(row.created_at),
    approvedAt: asNullableString(row.approved_at),
    approvedBy: asNullableString(row.approved_by),
    appliedAt: asNullableString(row.applied_at),
    rejectedAt: asNullableString(row.rejected_at),
    rejectedBy: asNullableString(row.rejected_by),
  };
}

function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function canonicalValue(value: unknown): unknown {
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

function digest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)), 'utf8')
    .digest('hex');
}

function bodyDigest(markdown: string): string {
  return createHash('sha256').update(markdown, 'utf8').digest('hex');
}

function validationError(message: string): PersistenceError {
  return new PersistenceError('validation', message);
}

function notFound(resource: string, id: string): PersistenceError {
  return new PersistenceError('not_found', `${resource} was not found`, { resource, id });
}

function conflict(resource: string, id: string, expected: string | number | null, actual: string | number | null): PersistenceError {
  return new PersistenceError('conflict', `${resource} changed since it was read`, { resource, id, expected, actual });
}

function idempotencyConflict(key: IdempotencyKey): PersistenceError {
  return new PersistenceError('idempotency_conflict', 'Idempotency key was already used for a different request', {
    resource: 'idempotency_key',
    id: key,
  });
}

function assertNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) throw validationError(`${field} must not be empty`);
}

function assertHash(value: string, field: string): void {
  if (!/^[0-9a-f]{64}$/u.test(value)) throw validationError(`${field} must be a lowercase SHA-256 digest`);
}

function assertConfidence(value: number | null): void {
  if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1)) {
    throw validationError('confidence must be between zero and one');
  }
}

function restoreTextChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];

  const sharedLength = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < sharedLength && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;

  let suffix = 0;
  while (suffix < sharedLength && before.charCodeAt(before.length - suffix - 1) === after.charCodeAt(after.length - suffix - 1)) {
    suffix++;
  }

  // When the matches overlap, repeated text could belong to either edge of the edit.
  // Preserve only the portions that are unchanged under both alignments.
  let fromUtf16 = Math.min(prefix, sharedLength - suffix);
  let retainedSuffix = Math.min(suffix, sharedLength - prefix);
  if (splitsUtf16SurrogatePair(before, fromUtf16) || splitsUtf16SurrogatePair(after, fromUtf16)) fromUtf16--;
  if (splitsUtf16SurrogatePair(before, before.length - retainedSuffix) || splitsUtf16SurrogatePair(after, after.length - retainedSuffix)) {
    retainedSuffix--;
  }
  return [{ fromUtf16, toUtf16: before.length - retainedSuffix, insert: after.slice(fromUtf16, after.length - retainedSuffix) }];
}

function mapTextOffset(offset: number, changes: readonly TextChange[], boundary: 'start' | 'end', insideReplacement: -1 | 1): number {
  let delta = 0;
  for (const change of changes) {
    const insertedLength = change.insert.length;
    const removedLength = change.toUtf16 - change.fromUtf16;
    if (offset < change.fromUtf16) break;
    // A replacement starts after its left boundary. Insertions exactly on
    // either boundary stay outside the quote, even if another edit touches it.
    if (offset === change.fromUtf16 && (removedLength > 0 || boundary === 'end')) break;
    if (offset < change.toUtf16) return change.fromUtf16 + delta + (insideReplacement > 0 ? insertedLength : 0);
    delta += insertedLength - removedLength;
  }
  return offset + delta;
}

function textAnchorWasTouched(anchor: Pick<EvidenceAnchor, 'fromUtf16' | 'toUtf16'>, changes: readonly TextChange[]): boolean {
  return changes.some(change =>
    change.fromUtf16 === change.toUtf16
      ? change.fromUtf16 > anchor.fromUtf16 && change.fromUtf16 < anchor.toUtf16
      : change.fromUtf16 < anchor.toUtf16 && change.toUtf16 > anchor.fromUtf16,
  );
}

function encodeCursor(value: unknown): string {
  return asString(value);
}

function mapMentionLink(row: DbRow): MentionLink {
  return {
    projectId: asString(row.project_id) as ProjectId,
    evidenceId: asString(row.evidence_id) as EvidenceId,
    nodeId: asString(row.node_id) as KnowledgeNodeId,
    status: asString(row.status) as MentionLink['status'],
    source: asString(row.source),
    confidence: asNullableNumber(row.confidence),
    extractorVersion: asNullableString(row.extractor_version),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapAssertionEvidence(row: DbRow): AssertionEvidence {
  return {
    projectId: asString(row.project_id) as ProjectId,
    assertionId: asString(row.assertion_id) as AssertionId,
    evidenceId: asString(row.evidence_id) as EvidenceId,
    role: asString(row.evidence_role) as AssertionEvidence['role'],
    createdAt: asString(row.created_at),
  };
}

function databaseUnavailable(): PersistenceError {
  return new PersistenceError('unavailable', 'PostgreSQL persistence is not ready');
}

function databaseError(error: unknown): unknown {
  if (error instanceof PersistenceError) return error;
  // pg reports a socket closed by the server (idle-in-transaction termination, restart) without a SQLSTATE.
  if (error instanceof Error && /^(Connection terminated|Client has encountered a connection error)/u.test(error.message)) {
    return databaseUnavailable();
  }
  if (!error || typeof error !== 'object' || !('code' in error)) return error;
  const code = (error as { code?: unknown }).code;
  if (
    typeof code === 'string' &&
    (/^08\d{3}$/u.test(code) || ['57P01', '57P02', '57P03', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(code))
  ) {
    return databaseUnavailable();
  }
  if (code === '55P03' || code === '57014' || code === '25P03') return databaseUnavailable();
  if (code === '23505') return new PersistenceError('conflict', 'A persistence constraint rejected the write');
  if (code === '23503' || code === '23514' || code === '22P02' || code === '22021' || code === '22P05') {
    return new PersistenceError('validation', 'A persistence constraint rejected the write');
  }
  return error;
}

function operationWriteTargets(operation: ChangeSetOperation): readonly ChangeSetWriteSetEntry[] {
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

function knowledgeMergeWriteSet(command: KnowledgeMergeChangeCommand): readonly ChangeSetWriteSetEntry[] {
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

type KnowledgeMergePlan = Awaited<ReturnType<typeof planKnowledgeMerge>>;

function knowledgeMergeReadSet(plan: KnowledgeMergePlan, command: KnowledgeMergeChangeCommand): readonly ChangeSetReadSetEntry[] {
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

function changeSetResourceKey(resource: ChangeSetResource, id: string): string {
  return `${resource}:${id}`;
}

function validateChangeSetOperations(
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

class PostgresTransaction implements PersistenceTransaction {
  private readonly pendingProjectVersions = new Set<ProjectId>();
  private readonly finalizedProjectVersions = new Set<ProjectId>();

  constructor(
    private readonly client: PoolClient,
    private readonly readOnly: boolean,
  ) {}

  private async query<Row extends DbRow = DbRow>(text: string, values: readonly unknown[] = []) {
    return this.client.query<Row>(text, [...values]);
  }

  private ensureWritable(): void {
    if (this.readOnly) throw new Error('Cannot write through a persistence read snapshot');
  }

  private markChanged(projectId: ProjectId): void {
    if (!this.finalizedProjectVersions.has(projectId)) this.pendingProjectVersions.add(projectId);
  }

  async finalizeProjectVersions(projectId?: ProjectId): Promise<void> {
    this.ensureWritable();
    const projects = [...this.pendingProjectVersions].filter(id => projectId === undefined || id === projectId).sort();
    if (projects.length === 0) return;
    for (const id of projects) {
      this.pendingProjectVersions.delete(id);
      this.finalizedProjectVersions.add(id);
    }
    await this.query('UPDATE project SET version = version + 1, updated_at = clock_timestamp() WHERE id = ANY($1::uuid[])', [projects]);
  }

  async *scanOpenWorkExport<K extends keyof OpenWorkExportRows>(
    projectId: ProjectId,
    section: K,
    maximumRowBytes: number,
  ): AsyncIterable<OpenWorkExportRows[K]> {
    const sources: {
      [P in keyof OpenWorkExportRows]: {
        table: string;
        projectColumn?: string;
        key: readonly string[];
        filter?: string;
        size?: string;
        map: (row: DbRow) => OpenWorkExportRows[P];
      };
    } = {
      project: { table: 'project', projectColumn: 'id', key: ['id'], map: mapProject },
      // Match the sibling ordering in listDocuments, including the database collation and the ID tie-breaker.
      documents: {
        table: 'document',
        key: ['order_key', 'id'],
        map: row => ({ ...mapDocument(row), deletedAt: asNullableString(row.deleted_at) }),
      },
      revisions: { table: 'document_revision', key: ['document_id', 'id'], size: 'octet_length(selected.markdown)', map: mapRevision },
      nodes: { table: 'knowledge_node', key: ['id'], map: mapKnowledgeNode },
      aliases: { table: 'knowledge_alias', key: ['id'], map: mapKnowledgeAlias },
      relations: { table: 'knowledge_relation', key: ['id'], map: mapKnowledgeRelation },
      anchors: { table: 'text_anchor', key: ['id'], map: mapEvidenceAnchor },
      mentions: { table: 'mention_link', key: ['evidence_id', 'node_id'], map: mapMentionLink },
      assertions: { table: 'assertion', key: ['id'], map: mapAssertion },
      assertionEvidence: {
        table: 'assertion_evidence',
        key: ['assertion_id', 'evidence_id'],
        map: row => ({ ...mapAssertionEvidence(row), assertionId: asString(row.assertion_id) as AssertionId }),
      },
      moduleRecords: {
        table: 'module_record',
        key: ['module_id', 'key'],
        filter: "AND module_id NOT LIKE 'core.authority.%'",
        map: row => this.mapModuleRecord(row),
      },
      omittedAuthority: {
        table:
          "(SELECT project_id, count(*)::int AS count FROM module_record WHERE module_id LIKE 'core.authority.%' GROUP BY project_id) AS authority",
        key: ['project_id'],
        map: row => ({ count: asNumber(row.count) }),
      },
    };
    const source = sources[section];
    const columns = source.key.join(', ');
    const parameters = source.key.map((column, i) => {
      const parameterType = section === 'moduleRecords' || column === 'order_key' ? 'text' : 'uuid';
      return `$${i + 4}::${parameterType}`;
    });
    const cursor = parameters.join(', ');
    let after: readonly (string | null)[] = source.key.map(() => null);
    const pageBytes = Math.min(maximumRowBytes, 2 * 1024 * 1024);
    while (true) {
      const { rows } = await this.query(
        `WITH selected AS MATERIALIZED (
           SELECT * FROM ${source.table} WHERE ${source.projectColumn ?? 'project_id'} = $1
             ${source.filter ?? ''} AND (${parameters[0]} IS NULL OR ROW(${columns}) > ROW(${cursor}))
           ORDER BY ${columns} LIMIT 64
         ), sizes AS (
           SELECT selected.*, ${source.size ?? 'octet_length(row_to_json(selected)::text)'} AS row_bytes FROM selected
         ), budget AS (
           SELECT sizes.*, row_number() OVER (ORDER BY ${columns}) AS ordinal,
             sum(row_bytes) OVER (ORDER BY ${columns}) AS page_bytes FROM sizes
         ) SELECT ${columns},
           CASE WHEN row_bytes <= $2 THEN to_jsonb(budget) - 'ordinal' - 'row_bytes' - 'page_bytes' END AS payload
           FROM budget WHERE ordinal = 1 OR page_bytes <= $3 ORDER BY ${columns}`,
        [projectId, maximumRowBytes, pageBytes, ...after],
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        if (row.payload === null) throw new PersistenceError('export_limit', 'Open work export exceeds the maximum row size');
        yield source.map(row.payload);
      }
      after = source.key.map(column => asString(rows.at(-1)?.[column]));
    }
  }

  async getProject(projectId: ProjectId): Promise<Project | undefined> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(projectId)) return undefined;
    const result = await this.query('SELECT * FROM project WHERE id = $1', [projectId]);
    return result.rows[0] ? mapProject(result.rows[0]) : undefined;
  }

  async listProjectPage(limit: number, after?: ProjectPageCursor, ids?: readonly ProjectId[]): Promise<readonly Project[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 201) throw validationError('Project page read must be between 1 and 201');
    if (
      after &&
      (!Number.isFinite(Date.parse(after.updatedAt)) ||
        new Date(after.updatedAt).toISOString() !== after.updatedAt ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(after.id))
    ) {
      throw validationError('Project page cursor is invalid');
    }
    if (ids) {
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
      ids = ids.filter(id => uuid.test(id));
      if (ids.length === 0) return [];
    }
    const result = await this.query(
      `SELECT * FROM project
       WHERE ($4::uuid[] IS NULL OR id = ANY($4::uuid[])) AND ($2::timestamptz IS NULL OR date_trunc('milliseconds',updated_at) < $2::timestamptz OR
         (date_trunc('milliseconds',updated_at) = $2::timestamptz AND id > $3::uuid))
       ORDER BY date_trunc('milliseconds',updated_at) DESC, id ASC
       LIMIT $1`,
      [limit, after?.updatedAt ?? null, after?.id ?? null, ids ?? null],
    );
    return result.rows.map(mapProject);
  }

  async getDocument(projectId: ProjectId, documentId: DocumentId): Promise<Document | undefined> {
    const result = await this.query('SELECT * FROM document WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL', [
      projectId,
      documentId,
    ]);
    return result.rows[0] ? mapDocument(result.rows[0]) : undefined;
  }

  async listDocuments(projectId: ProjectId, parentId?: DocumentId | null, limit = 500): Promise<readonly Document[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw validationError('Document page size must be between 1 and 1000');
    const result =
      parentId === undefined
        ? await this.query(
            'SELECT * FROM document WHERE project_id = $1 AND deleted_at IS NULL ORDER BY parent_id NULLS FIRST, order_key, id LIMIT $2',
            [projectId, limit],
          )
        : await this.query(
            'SELECT * FROM document WHERE project_id = $1 AND deleted_at IS NULL AND parent_id IS NOT DISTINCT FROM $2 ORDER BY order_key, id LIMIT $3',
            [projectId, parentId, limit],
          );
    return result.rows.map(mapDocument);
  }

  async getRevision(
    projectId: ProjectId,
    documentId: DocumentId,
    revisionId: RevisionId,
    throughHead?: RevisionId,
  ): Promise<DocumentRevision | undefined> {
    const result =
      throughHead === undefined
        ? await this.query('SELECT * FROM document_revision WHERE project_id = $1 AND document_id = $2 AND id = $3', [
            projectId,
            documentId,
            revisionId,
          ])
        : await this.query(
            `WITH RECURSIVE ancestry(id,parent_revision_id) AS (
          SELECT id,parent_revision_id FROM document_revision WHERE project_id=$1 AND document_id=$2 AND id=$4
          UNION ALL
          SELECT r.id,r.parent_revision_id FROM document_revision r JOIN ancestry a ON r.id=a.parent_revision_id
          WHERE r.project_id=$1 AND r.document_id=$2
        )
        SELECT r.* FROM document_revision r JOIN ancestry a ON r.id=a.id
        WHERE r.project_id=$1 AND r.document_id=$2 AND r.id=$3`,
            [projectId, documentId, revisionId, throughHead],
          );
    return result.rows[0] ? mapRevision(result.rows[0]) : undefined;
  }

  private async selectDocumentHeadRevisions(projectId: ProjectId, heads: readonly DocumentRevisionKey[], includeBody: boolean) {
    if (heads.length === 0) return [];
    const fields = includeBody
      ? 'revision.project_id, revision.document_id, revision.id, revision.parent_revision_id, revision.markdown, revision.sha256, revision.author_id, revision.created_at'
      : 'revision.sha256';
    const result = await this.query(
      `SELECT requested.document_id AS requested_document_id, requested.revision_id AS requested_revision_id, ${fields}
       FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY
         AS requested(document_id, revision_id, request_order)
       LEFT JOIN document_revision AS revision
         ON revision.project_id = $1 AND revision.document_id = requested.document_id AND revision.id = requested.revision_id
       ORDER BY requested.request_order`,
      [projectId, heads.map(head => head.documentId), heads.map(head => head.revisionId)],
    );
    return result.rows;
  }

  async getDocumentHeadRevisions(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
  ): Promise<readonly DocumentHeadRevisionLookup[]> {
    return (await this.selectDocumentHeadRevisions(projectId, heads, true)).map(row => ({
      documentId: asString(row.requested_document_id) as DocumentId,
      revisionId: asString(row.requested_revision_id) as RevisionId,
      revision: row.id === null ? null : mapRevision(row),
    }));
  }

  async getDocumentHeadRevisionHashes(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
  ): Promise<readonly DocumentHeadRevisionHash[]> {
    return (await this.selectDocumentHeadRevisions(projectId, heads, false)).map(row => ({
      documentId: asString(row.requested_document_id) as DocumentId,
      revisionId: asString(row.requested_revision_id) as RevisionId,
      sha256: row.sha256 === null ? null : asString(row.sha256).trim(),
    }));
  }

  async listRevisions(
    projectId: ProjectId,
    documentId: DocumentId,
    limit: number,
    before?: string,
    throughHead?: RevisionId,
  ): Promise<DocumentRevisionPage> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('Revision page size must be between 1 and 200');
    const ancestry =
      throughHead === undefined
        ? ''
        : `WITH RECURSIVE ancestry(id,parent_revision_id) AS (
      SELECT id,parent_revision_id FROM document_revision WHERE project_id=$1 AND document_id=$2 AND id=$5
      UNION ALL
      SELECT r.id,r.parent_revision_id FROM document_revision r JOIN ancestry a ON r.id=a.parent_revision_id
      WHERE r.project_id=$1 AND r.document_id=$2
    )`;
    const result = await this.query(
      `${ancestry} SELECT revision.* FROM document_revision AS revision
       ${throughHead === undefined ? '' : 'JOIN ancestry ON revision.id=ancestry.id'}
       WHERE revision.project_id = $1 AND revision.document_id = $2
         AND ($3::uuid IS NULL OR (revision.created_at, revision.id) < (
           SELECT cursor.created_at, cursor.id FROM document_revision AS cursor
           WHERE cursor.project_id = $1 AND cursor.document_id = $2 AND cursor.id = $3
           ${throughHead === undefined ? '' : 'AND cursor.id IN (SELECT id FROM ancestry)'}
         ))
       ORDER BY revision.created_at DESC, revision.id DESC LIMIT $4`,
      [projectId, documentId, before ?? null, limit + 1, ...(throughHead === undefined ? [] : [throughHead])],
    );
    const hasMore = result.rows.length > limit;
    const rows = result.rows.slice(0, limit);
    return {
      revisions: rows.map(mapRevision),
      nextBefore: hasMore && rows.length > 0 ? encodeCursor(rows[rows.length - 1]?.id) : null,
    };
  }

  async listProjectRevisionHistory(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
    limit: number,
  ): Promise<readonly Pick<DocumentRevision, 'id' | 'documentId' | 'createdAt'>[]> {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 200 ||
      heads.length > 1000 ||
      new Set(heads.map(head => head.documentId)).size !== heads.length
    )
      throw validationError('Invalid project revision history bounds');
    if (!heads.length) return [];
    const result = await this.query(
      `WITH RECURSIVE ancestry(id, document_id, parent_revision_id, created_at, position) AS (
         SELECT r.id, r.document_id, r.parent_revision_id, r.created_at, h.position
         FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY AS h(document_id, revision_id, position)
         JOIN document_revision r ON r.project_id = $1 AND r.document_id = h.document_id AND r.id = h.revision_id
         UNION ALL
         SELECT r.id, r.document_id, r.parent_revision_id, r.created_at, a.position
         FROM ancestry a JOIN document_revision r
           ON r.project_id = $1 AND r.document_id = a.document_id AND r.id = a.parent_revision_id
       )
       SELECT id, document_id, created_at FROM ancestry
       ORDER BY date_trunc('milliseconds', created_at) DESC, position, created_at DESC, id DESC LIMIT $4`,
      [projectId, heads.map(head => head.documentId), heads.map(head => head.revisionId), limit],
    );
    return result.rows.map(row => ({
      id: asString(row.id) as RevisionId,
      documentId: asString(row.document_id) as DocumentId,
      createdAt: asString(row.created_at),
    }));
  }

  async getKnowledgeNode(projectId: ProjectId, nodeId: KnowledgeNodeId): Promise<KnowledgeNode | undefined> {
    const result = await this.query('SELECT * FROM knowledge_node WHERE project_id = $1 AND id = $2', [projectId, nodeId]);
    return result.rows[0] ? mapKnowledgeNode(result.rows[0]) : undefined;
  }

  async listKnowledgeNodes(projectId: ProjectId, limit = 100): Promise<readonly KnowledgeNode[]> {
    const result = await this.query(
      'SELECT * FROM knowledge_node WHERE project_id = $1 AND deleted_at IS NULL ORDER BY name, id LIMIT $2',
      [projectId, limit],
    );
    return result.rows.map(mapKnowledgeNode);
  }

  async searchKnowledgeNodes(projectId: ProjectId, search: KnowledgeNodeSearch): Promise<readonly KnowledgeNode[]> {
    if (!Number.isInteger(search.limit) || search.limit < 1 || search.limit > 101)
      throw validationError('Knowledge search page size must be between 1 and 101');
    const result = await this.query(
      `SELECT n.* FROM knowledge_node n
       WHERE n.project_id = $1 AND (n.deleted_at IS NULL OR $4::text = 'retired')
         AND ($2::text IS NULL OR lower(n.name) LIKE '%' || replace(replace(replace(lower($2), '!', '!!'), '%', '!%'), '_', '!_') || '%' ESCAPE '!'
           OR EXISTS (SELECT 1 FROM knowledge_alias a WHERE a.project_id = n.project_id AND a.node_id = n.id
             AND a.status IN ('proposed','confirmed','ambiguous')
             AND lower(a.surface) LIKE '%' || replace(replace(replace(lower($2), '!', '!!'), '%', '!%'), '_', '!_') || '%' ESCAPE '!'))
         AND ($3::text IS NULL OR n.type = $3)
         AND ($4::text IS NULL OR n.status = $4)
         AND ($5::text IS NULL OR (lower(n.name), n.id) > (lower($5), $6::uuid))
       ORDER BY lower(n.name), n.id LIMIT $7`,
      [
        projectId,
        search.query ?? null,
        search.type ?? null,
        search.status ?? null,
        search.after?.name ?? null,
        search.after?.id ?? null,
        search.limit,
      ],
    );
    return result.rows.map(mapKnowledgeNode);
  }

  async listAllKnowledgeNodes(projectId: ProjectId, limit = 1000): Promise<readonly KnowledgeNode[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Archive knowledge page size must be between 1 and 1000');
    const result = await this.query('SELECT * FROM knowledge_node WHERE project_id = $1 ORDER BY id LIMIT $2', [projectId, limit]);
    return result.rows.map(mapKnowledgeNode);
  }

  async listAssertions(projectId: ProjectId, limit = 1000): Promise<readonly Assertion[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Archive assertion page size must be between 1 and 1000');
    const result = await this.query('SELECT * FROM assertion WHERE project_id = $1 ORDER BY id LIMIT $2', [projectId, limit]);
    return result.rows.map(mapAssertion);
  }

  async listAssertionsReferencingNode(
    projectId: ProjectId,
    nodeId: KnowledgeNodeId,
    limit: number,
    afterId?: string,
  ): Promise<readonly Assertion[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1001)
      throw validationError('Assertion reference page size must be between 1 and 1001');
    // Exact value match at any depth (array elements included; object keys excluded). Callers still re-check each row.
    const result = await this.query(
      `SELECT * FROM assertion
       WHERE project_id = $1
         AND ($4::uuid IS NULL OR id > $4::uuid)
         AND (perspective = $2::text
           OR jsonb_path_exists(proposition, 'strict $.** ? (@ == $node)', jsonb_build_object('node', $2::text))
           OR jsonb_path_exists(narrative_time, 'strict $.** ? (@ == $node)', jsonb_build_object('node', $2::text)))
       ORDER BY id LIMIT $3`,
      [projectId, nodeId, limit, afterId ?? null],
    );
    return result.rows.map(mapAssertion);
  }

  async listKnowledgeAliases(projectId: ProjectId, nodeId: KnowledgeNodeId, limit = 500): Promise<readonly KnowledgeAlias[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Knowledge alias page size must be between 1 and 1000');
    const result = await this.query(
      'SELECT * FROM knowledge_alias WHERE project_id = $1 AND node_id = $2 ORDER BY normalized, id LIMIT $3',
      [projectId, nodeId, limit],
    );
    return result.rows.map(mapKnowledgeAlias);
  }

  async listKnowledgeRelations(projectId: ProjectId, nodeId: KnowledgeNodeId, limit = 500): Promise<readonly KnowledgeRelation[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Knowledge relation page size must be between 1 and 1000');
    const result = await this.query(
      'SELECT * FROM knowledge_relation WHERE project_id = $1 AND (source_id = $2 OR target_id = $2) ORDER BY type, id LIMIT $3',
      [projectId, nodeId, limit],
    );
    return result.rows.map(mapKnowledgeRelation);
  }

  async *scanKnowledgeGraphBatches(
    projectId: ProjectId,
    nodeIds: readonly KnowledgeNodeId[],
    limits: KnowledgeGraphBatchLimits,
  ): AsyncIterable<KnowledgeGraphBatch> {
    if (nodeIds.length > 1000) throw validationError('Knowledge projection node batch cannot exceed 1000 nodes');
    for (const [limit, label] of [
      [limits.aliasesPerNode, 'Knowledge alias'],
      [limits.relationsPerNode, 'Knowledge relation'],
    ] as const) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        throw validationError(`${label} page size must be between 1 and 1000`);
      }
    }
    for (const nodeChunk of chunks([...new Set(nodeIds)], KNOWLEDGE_PROJECTION_NODE_BATCH_SIZE)) {
      const aliases: KnowledgeGraphBatch['aliases'][number][] = [];
      const relations: KnowledgeGraphBatch['relations'][number][] = [];
      const aliasRows = await this.query(
        `SELECT selected.node_id AS parent_node_id, alias.*
         FROM unnest($2::uuid[]) AS selected(node_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM knowledge_alias AS item
           WHERE item.project_id = $1 AND item.node_id = selected.node_id
           ORDER BY item.normalized, item.id LIMIT $3
         ) AS alias
         ORDER BY selected.node_id, alias.normalized, alias.id`,
        [projectId, nodeChunk, limits.aliasesPerNode],
      );
      for (const row of aliasRows.rows) {
        aliases.push({ nodeId: asString(row.parent_node_id) as KnowledgeNodeId, alias: mapKnowledgeAlias(row) });
      }

      const relationRows = await this.query(
        `SELECT selected.node_id AS parent_node_id, relation.*
         FROM unnest($2::uuid[]) AS selected(node_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM knowledge_relation AS item
           WHERE item.project_id = $1 AND (item.source_id = selected.node_id OR item.target_id = selected.node_id)
           ORDER BY item.type, item.id LIMIT $3
         ) AS relation
         ORDER BY selected.node_id, relation.type, relation.id`,
        [projectId, nodeChunk, limits.relationsPerNode],
      );
      for (const row of relationRows.rows) {
        relations.push({ nodeId: asString(row.parent_node_id) as KnowledgeNodeId, relation: mapKnowledgeRelation(row) });
      }
      yield { aliases, relations };
    }
  }

  async readKnowledgeProjectionBatch(
    projectId: ProjectId,
    nodeIds: readonly KnowledgeNodeId[],
    limits: KnowledgeProjectionBatchLimits,
  ): Promise<KnowledgeProjectionBatch> {
    const validLimits: readonly [number, number, string][] = [
      [limits.mentionsPerNode, 500, 'Knowledge mention'],
      [limits.assertionsPerAnchor, 200, 'Evidence assertion'],
    ];
    for (const [limit, maximum, label] of validLimits) {
      if (!Number.isInteger(limit) || limit < 1 || limit > maximum) {
        throw validationError(`${label} page size must be between 1 and ${maximum}`);
      }
    }

    const aliases: { nodeId: KnowledgeNodeId; alias: KnowledgeAlias }[] = [];
    const relations: { nodeId: KnowledgeNodeId; relation: KnowledgeRelation }[] = [];
    for await (const graph of this.scanKnowledgeGraphBatches(projectId, nodeIds, limits)) {
      for (const alias of graph.aliases) aliases.push(alias);
      for (const relation of graph.relations) relations.push(relation);
    }

    const mentions: MentionLink[] = [];
    const uniqueNodeIds = [...new Set(nodeIds)];
    for (const nodeChunk of chunks(uniqueNodeIds, KNOWLEDGE_PROJECTION_NODE_BATCH_SIZE)) {
      const mentionRows = await this.query(
        `SELECT mention.*
         FROM unnest($2::uuid[]) AS selected(node_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM mention_link AS item
           WHERE item.project_id = $1 AND item.node_id = selected.node_id
           ORDER BY item.updated_at DESC, item.evidence_id LIMIT $3
         ) AS mention
         ORDER BY mention.node_id, mention.updated_at DESC, mention.evidence_id`,
        [projectId, nodeChunk, limits.mentionsPerNode],
      );
      mentions.push(...mentionRows.rows.map(mapMentionLink));
    }

    const evidenceIds = [...new Set(mentions.map(mention => mention.evidenceId))];
    const anchors: EvidenceAnchor[] = [];
    for (const evidenceChunk of chunks(evidenceIds, KNOWLEDGE_PROJECTION_EVIDENCE_BATCH_SIZE)) {
      const anchorRows = await this.query('SELECT * FROM text_anchor WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY id', [
        projectId,
        evidenceChunk,
      ]);
      anchors.push(...anchorRows.rows.map(mapEvidenceAnchor));
    }

    const revisionByKey = new Map<string, { documentId: DocumentId; revisionId: RevisionId }>();
    for (const anchor of anchors) {
      const key = JSON.stringify([anchor.documentId, anchor.revisionId]);
      if (!revisionByKey.has(key)) revisionByKey.set(key, { documentId: anchor.documentId, revisionId: anchor.revisionId });
    }
    const revisionPairs = [...revisionByKey.values()].sort(
      (left, right) => left.documentId.localeCompare(right.documentId) || left.revisionId.localeCompare(right.revisionId),
    );
    const revisions: DocumentRevision[] = [];
    for (const revisionChunk of chunks(revisionPairs, KNOWLEDGE_PROJECTION_REVISION_BATCH_SIZE)) {
      const revisionRows = await this.query(
        `SELECT revision.* FROM unnest($2::uuid[], $3::uuid[]) AS requested(document_id, revision_id)
         JOIN document_revision AS revision
           ON revision.project_id = $1 AND revision.document_id = requested.document_id AND revision.id = requested.revision_id
         ORDER BY requested.document_id, requested.revision_id`,
        [projectId, revisionChunk.map(pair => pair.documentId), revisionChunk.map(pair => pair.revisionId)],
      );
      revisions.push(...revisionRows.rows.map(mapRevision));
    }

    const assertionEvidence: { evidenceId: EvidenceId; link: AssertionEvidence }[] = [];
    for (const evidenceChunk of chunks(evidenceIds, KNOWLEDGE_PROJECTION_EVIDENCE_BATCH_SIZE)) {
      for (const link of await this.readEvidenceAssertionsBatch(projectId, evidenceChunk, limits.assertionsPerAnchor)) {
        assertionEvidence.push({ evidenceId: link.evidenceId, link });
      }
    }

    const assertionIds = [...new Set(assertionEvidence.map(item => item.link.assertionId))].sort();
    const assertions: Assertion[] = [];
    for (const assertionChunk of chunks(assertionIds, KNOWLEDGE_PROJECTION_EVIDENCE_BATCH_SIZE)) {
      const assertionRows = await this.query('SELECT * FROM assertion WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY id', [
        projectId,
        assertionChunk,
      ]);
      assertions.push(...assertionRows.rows.map(mapAssertion));
    }

    return { aliases, relations, mentions, anchors, revisions, assertionEvidence, assertions };
  }

  async getEvidenceAnchor(projectId: ProjectId, evidenceId: EvidenceId): Promise<EvidenceAnchor | undefined> {
    const result = await this.query('SELECT * FROM text_anchor WHERE project_id = $1 AND id = $2', [projectId, evidenceId]);
    return result.rows[0] ? mapEvidenceAnchor(result.rows[0]) : undefined;
  }

  async listEvidenceDocumentIds(projectId: ProjectId, limit = 1000): Promise<readonly DocumentId[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Evidence document page size must be between 1 and 1000');
    const result = await this.query('SELECT DISTINCT document_id FROM text_anchor WHERE project_id = $1 ORDER BY document_id LIMIT $2', [
      projectId,
      limit,
    ]);
    return result.rows.map(row => asString(row.document_id) as DocumentId);
  }

  async listDocumentEvidence(
    projectId: ProjectId,
    documentId: DocumentId,
    revisionId?: RevisionId,
    limit = 200,
  ): Promise<readonly EvidenceAnchor[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw validationError('Evidence page size must be between 1 and 500');
    const result = await this.query(
      `SELECT * FROM text_anchor
       WHERE project_id = $1 AND document_id = $2 AND ($3::uuid IS NULL OR current_revision_id = $3)
       ORDER BY from_utf16, id LIMIT $4`,
      [projectId, documentId, revisionId ?? null, limit],
    );
    return result.rows.map(mapEvidenceAnchor);
  }

  async listEvidenceHistory(projectId: ProjectId, evidenceId: EvidenceId, limit = 500): Promise<readonly EvidenceAnchorHistory[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Evidence history page size must be between 1 and 1000');
    const result = await this.query(
      `SELECT evidence_id, revision_id, from_utf16, to_utf16, status, recorded_at
       FROM anchor_history WHERE project_id = $1 AND evidence_id = $2 ORDER BY version DESC LIMIT $3`,
      [projectId, evidenceId, limit],
    );
    return result.rows.reverse().map(row => ({
      evidenceId: asString(row.evidence_id) as EvidenceId,
      revisionId: asString(row.revision_id) as RevisionId,
      fromUtf16: asNumber(row.from_utf16),
      toUtf16: asNumber(row.to_utf16),
      status: asString(row.status) as EvidenceAnchorHistory['status'],
      recordedAt: asString(row.recorded_at),
    }));
  }

  async getMentionLink(projectId: ProjectId, evidenceId: EvidenceId, nodeId: KnowledgeNodeId): Promise<MentionLink | undefined> {
    const result = await this.query('SELECT * FROM mention_link WHERE project_id = $1 AND evidence_id = $2 AND node_id = $3', [
      projectId,
      evidenceId,
      nodeId,
    ]);
    return result.rows[0] ? mapMentionLink(result.rows[0]) : undefined;
  }

  async listMentionLinks(projectId: ProjectId, evidenceId: EvidenceId, limit = 500): Promise<readonly MentionLink[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Evidence mention page size must be between 1 and 1000');
    const result = await this.query('SELECT * FROM mention_link WHERE project_id = $1 AND evidence_id = $2 ORDER BY node_id LIMIT $3', [
      projectId,
      evidenceId,
      limit,
    ]);
    return result.rows.map(mapMentionLink);
  }

  async *scanEvidenceLinkPages(
    projectId: ProjectId,
    evidenceIds: readonly EvidenceId[],
    { mentionsPerAnchor, assertionsPerAnchor }: { mentionsPerAnchor: number; assertionsPerAnchor: number },
  ): AsyncIterable<EvidenceLinkPage> {
    if (!Number.isInteger(mentionsPerAnchor) || mentionsPerAnchor < 1 || mentionsPerAnchor > 1000)
      throw validationError('Evidence mention page size must be between 1 and 1000');
    if (!Number.isInteger(assertionsPerAnchor) || assertionsPerAnchor < 1 || assertionsPerAnchor > 200)
      throw validationError('Assertion evidence page size must be between 1 and 200');
    for (const evidenceChunk of chunks([...new Set(evidenceIds)], KNOWLEDGE_PROJECTION_EVIDENCE_BATCH_SIZE)) {
      const mentions = await this.query(
        `SELECT link.*
         FROM unnest($2::uuid[]) AS selected(evidence_id)
         CROSS JOIN LATERAL (
           SELECT item.* FROM mention_link AS item
           WHERE item.project_id = $1 AND item.evidence_id = selected.evidence_id
           ORDER BY item.node_id LIMIT $3
         ) AS link
         ORDER BY link.evidence_id, link.node_id`,
        [projectId, evidenceChunk, mentionsPerAnchor],
      );
      const pages = new Map(
        evidenceChunk.map(evidenceId => [evidenceId, { evidenceId, mentions: [] as MentionLink[], assertions: [] as AssertionEvidence[] }]),
      );
      for (const row of mentions.rows) {
        const link = mapMentionLink(row);
        pages.get(link.evidenceId)?.mentions.push(link);
      }
      for (const link of await this.readEvidenceAssertionsBatch(projectId, evidenceChunk, assertionsPerAnchor)) {
        pages.get(link.evidenceId)?.assertions.push(link);
      }
      yield* pages.values();
    }
  }

  private async readEvidenceAssertionsBatch(
    projectId: ProjectId,
    evidenceIds: readonly EvidenceId[],
    limit: number,
  ): Promise<readonly AssertionEvidence[]> {
    const result = await this.query(
      `SELECT link.*
       FROM unnest($2::uuid[]) AS selected(evidence_id)
       CROSS JOIN LATERAL (
         SELECT item.* FROM assertion_evidence AS item
         WHERE item.project_id = $1 AND item.evidence_id = selected.evidence_id
         ORDER BY item.assertion_id, item.evidence_role LIMIT $3
       ) AS link
       ORDER BY link.evidence_id, link.assertion_id, link.evidence_role`,
      [projectId, evidenceIds, limit],
    );
    return result.rows.map(mapAssertionEvidence);
  }

  async listNodeMentions(projectId: ProjectId, nodeId: KnowledgeNodeId, limit = 200): Promise<readonly MentionLink[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw validationError('Mention page size must be between 1 and 500');
    const result = await this.query(
      `SELECT * FROM mention_link WHERE project_id = $1 AND node_id = $2
       ORDER BY updated_at DESC, evidence_id LIMIT $3`,
      [projectId, nodeId, limit],
    );
    return result.rows.map(mapMentionLink);
  }

  async getAssertion(projectId: ProjectId, assertionId: AssertionId): Promise<Assertion | undefined> {
    const result = await this.query('SELECT * FROM assertion WHERE project_id = $1 AND id = $2', [projectId, assertionId]);
    return result.rows[0] ? mapAssertion(result.rows[0]) : undefined;
  }

  async listAssertionEvidence(projectId: ProjectId, assertionId: AssertionId, limit = 500): Promise<readonly AssertionEvidence[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Assertion evidence page size must be between 1 and 1000');
    const result = await this.query(
      'SELECT * FROM assertion_evidence WHERE project_id = $1 AND assertion_id = $2 ORDER BY evidence_id LIMIT $3',
      [projectId, assertionId, limit],
    );
    return result.rows.map(mapAssertionEvidence);
  }

  async listEvidenceAssertions(projectId: ProjectId, evidenceId: EvidenceId, limit = 100): Promise<readonly AssertionEvidence[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw validationError('Assertion evidence page size must be between 1 and 200');
    const result = await this.query(
      'SELECT * FROM assertion_evidence WHERE project_id = $1 AND evidence_id = $2 ORDER BY assertion_id, evidence_role LIMIT $3',
      [projectId, evidenceId, limit],
    );
    return result.rows.map(mapAssertionEvidence);
  }

  async getChangeSet(projectId: ProjectId, changeSetId: ChangeSetId): Promise<ChangeSet | undefined> {
    const result = await this.query('SELECT * FROM change_set WHERE project_id = $1 AND id = $2', [projectId, changeSetId]);
    return result.rows[0] ? mapChangeSet(result.rows[0]) : undefined;
  }

  private async changeSetRowByIdempotencyKey(projectId: ProjectId, key: IdempotencyKey): Promise<DbRow | undefined> {
    const result = await this.query('SELECT * FROM change_set WHERE project_id = $1 AND idempotency_key = $2', [projectId, key]);
    return result.rows[0];
  }

  async getChangeSetByIdempotencyKey(projectId: ProjectId, key: IdempotencyKey): Promise<ChangeSet | undefined> {
    const row = await this.changeSetRowByIdempotencyKey(projectId, key);
    return row ? mapChangeSet(row) : undefined;
  }

  async listChangeSets(
    projectId: ProjectId,
    limit = 50,
    { excludeSources = [] }: { excludeSources?: readonly string[] } = {},
  ): Promise<readonly ChangeSet[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('ChangeSet page size must be between 1 and 200');
    const result = await this.query(
      `SELECT * FROM change_set WHERE project_id = $1 AND COALESCE(provenance->>'source', '') <> ALL($2::text[])
       ORDER BY created_at DESC, id LIMIT $3`,
      [projectId, excludeSources, limit],
    );
    return result.rows.map(mapChangeSet);
  }

  async getChangeSetReceipt(projectId: ProjectId, changeSetId: ChangeSetId): Promise<ChangeSetApplicationResult | undefined> {
    const result = await this.query('SELECT status, application_result FROM change_set WHERE project_id = $1 AND id = $2', [
      projectId,
      changeSetId,
    ]);
    const row = result.rows[0];
    if (row?.status !== 'applied') return undefined;
    const stored = asJsonObject(row.application_result) as unknown as Omit<ChangeSetApplicationResult, 'replayed'>;
    return { ...stored, replayed: false };
  }

  async createProject(command: CreateProjectCommand): Promise<Project> {
    this.ensureWritable();
    assertNonEmpty(command.title, 'Project title');
    const id = command.id ?? (randomUUID() as ProjectId);
    const result = await this.query('INSERT INTO project(id, title, settings) VALUES ($1, $2, $3::jsonb) RETURNING *', [
      id,
      command.title,
      toJson(command.settings ?? {}),
    ]);
    return mapProject(firstRow(result));
  }

  async updateProject(command: UpdateProjectCommand): Promise<Project> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    if (command.title !== undefined) assertNonEmpty(command.title, 'Project title');
    const result = await this.query(
      `UPDATE project SET title = COALESCE($3, title), settings = COALESCE($4::jsonb, settings),
       updated_at = clock_timestamp() WHERE id = $1 AND version = $2 RETURNING *`,
      [command.projectId, command.expectedVersion, command.title ?? null, command.settings === undefined ? null : toJson(command.settings)],
    );
    if (!result.rows[0])
      throw conflict('project', command.projectId, command.expectedVersion, (await this.getProject(command.projectId))?.version ?? null);
    this.markChanged(command.projectId);
    const project = mapProject(result.rows[0]);
    return this.finalizedProjectVersions.has(command.projectId) ? project : { ...project, version: project.version + 1 };
  }

  async assertProjectVersion(projectId: ProjectId, expectedVersion?: number): Promise<void> {
    this.ensureWritable();
    const result = await this.query('SELECT version FROM project WHERE id = $1 FOR UPDATE', [projectId]);
    if (!result.rows[0]) throw notFound('project', projectId);
    const actual = asNumber(result.rows[0].version);
    if (expectedVersion !== undefined && actual !== expectedVersion) throw conflict('project', projectId, expectedVersion, actual);
  }

  private async lockProject(projectId: ProjectId): Promise<void> {
    const result = await this.query('SELECT id FROM project WHERE id = $1 FOR UPDATE', [projectId]);
    if (!result.rows[0]) throw notFound('project', projectId);
  }

  async updateDocument(command: UpdateDocumentCommand): Promise<Document> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    if (command.title !== undefined) assertNonEmpty(command.title, 'Document title');
    if (command.parentId !== undefined && command.parentId !== null) {
      if (!(await this.getDocument(command.projectId, command.parentId))) throw notFound('parent document', command.parentId);
      const cycle = await this.query(
        `WITH RECURSIVE ancestors AS (
           SELECT id, parent_id FROM document WHERE project_id = $1 AND id = $2
           UNION SELECT d.id, d.parent_id FROM document d JOIN ancestors a ON d.id = a.parent_id WHERE d.project_id = $1
         ) SELECT 1 FROM ancestors WHERE id = $3`,
        [command.projectId, command.parentId, command.documentId],
      );
      if (cycle.rows.length) throw validationError('Document hierarchy cannot contain a cycle');
    }
    const result = await this.query(
      `UPDATE document SET parent_id = CASE WHEN $4 THEN $5::uuid ELSE parent_id END,
       title = COALESCE($6, title), order_key = COALESCE($7, order_key), version = version + 1,
       updated_at = clock_timestamp() WHERE project_id = $1 AND id = $2 AND version = $3 AND deleted_at IS NULL RETURNING *`,
      [
        command.projectId,
        command.documentId,
        command.expectedVersion,
        command.parentId !== undefined,
        command.parentId ?? null,
        command.title ?? null,
        command.orderKey ?? null,
      ],
    );
    if (!result.rows[0]) {
      const current = await this.getDocument(command.projectId, command.documentId);
      if (!current) throw notFound('document', command.documentId);
      throw conflict('document', command.documentId, command.expectedVersion, current.version);
    }
    this.markChanged(command.projectId);
    return mapDocument(result.rows[0]);
  }

  async deleteDocument(command: DeleteDocumentCommand): Promise<Document> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    const children = await this.query('SELECT 1 FROM document WHERE project_id = $1 AND parent_id = $2 AND deleted_at IS NULL LIMIT 1', [
      command.projectId,
      command.documentId,
    ]);
    if (children.rows.length) throw validationError('Delete child documents before their parent');
    const result = await this.query(
      `UPDATE document SET deleted_at = clock_timestamp(), version = version + 1, updated_at = clock_timestamp()
       WHERE project_id = $1 AND id = $2 AND version = $3 AND deleted_at IS NULL RETURNING *`,
      [command.projectId, command.documentId, command.expectedVersion],
    );
    if (!result.rows[0]) {
      const current = await this.getDocument(command.projectId, command.documentId);
      if (!current) throw notFound('document', command.documentId);
      throw conflict('document', command.documentId, command.expectedVersion, current.version);
    }
    this.markChanged(command.projectId);
    return mapDocument(result.rows[0]);
  }

  async getModuleRecord(projectId: ProjectId, moduleId: string, key: string): Promise<ModuleRecord | undefined> {
    const result = await this.query('SELECT * FROM module_record WHERE project_id = $1 AND module_id = $2 AND key = $3', [
      projectId,
      moduleId,
      key,
    ]);
    return result.rows[0] ? this.mapModuleRecord(result.rows[0]) : undefined;
  }

  async listModuleRecords(projectId: ProjectId, moduleId?: string): Promise<readonly ModuleRecord[]> {
    const result = await this.query(
      'SELECT * FROM module_record WHERE project_id = $1 AND ($2::text IS NULL OR module_id = $2) ORDER BY module_id, key',
      [projectId, moduleId ?? null],
    );
    return result.rows.map(row => this.mapModuleRecord(row));
  }

  async listProposalApplicationCandidates(projectId: ProjectId, moduleId: string, operationId: string): Promise<readonly ModuleRecord[]> {
    // Pass malformed non-array values through to Core so narrowing the SQL result cannot hide them.
    const result = await this.query(
      `SELECT * FROM module_record
       WHERE project_id = $1 AND module_id = $2 AND key LIKE 'proposal:%'
         AND (jsonb_typeof(value->'approvedOperationIds') IS DISTINCT FROM 'array'
           OR value->'approvedOperationIds' @> jsonb_build_array($3::text))
       ORDER BY key`,
      [projectId, moduleId, operationId],
    );
    return result.rows.map(row => this.mapModuleRecord(row));
  }

  async listProposalReviewQueue(
    projectIds: readonly ProjectId[] | null,
    moduleId: string,
    limit: number,
    { excludePrivateProposals }: ProposalReviewQueueOptions = {},
  ): Promise<{
    unresolvedCount: number;
    records: readonly { record: ModuleRecord; projectVersion: number }[];
  }> {
    if (
      (projectIds !== null && (projectIds.length > 200 || new Set(projectIds).size !== projectIds.length)) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 1000
    )
      throw validationError('Invalid proposal review scope or page size');
    if (projectIds?.length === 0) return { unresolvedCount: 0, records: [] };
    const scope = `FROM project p
      JOIN module_record m ON m.project_id = p.id AND m.module_id = $2
      LEFT JOIN unnest($1::uuid[]) WITH ORDINALITY AS scope(project_id, position) ON p.id = scope.project_id
      WHERE ($1::uuid[] IS NULL OR scope.project_id IS NOT NULL)
        AND m.key LIKE 'proposal:%' AND (m.value->>'state') IS DISTINCT FROM 'applied'
        AND (cardinality($3::text[]) = 0 OR NOT EXISTS (
          SELECT 1
          FROM jsonb_path_query(m.value, '$.proposal.operations[*].writes[*].path') AS write_path(value)
          WHERE write_path.value #>> '{}' = ANY($3::text[])
        ))`;
    const args = [projectIds, moduleId, excludePrivateProposals ? PRIVATE_PUBLISHING_PATHS : []];
    const count = await this.query(`SELECT count(*) AS count ${scope}`, args);
    const unresolvedCount = asNumber(count.rows[0]?.count);
    const page = await this.query(
      `SELECT m.*, p.version AS project_version ${scope}
      ORDER BY scope.position, p.updated_at DESC, p.id, m.key LIMIT $4`,
      [...args, limit],
    );
    return {
      unresolvedCount,
      records: page.rows.map(row => ({
        record: this.mapModuleRecord(row),
        projectVersion: asNumber(row.project_version),
      })),
    };
  }

  async listPortableModuleRecords(
    projectId: ProjectId,
  ): Promise<{ records: readonly ModuleRecord[]; omittedAuthorityModules: readonly string[] }> {
    const records = await this.query(
      "SELECT * FROM module_record WHERE project_id=$1 AND module_id NOT LIKE 'core.authority.%' ORDER BY module_id,key",
      [projectId],
    );
    const omitted = await this.query(
      "SELECT DISTINCT module_id FROM module_record WHERE project_id=$1 AND module_id LIKE 'core.authority.%' ORDER BY module_id",
      [projectId],
    );
    return {
      records: records.rows.map(row => this.mapModuleRecord(row)),
      omittedAuthorityModules: omitted.rows.map(row => asString(row.module_id)),
    };
  }

  private mapModuleRecord(row: DbRow): ModuleRecord {
    return {
      projectId: asString(row.project_id) as ProjectId,
      moduleId: asString(row.module_id),
      key: asString(row.key),
      value: asJsonObject(row.value),
      version: asNumber(row.version),
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
    };
  }

  async saveModuleRecord(command: SaveModuleRecordCommand): Promise<ModuleRecord> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.moduleId, 'Module id');
    assertNonEmpty(command.key, 'Module record key');
    const result =
      command.expectedVersion === null
        ? await this.query(
            `INSERT INTO module_record(project_id, module_id, key, value) VALUES ($1, $2, $3, $4::jsonb)
          ON CONFLICT DO NOTHING RETURNING *`,
            [command.projectId, command.moduleId, command.key, toJson(command.value)],
          )
        : await this.query(
            `UPDATE module_record SET value = $4::jsonb, version = version + 1, updated_at = clock_timestamp()
          WHERE project_id = $1 AND module_id = $2 AND key = $3 AND version = $5 RETURNING *`,
            [command.projectId, command.moduleId, command.key, toJson(command.value), command.expectedVersion],
          );
    if (!result.rows[0])
      throw conflict(
        'module_record',
        JSON.stringify([command.moduleId, command.key]),
        command.expectedVersion,
        (await this.getModuleRecord(command.projectId, command.moduleId, command.key))?.version ?? null,
      );
    if (!command.moduleId.startsWith('core.authority.')) this.markChanged(command.projectId);
    return this.mapModuleRecord(result.rows[0]);
  }

  /** Serialize same-project retries before checking the durable idempotency receipt. */
  private async lockIdempotencyKey(projectId: ProjectId, key: IdempotencyKey): Promise<void> {
    await this.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [JSON.stringify([projectId, key])]);
  }

  private async existingIdempotentWrite(
    projectId: ProjectId,
    idempotencyKey: IdempotencyKey,
    requestSha256: string,
  ): Promise<DocumentWriteResult | undefined> {
    const result = await this.query(
      'SELECT request_sha256, response_document, new_revision_id, document_id FROM edit_operation WHERE project_id = $1 AND idempotency_key = $2',
      [projectId, idempotencyKey],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    if (asString(row.request_sha256).trim() !== requestSha256) throw idempotencyConflict(idempotencyKey);
    const revision = await this.getRevision(
      projectId,
      asString(row.document_id) as DocumentId,
      asString(row.new_revision_id) as RevisionId,
    );
    if (!revision) throw new Error('Idempotency record references a missing immutable revision');
    return {
      document: asJsonObject(row.response_document) as unknown as Document,
      revision,
      replayed: true,
    };
  }

  private async insertRevision(command: {
    projectId: ProjectId;
    documentId: DocumentId;
    parentRevisionId: RevisionId | null;
    markdown: string;
    authorId: string;
  }): Promise<DocumentRevision> {
    const id = randomUUID() as RevisionId;
    const result = await this.query(
      `INSERT INTO document_revision(project_id, document_id, id, parent_revision_id, markdown, sha256, author_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        command.projectId,
        command.documentId,
        id,
        command.parentRevisionId,
        command.markdown,
        bodyDigest(command.markdown),
        command.authorId,
      ],
    );
    return mapRevision(firstRow(result));
  }

  private async updateDocumentHead(
    projectId: ProjectId,
    documentId: DocumentId,
    expectedHead: RevisionId | null,
    revisionId: RevisionId,
  ): Promise<Document> {
    const result = await this.query(
      `UPDATE document SET head_revision_id = $4, version = version + 1, updated_at = clock_timestamp()
       WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL AND head_revision_id IS NOT DISTINCT FROM $3
       RETURNING *`,
      [projectId, documentId, expectedHead, revisionId],
    );
    if (!result.rows[0]) {
      const current = await this.getDocument(projectId, documentId);
      if (!current) throw notFound('document', documentId);
      throw conflict('document_revision', documentId, expectedHead, current.headRevisionId);
    }
    this.markChanged(projectId);
    return mapDocument(result.rows[0]);
  }

  private async recordDocumentOperation(command: {
    projectId: ProjectId;
    documentId: DocumentId;
    baseRevisionId: RevisionId | null;
    revision: DocumentRevision;
    document: Document;
    idempotencyKey: IdempotencyKey;
    operationType: 'document.create' | 'document.save' | 'document.restore';
    requestSha256: string;
    changeDescription: unknown;
    clientId: string;
  }): Promise<void> {
    await this.query(
      `INSERT INTO edit_operation(
         project_id, idempotency_key, operation_type, document_id, base_revision_id, new_revision_id,
         request_sha256, change_desc, client_id, response_document
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb)`,
      [
        command.projectId,
        command.idempotencyKey,
        command.operationType,
        command.documentId,
        command.baseRevisionId,
        command.revision.id,
        command.requestSha256,
        toJson(command.changeDescription),
        command.clientId,
        toJson(command.document),
      ],
    );
  }

  async createDocument(command: CreateDocumentCommand): Promise<DocumentWriteResult> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.idempotencyKey, 'Idempotency key');
    assertNonEmpty(command.authorId, 'Author id');
    assertNonEmpty(command.title, 'Document title');
    assertNonEmpty(command.kind, 'Document kind');
    const requestSha256 = digest({
      type: 'document.create',
      projectId: command.projectId,
      documentId: command.documentId ?? null,
      parentId: command.parentId ?? null,
      kind: command.kind,
      title: command.title,
      orderKey: command.orderKey,
      ...(command.appendToEnd ? { appendToEnd: true } : {}),
      markdown: command.markdown,
      authorId: command.authorId,
    });
    await this.lockIdempotencyKey(command.projectId, command.idempotencyKey);
    const replay = await this.existingIdempotentWrite(command.projectId, command.idempotencyKey, requestSha256);
    if (replay) return replay;
    if (!(await this.getProject(command.projectId))) throw notFound('project', command.projectId);

    const activeDocuments = asNumber(
      firstRow(
        await this.query('SELECT count(*)::integer AS active_count FROM document WHERE project_id = $1 AND deleted_at IS NULL', [
          command.projectId,
        ]),
      ).active_count,
    );
    if (activeDocuments >= MAX_ACTIVE_DOCUMENTS_PER_PROJECT) {
      throw new PersistenceError('conflict', `Project is limited to at most ${MAX_ACTIVE_DOCUMENTS_PER_PROJECT} active documents`, {
        resource: 'document_limit',
        id: command.projectId,
        expected: MAX_ACTIVE_DOCUMENTS_PER_PROJECT,
        actual: activeDocuments,
      });
    }
    const documentId = command.documentId ?? (randomUUID() as DocumentId);
    const parentId = command.parentId ?? null;
    if (parentId && !(await this.getDocument(command.projectId, parentId))) throw notFound('parent document', parentId);
    let orderKey = command.orderKey;
    if (command.appendToEnd) {
      const lastSibling = await this.query(
        `SELECT order_key FROM document
         WHERE project_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL
         ORDER BY order_key DESC, id DESC LIMIT 1`,
        [command.projectId, parentId],
      );
      const previousKey = lastSibling.rows[0] ? asString(lastSibling.rows[0].order_key) : null;
      orderKey = nextOrderKey(previousKey === null ? [] : [previousKey]);
      if (previousKey !== null) {
        const comparison = await this.query('SELECT $1::text > $2::text AS advances', [orderKey, previousKey]);
        if (comparison.rows[0]?.advances !== true) throw validationError('Append order is incompatible with the PostgreSQL collation');
      }
    }
    await this.query(
      `INSERT INTO document(project_id, id, parent_id, kind, title, order_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [command.projectId, documentId, parentId, command.kind, command.title, orderKey],
    );
    const revision = await this.insertRevision({
      projectId: command.projectId,
      documentId,
      parentRevisionId: null,
      markdown: command.markdown,
      authorId: command.authorId,
    });
    const document = await this.updateDocumentHead(command.projectId, documentId, null, revision.id);
    await this.recordDocumentOperation({
      projectId: command.projectId,
      documentId,
      baseRevisionId: null,
      revision,
      document,
      idempotencyKey: command.idempotencyKey,
      operationType: 'document.create',
      requestSha256,
      changeDescription: { initialBodySha256: revision.sha256 },
      clientId: '',
    });
    return { document, revision, replayed: false };
  }

  private async lockedHead(projectId: ProjectId, documentId: DocumentId): Promise<Document> {
    const result = await this.query('SELECT * FROM document WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE', [
      projectId,
      documentId,
    ]);
    if (!result.rows[0]) throw notFound('document', documentId);
    return mapDocument(result.rows[0]);
  }

  private async advanceEvidenceAnchors(
    projectId: ProjectId,
    documentId: DocumentId,
    baseRevisionId: RevisionId,
    nextRevisionId: RevisionId,
    nextMarkdown: string,
    changes: readonly TextChange[],
  ): Promise<void> {
    const result = await this.query(
      `SELECT * FROM text_anchor
       WHERE project_id = $1 AND document_id = $2 AND current_revision_id = $3
       ORDER BY id FOR UPDATE`,
      [projectId, documentId, baseRevisionId],
    );
    for (const row of result.rows) {
      const anchor = mapEvidenceAnchor(row);
      const wasOrphaned = anchor.status === 'orphaned';
      const touched = !wasOrphaned && textAnchorWasTouched(anchor, changes);
      let fromUtf16 = mapTextOffset(anchor.fromUtf16, changes, 'start', touched ? -1 : 1);
      let toUtf16 = mapTextOffset(anchor.toUtf16, changes, 'end', touched ? 1 : -1);
      fromUtf16 = Math.min(nextMarkdown.length, Math.max(0, fromUtf16));
      toUtf16 = Math.min(nextMarkdown.length, Math.max(fromUtf16, toUtf16));
      const status: EvidenceAnchor['status'] = wasOrphaned || fromUtf16 === toUtf16 ? 'orphaned' : touched ? 'needs_review' : anchor.status;
      const quoteSha256 = fromUtf16 < toUtf16 ? bodyDigest(nextMarkdown.slice(fromUtf16, toUtf16)) : anchor.quoteSha256;
      const updated = await this.query(
        `UPDATE text_anchor SET current_revision_id = $4, from_utf16 = $5, to_utf16 = $6,
           quote_sha256 = $7, status = $8, version = version + 1, updated_at = clock_timestamp()
         WHERE project_id = $1 AND id = $2 AND version = $3 RETURNING version`,
        [projectId, anchor.id, anchor.version, nextRevisionId, fromUtf16, toUtf16, quoteSha256, status],
      );
      const version = asNumber(firstRow(updated).version);
      await this.query(
        `INSERT INTO anchor_history(project_id, evidence_id, document_id, version, revision_id, from_utf16, to_utf16, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [projectId, anchor.id, documentId, version, nextRevisionId, fromUtf16, toUtf16, status],
      );
      if (touched || status === 'orphaned') {
        await this.query(
          `UPDATE mention_link SET status = 'proposed', updated_at = clock_timestamp()
           WHERE project_id = $1 AND evidence_id = $2 AND status = 'confirmed'`,
          [projectId, anchor.id],
        );
      }
    }
  }

  async saveDocument(command: SaveDocumentCommand): Promise<DocumentWriteResult> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.idempotencyKey, 'Idempotency key');
    assertNonEmpty(command.authorId, 'Author id');
    assertNonEmpty(command.clientId, 'Client id');
    assertHash(command.resultingSha256, 'resultingSha256');
    const requestSha256 = digest({
      type: 'document.save',
      projectId: command.projectId,
      documentId: command.documentId,
      baseRevisionId: command.baseRevisionId,
      changes: command.changes,
      resultingSha256: command.resultingSha256,
      authorId: command.authorId,
      clientId: command.clientId,
    });
    await this.lockIdempotencyKey(command.projectId, command.idempotencyKey);
    const replay = await this.existingIdempotentWrite(command.projectId, command.idempotencyKey, requestSha256);
    if (replay) return replay;

    const head = await this.lockedHead(command.projectId, command.documentId);
    if (head.headRevisionId !== command.baseRevisionId) {
      throw conflict('document_revision', command.documentId, command.baseRevisionId, head.headRevisionId);
    }
    const base = await this.getRevision(command.projectId, command.documentId, command.baseRevisionId);
    if (!base) throw notFound('document revision', command.baseRevisionId);
    const markdown = replayDocumentTextChanges(base.markdown, command.changes);
    const actualHash = bodyDigest(markdown);
    if (actualHash !== command.resultingSha256) {
      throw validationError('The supplied changes do not produce resultingSha256');
    }
    const revision = await this.insertRevision({
      projectId: command.projectId,
      documentId: command.documentId,
      parentRevisionId: base.id,
      markdown,
      authorId: command.authorId,
    });
    const document = await this.updateDocumentHead(command.projectId, command.documentId, base.id, revision.id);
    await this.advanceEvidenceAnchors(command.projectId, command.documentId, base.id, revision.id, markdown, command.changes);
    await this.recordDocumentOperation({
      projectId: command.projectId,
      documentId: command.documentId,
      baseRevisionId: base.id,
      revision,
      document,
      idempotencyKey: command.idempotencyKey,
      operationType: 'document.save',
      requestSha256,
      changeDescription: command.changes,
      clientId: command.clientId,
    });
    return { document, revision, replayed: false };
  }

  async restoreDocumentRevision(command: RestoreDocumentRevisionCommand): Promise<DocumentWriteResult> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.idempotencyKey, 'Idempotency key');
    assertNonEmpty(command.authorId, 'Author id');
    const requestSha256 = digest({
      type: 'document.restore',
      projectId: command.projectId,
      documentId: command.documentId,
      baseRevisionId: command.baseRevisionId,
      sourceRevisionId: command.sourceRevisionId,
      authorId: command.authorId,
    });
    await this.lockIdempotencyKey(command.projectId, command.idempotencyKey);
    const replay = await this.existingIdempotentWrite(command.projectId, command.idempotencyKey, requestSha256);
    if (replay) return replay;

    const head = await this.lockedHead(command.projectId, command.documentId);
    if (head.headRevisionId !== command.baseRevisionId) {
      throw conflict('document_revision', command.documentId, command.baseRevisionId, head.headRevisionId);
    }
    const source = await this.getRevision(command.projectId, command.documentId, command.sourceRevisionId);
    if (!source) throw notFound('source document revision', command.sourceRevisionId);
    const revision = await this.insertRevision({
      projectId: command.projectId,
      documentId: command.documentId,
      parentRevisionId: command.baseRevisionId,
      markdown: source.markdown,
      authorId: command.authorId,
    });
    const document = await this.updateDocumentHead(command.projectId, command.documentId, command.baseRevisionId, revision.id);
    const base = await this.getRevision(command.projectId, command.documentId, command.baseRevisionId);
    if (!base) throw notFound('base document revision', command.baseRevisionId);
    const restoreChanges = restoreTextChanges(base.markdown, source.markdown);
    await this.advanceEvidenceAnchors(command.projectId, command.documentId, base.id, revision.id, source.markdown, restoreChanges);
    await this.recordDocumentOperation({
      projectId: command.projectId,
      documentId: command.documentId,
      baseRevisionId: command.baseRevisionId,
      revision,
      document,
      idempotencyKey: command.idempotencyKey,
      operationType: 'document.restore',
      requestSha256,
      changeDescription: { restoredFrom: source.id },
      clientId: '',
    });
    return { document, revision, replayed: false };
  }

  async saveKnowledgeNode(command: SaveKnowledgeNodeCommand): Promise<KnowledgeNode> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.type, 'Knowledge node type');
    assertNonEmpty(command.name, 'Knowledge node name');
    if (command.expectedVersion === null) {
      const result = await this.query(
        `INSERT INTO knowledge_node(project_id, id, type, name, attributes, status, deleted_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, CASE WHEN $6 = 'retired' THEN clock_timestamp() END)
         RETURNING *`,
        [command.projectId, command.id, command.type, command.name, toJson(command.attributes), command.status],
      );
      this.markChanged(command.projectId);
      return mapKnowledgeNode(firstRow(result));
    }
    const result = await this.query(
      `UPDATE knowledge_node SET type = $3, name = $4, attributes = $5::jsonb, status = $6,
         deleted_at = CASE WHEN $6 = 'retired' THEN coalesce(deleted_at, clock_timestamp()) ELSE NULL END,
         version = version + 1, updated_at = clock_timestamp()
       WHERE project_id = $1 AND id = $2 AND version = $7 RETURNING *`,
      [command.projectId, command.id, command.type, command.name, toJson(command.attributes), command.status, command.expectedVersion],
    );
    if (!result.rows[0]) {
      const current = await this.getKnowledgeNode(command.projectId, command.id);
      if (!current) throw conflict('knowledge_node', command.id, command.expectedVersion, null);
      throw conflict('knowledge_node', command.id, command.expectedVersion, current.version);
    }
    this.markChanged(command.projectId);
    return mapKnowledgeNode(result.rows[0]);
  }

  async saveKnowledgeAlias(command: SaveKnowledgeAliasCommand): Promise<KnowledgeAlias> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.surface, 'Knowledge alias surface');
    assertNonEmpty(command.normalized, 'Knowledge alias normalized value');
    if (!(await this.getKnowledgeNode(command.projectId, command.nodeId))) throw notFound('knowledge node', command.nodeId);
    const result = await this.query(
      `INSERT INTO knowledge_alias(project_id, id, node_id, surface, normalized, scope, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (project_id, id) DO UPDATE SET node_id = EXCLUDED.node_id, surface = EXCLUDED.surface,
         normalized = EXCLUDED.normalized, scope = EXCLUDED.scope, status = EXCLUDED.status, updated_at = clock_timestamp()
       RETURNING *`,
      [command.projectId, command.id, command.nodeId, command.surface, command.normalized, command.scope, command.status],
    );
    this.markChanged(command.projectId);
    return mapKnowledgeAlias(firstRow(result));
  }

  async saveKnowledgeRelation(command: SaveKnowledgeRelationCommand): Promise<KnowledgeRelation> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.type, 'Knowledge relation type');
    if (!(await this.getKnowledgeNode(command.projectId, command.sourceId))) throw notFound('source knowledge node', command.sourceId);
    if (!(await this.getKnowledgeNode(command.projectId, command.targetId))) throw notFound('target knowledge node', command.targetId);
    let result: QueryResult<DbRow>;
    if (command.expectedVersion === null) {
      result = await this.query(
        `INSERT INTO knowledge_relation(project_id, id, source_id, target_id, type, attributes, validity, status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8) RETURNING *`,
        [
          command.projectId,
          command.id,
          command.sourceId,
          command.targetId,
          command.type,
          toJson(command.attributes),
          toJson(command.validity),
          command.status,
        ],
      );
    } else {
      result = await this.query(
        `UPDATE knowledge_relation SET source_id = $3, target_id = $4, type = $5,
           attributes = $6::jsonb, validity = $7::jsonb, status = $8, version = version + 1,
           updated_at = clock_timestamp()
         WHERE project_id = $1 AND id = $2 AND version = $9 RETURNING *`,
        [
          command.projectId,
          command.id,
          command.sourceId,
          command.targetId,
          command.type,
          toJson(command.attributes),
          toJson(command.validity),
          command.status,
          command.expectedVersion,
        ],
      );
      if (!result.rows[0]) {
        const current = await this.query('SELECT version FROM knowledge_relation WHERE project_id = $1 AND id = $2', [
          command.projectId,
          command.id,
        ]);
        throw conflict(
          'knowledge_relation',
          command.id,
          command.expectedVersion,
          current.rows[0] ? asNumber(current.rows[0].version) : null,
        );
      }
    }
    this.markChanged(command.projectId);
    return mapKnowledgeRelation(firstRow(result));
  }

  async saveEvidenceAnchor(command: SaveEvidenceAnchorCommand): Promise<EvidenceAnchor> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertHash(command.quoteSha256, 'quoteSha256');
    if (!Number.isInteger(command.fromUtf16) || !Number.isInteger(command.toUtf16) || command.fromUtf16 >= command.toUtf16) {
      throw validationError('Evidence anchors require a non-empty UTF-16 range');
    }
    const revision = await this.getRevision(command.projectId, command.documentId, command.revisionId);
    if (!revision) throw notFound('evidence document revision', command.revisionId);
    // Serialize head validation with document saves; an anchor must not be
    // created against an already-superseded revision in a concurrent writer.
    const document = await this.lockedHead(command.projectId, command.documentId);
    if (document.headRevisionId !== command.revisionId) {
      throw conflict('document_revision', command.documentId, command.revisionId, document.headRevisionId);
    }
    assertRevisionUtf16Boundary(revision.markdown, command.fromUtf16);
    assertRevisionUtf16Boundary(revision.markdown, command.toUtf16);
    if (bodyDigest(revision.markdown.slice(command.fromUtf16, command.toUtf16)) !== command.quoteSha256) {
      throw validationError('Evidence quote hash does not match the referenced revision range');
    }

    let result: QueryResult<DbRow>;
    if (command.expectedVersion === null) {
      result = await this.query(
        `INSERT INTO text_anchor(project_id, id, document_id, current_revision_id, from_utf16, to_utf16, quote_sha256, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [
          command.projectId,
          command.id,
          command.documentId,
          command.revisionId,
          command.fromUtf16,
          command.toUtf16,
          command.quoteSha256,
          command.status,
        ],
      );
    } else {
      result = await this.query(
        `UPDATE text_anchor SET current_revision_id = $4, from_utf16 = $5, to_utf16 = $6, quote_sha256 = $7,
           status = $8, version = version + 1, updated_at = clock_timestamp()
         WHERE project_id = $1 AND id = $2 AND document_id = $3 AND version = $9 RETURNING *`,
        [
          command.projectId,
          command.id,
          command.documentId,
          command.revisionId,
          command.fromUtf16,
          command.toUtf16,
          command.quoteSha256,
          command.status,
          command.expectedVersion,
        ],
      );
      if (!result.rows[0]) {
        const current = await this.query('SELECT document_id, version FROM text_anchor WHERE project_id = $1 AND id = $2', [
          command.projectId,
          command.id,
        ]);
        // An existing anchor belongs to its original document. A mismatched document is not a version conflict.
        if (current.rows[0] && current.rows[0].document_id !== command.documentId) {
          throw notFound('evidence_anchor', command.id);
        }
        throw conflict('evidence_anchor', command.id, command.expectedVersion, current.rows[0] ? asNumber(current.rows[0].version) : null);
      }
    }
    const anchor = mapEvidenceAnchor(firstRow(result));
    await this.query(
      `INSERT INTO anchor_history(project_id, evidence_id, document_id, version, revision_id, from_utf16, to_utf16, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        command.projectId,
        command.id,
        command.documentId,
        anchor.version,
        command.revisionId,
        command.fromUtf16,
        command.toUtf16,
        command.status,
      ],
    );
    this.markChanged(command.projectId);
    return anchor;
  }

  async saveMentionLink(command: SaveMentionLinkCommand): Promise<MentionLink> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.source, 'Mention source');
    assertConfidence(command.confidence);
    if (!(await this.getEvidenceAnchor(command.projectId, command.evidenceId))) throw notFound('evidence anchor', command.evidenceId);
    if (!(await this.getKnowledgeNode(command.projectId, command.nodeId))) throw notFound('knowledge node', command.nodeId);
    const result = await this.query(
      `INSERT INTO mention_link(project_id, evidence_id, node_id, status, source, confidence, extractor_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (project_id, evidence_id, node_id) DO UPDATE SET status = EXCLUDED.status,
         source = EXCLUDED.source, confidence = EXCLUDED.confidence, extractor_version = EXCLUDED.extractor_version,
         updated_at = clock_timestamp()
       RETURNING *`,
      [command.projectId, command.evidenceId, command.nodeId, command.status, command.source, command.confidence, command.extractorVersion],
    );
    this.markChanged(command.projectId);
    return mapMentionLink(firstRow(result));
  }

  async saveAssertion(command: SaveAssertionCommand): Promise<Assertion> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.modality, 'Assertion modality');
    assertNonEmpty(command.perspective, 'Assertion perspective');
    assertConfidence(command.confidence);
    let result: QueryResult<DbRow>;
    if (command.expectedVersion === null) {
      result = await this.query(
        `INSERT INTO assertion(project_id, id, proposition, modality, perspective, narrative_time, confidence, status)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7, $8) RETURNING *`,
        [
          command.projectId,
          command.id,
          toJson(command.proposition),
          command.modality,
          command.perspective,
          toJson(command.narrativeTime),
          command.confidence,
          command.status,
        ],
      );
    } else {
      result = await this.query(
        `UPDATE assertion SET proposition = $3::jsonb, modality = $4, perspective = $5, narrative_time = $6::jsonb,
           confidence = $7, status = $8, version = version + 1, updated_at = clock_timestamp()
         WHERE project_id = $1 AND id = $2 AND version = $9 RETURNING *`,
        [
          command.projectId,
          command.id,
          toJson(command.proposition),
          command.modality,
          command.perspective,
          toJson(command.narrativeTime),
          command.confidence,
          command.status,
          command.expectedVersion,
        ],
      );
      if (!result.rows[0]) {
        const current = await this.query('SELECT version FROM assertion WHERE project_id = $1 AND id = $2', [
          command.projectId,
          command.id,
        ]);
        throw conflict('assertion', command.id, command.expectedVersion, current.rows[0] ? asNumber(current.rows[0].version) : null);
      }
    }
    this.markChanged(command.projectId);
    return mapAssertion(firstRow(result));
  }

  async linkAssertionEvidence(command: LinkAssertionEvidenceCommand): Promise<AssertionEvidence> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    if (!(await this.getAssertion(command.projectId, command.assertionId))) throw notFound('assertion', command.assertionId);
    if (!(await this.getEvidenceAnchor(command.projectId, command.evidenceId))) throw notFound('evidence anchor', command.evidenceId);
    const result = await this.query(
      `INSERT INTO assertion_evidence(project_id, assertion_id, evidence_id, evidence_role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, assertion_id, evidence_id) DO UPDATE SET evidence_role = EXCLUDED.evidence_role
       RETURNING *`,
      [command.projectId, command.assertionId, command.evidenceId, command.role],
    );
    this.markChanged(command.projectId);
    return mapAssertionEvidence(firstRow(result));
  }

  async createChangeSet(command: CreateChangeSetCommand): Promise<{ changeSet: ChangeSet; replayed: boolean }> {
    return this.createChangeSetInternal(command, false);
  }

  private async createChangeSetInternal(
    command: CreateChangeSetCommand,
    allowKnowledgeMerge: boolean,
  ): Promise<{ changeSet: ChangeSet; replayed: boolean }> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.authorId, 'ChangeSet author id');
    assertNonEmpty(command.idempotencyKey, 'ChangeSet idempotency key');
    const scopedModuleRecord =
      command.provenance.source === PUBLISHING_CHANGESET_SOURCE || command.provenance.source === NLP_FEATURE_SETTINGS_CHANGESET_SOURCE;
    if (scopedModuleRecord && command.authorId !== command.provenance.actorId) {
      throw validationError('Scoped ChangeSet author and proposal actor must match');
    }
    validateChangeSetOperations(
      command.projectId,
      command.operations,
      command.readSet,
      command.writeSet,
      command.provenance,
      allowKnowledgeMerge,
    );
    const requestSha256 = digest({
      id: command.id ?? null,
      projectId: command.projectId,
      authorId: command.authorId,
      operations: command.operations,
      readSet: command.readSet,
      writeSet: command.writeSet,
      provenance: command.provenance,
    });
    await this.lockIdempotencyKey(command.projectId, command.idempotencyKey);
    const existing = await this.changeSetRowByIdempotencyKey(command.projectId, command.idempotencyKey);
    if (existing) {
      if (asString(existing.request_sha256).trim() !== requestSha256) throw idempotencyConflict(command.idempotencyKey);
      return { changeSet: mapChangeSet(existing), replayed: true };
    }
    let readSet = command.readSet;
    if (
      command.provenance.source === 'native-knowledge-service' ||
      command.provenance.source === HIERARCHY_REORDER_SOURCE ||
      command.provenance.source === HIERARCHY_DELETE_SOURCE ||
      command.provenance.source === HIERARCHY_CREATE_SOURCE ||
      scopedModuleRecord
    ) {
      const sourceVersion = command.provenance.details.projectVersion;
      if (typeof sourceVersion !== 'number' || !Number.isSafeInteger(sourceVersion))
        throw validationError('Native ChangeSet is missing its project snapshot fence');
      await this.assertProjectVersion(command.projectId, sourceVersion);
    }
    if (command.provenance.source === 'native-knowledge-service') {
      readSet = await this.prepareNativeChangeSetReadSet(command.projectId, command.operations, command.readSet);
      await this.assertChangeSetReadSet(command.projectId, readSet);
    }
    if (scopedModuleRecord) await this.assertChangeSetReadSet(command.projectId, readSet);
    const firstOperation = command.operations[0];
    if (firstOperation?.type === 'document.create' && firstOperation.hierarchy) {
      await this.checkHierarchyCreate(firstOperation.command, firstOperation.hierarchy);
    }
    const id = command.id ?? (randomUUID() as ChangeSetId);
    const result = await this.query(
      `INSERT INTO change_set(project_id, id, author_id, status, operations, read_set, write_set, provenance, idempotency_key, request_sha256)
       VALUES ($1, $2, $3, 'proposed', $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9) RETURNING *`,
      [
        command.projectId,
        id,
        command.authorId,
        toJson(command.operations),
        toJson(readSet),
        toJson(command.writeSet),
        toJson(command.provenance),
        command.idempotencyKey,
        requestSha256,
      ],
    );
    return { changeSet: mapChangeSet(firstRow(result)), replayed: false };
  }

  async proposeKnowledgeMerge(command: ProposeKnowledgeMergeCommand): Promise<{ changeSet: ChangeSet; replayed: boolean }> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.actorId, 'Knowledge merge actor id');
    assertNonEmpty(command.idempotencyKey, 'Knowledge merge idempotency key');
    if (
      !Number.isSafeInteger(command.projectVersion) ||
      command.projectVersion < 1 ||
      !/^[0-9a-f]{64}$/u.test(command.previewDigest) ||
      command.sourceId === command.targetId
    ) {
      throw validationError('Knowledge merge proposal is malformed');
    }
    await this.lockIdempotencyKey(command.projectId, command.idempotencyKey);
    const stored = await this.getChangeSetByIdempotencyKey(command.projectId, command.idempotencyKey);
    if (stored) {
      const details = stored.provenance.details;
      const same =
        stored.authorId === command.actorId &&
        stored.provenance.source === 'native-knowledge-merge' &&
        stored.provenance.actorId === command.actorId &&
        details.projectVersion === command.projectVersion &&
        details.sourceId === command.sourceId &&
        details.targetId === command.targetId &&
        details.previewDigest === command.previewDigest &&
        details.origin === command.origin;
      if (!same) throw idempotencyConflict(command.idempotencyKey);
      return { changeSet: stored, replayed: true };
    }
    await this.assertProjectVersion(command.projectId, command.projectVersion);
    const plan = await planKnowledgeMerge(this, command.projectId, command.sourceId, command.targetId);
    if (plan.projectVersion !== command.projectVersion || plan.previewDigest !== command.previewDigest || plan.conflicts.length > 0) {
      throw new PersistenceError('conflict', 'Knowledge merge preview is stale or has unresolved conflicts', {
        resource: 'knowledge_merge',
        id: command.sourceId,
      });
    }
    const operationCommand: KnowledgeMergeChangeCommand = {
      projectId: command.projectId,
      sourceId: command.sourceId,
      targetId: command.targetId,
      projectVersion: command.projectVersion,
      previewDigest: command.previewDigest,
      actorId: command.actorId,
      origin: command.origin,
      auditId: randomUUID(),
      generatedAliasId: randomUUID() as KnowledgeMergeChangeCommand['generatedAliasId'],
      plan: JSON.parse(JSON.stringify(plan)) as JsonObject,
    };
    const operation = knowledgeMergeOperation(operationCommand);
    const writeSet = knowledgeMergeWriteSet(operationCommand);
    const readSet = knowledgeMergeReadSet(plan, operationCommand);
    await this.assertChangeSetReadSet(command.projectId, readSet);
    const provenance = {
      source: 'native-knowledge-merge',
      actorId: command.actorId,
      details: {
        projectVersion: command.projectVersion,
        sourceId: command.sourceId,
        targetId: command.targetId,
        previewDigest: command.previewDigest,
        origin: command.origin,
      },
    };
    return this.createChangeSetInternal(
      {
        projectId: command.projectId,
        authorId: command.actorId,
        idempotencyKey: command.idempotencyKey,
        operations: [operation],
        readSet,
        writeSet,
        provenance,
      },
      true,
    );
  }

  private async assertChangeSetApplicable(changeSet: ChangeSet): Promise<void> {
    if (changeSet.provenance.source === 'native-knowledge-service') {
      const sourceVersion = changeSet.provenance.details.projectVersion;
      if (typeof sourceVersion !== 'number' || !Number.isInteger(sourceVersion))
        throw validationError('Native ChangeSet is missing its project snapshot fence');
      await this.assertProjectVersion(changeSet.projectId, sourceVersion);
    }
    if (changeSet.provenance.source === 'native-knowledge-merge') {
      const sourceVersion = changeSet.provenance.details.projectVersion;
      if (typeof sourceVersion !== 'number' || !Number.isSafeInteger(sourceVersion))
        throw validationError('Native merge ChangeSet is missing its project snapshot fence');
      await this.assertProjectVersion(changeSet.projectId, sourceVersion);
    }

    validateChangeSetOperations(
      changeSet.projectId,
      changeSet.operations,
      changeSet.readSet,
      changeSet.writeSet,
      changeSet.provenance,
      changeSet.operations.some(operation => operation.type === 'knowledge.merge'),
    );
    for (const operation of changeSet.operations) {
      if (operation.type !== 'document.restore') continue;
      const document = await this.getDocument(changeSet.projectId, operation.command.documentId);
      const currentHeadRevisionId = document?.headRevisionId ?? null;
      if (currentHeadRevisionId !== operation.command.baseRevisionId) {
        throw conflict('document_revision', operation.command.documentId, operation.command.baseRevisionId, currentHeadRevisionId);
      }
    }
    if (changeSet.provenance.source === HIERARCHY_REORDER_SOURCE) await this.assertHierarchyReorderScope(changeSet);
    if (changeSet.provenance.source === HIERARCHY_DELETE_SOURCE) await this.assertHierarchyDeleteScope(changeSet);
    await this.assertChangeSetReadSet(changeSet.projectId, changeSet.readSet);
  }

  private async transitionChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
    transition: 'approve' | 'reject';
    actorId: string;
  }): Promise<ChangeSet> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.actorId, `${command.transition === 'approve' ? 'Approver' : 'Rejector'} id`);
    const current = await this.getChangeSet(command.projectId, command.changeSetId);
    if (!current) throw notFound('change set', command.changeSetId);
    if (current.status !== 'proposed') {
      throw new PersistenceError('invalid_change_set_state', `Cannot ${command.transition} a ${current.status} ChangeSet`, {
        resource: 'change_set',
        id: command.changeSetId,
        expected: 'proposed',
        actual: current.status,
      });
    }
    if (current.version !== command.expectedVersion) {
      throw conflict('change_set', command.changeSetId, command.expectedVersion, current.version);
    }
    if (command.transition === 'approve') await this.assertChangeSetApplicable(current);

    const result =
      command.transition === 'approve'
        ? await this.query(
            `UPDATE change_set SET status = 'approved', version = version + 1, approved_at = clock_timestamp(), approved_by = $4
         WHERE project_id = $1 AND id = $2 AND version = $3 AND status = 'proposed' RETURNING *`,
            [command.projectId, command.changeSetId, command.expectedVersion, command.actorId],
          )
        : await this.query(
            `UPDATE change_set SET status = 'rejected', version = version + 1, rejected_at = clock_timestamp(), rejected_by = $4
         WHERE project_id = $1 AND id = $2 AND version = $3 AND status = 'proposed' RETURNING *`,
            [command.projectId, command.changeSetId, command.expectedVersion, command.actorId],
          );
    if (!result.rows[0]) throw conflict('change_set', current.id, command.expectedVersion, null);
    return mapChangeSet(firstRow(result));
  }

  async approveChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
    approvedBy: string;
  }): Promise<ChangeSet> {
    return this.transitionChangeSet({
      projectId: command.projectId,
      changeSetId: command.changeSetId,
      expectedVersion: command.expectedVersion,
      transition: 'approve',
      actorId: command.approvedBy,
    });
  }

  async rejectChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
    rejectedBy: string;
  }): Promise<ChangeSet> {
    return this.transitionChangeSet({
      projectId: command.projectId,
      changeSetId: command.changeSetId,
      expectedVersion: command.expectedVersion,
      transition: 'reject',
      actorId: command.rejectedBy,
    });
  }

  private async applyOperation(operation: ChangeSetOperation, approvedBy: string | null): Promise<ChangeSetOperationResult> {
    switch (operation.type) {
      case 'document.update':
        return this.updateDocument(operation.command);
      case 'document.delete':
        return this.deleteDocument(operation.command);
      case 'module.record.save':
        return this.saveModuleRecord(operation.command);
      case 'document.create': {
        if (!operation.hierarchy) return this.createDocument(operation.command);
        if (!approvedBy) throw validationError('Approved hierarchy creation lacks its author approval identity');
        return this.createHierarchyDocument(operation.command, operation.hierarchy, approvedBy);
      }
      case 'document.save':
        return this.saveDocument(operation.command);
      case 'document.restore': {
        if (!approvedBy) throw validationError('Approved restore lacks its author approval identity');
        return this.restoreDocumentRevision({ ...operation.command, authorId: approvedBy });
      }
      case 'knowledge.node.save':
        return this.saveKnowledgeNode(operation.command);
      case 'knowledge.alias.save':
        return this.saveKnowledgeAlias(operation.command);
      case 'knowledge.relation.save':
        return this.saveKnowledgeRelation(operation.command);
      case 'evidence.anchor.save':
        return this.saveEvidenceAnchor(operation.command);
      case 'evidence.mention.save':
        return this.saveMentionLink(operation.command);
      case 'evidence.assertion.save':
        return this.saveAssertion(operation.command);
      case 'evidence.assertion.link':
        return this.linkAssertionEvidence(operation.command);
      case 'knowledge.merge': {
        if (!approvedBy) throw validationError('Approved merge lacks its author approval identity');
        return applyKnowledgeMerge(
          this,
          operation.command.projectId,
          operation.command.sourceId,
          operation.command.targetId,
          operation.command.projectVersion,
          operation.command.previewDigest,
          approvedBy,
          {
            auditId: operation.command.auditId,
            generatedAliasId: operation.command.generatedAliasId,
            plan: operation.command.plan,
            proposedBy: operation.command.actorId,
            origin: operation.command.origin,
          },
        );
      }
      default: {
        const exhaustive: never = operation;
        throw validationError(`Unsupported ChangeSet operation: ${String(exhaustive)}`);
      }
    }
  }

  /** Resolve unversioned upsert preconditions and referenced identities once, under the project fence.
   * Exact retries are checked by createChangeSet before this state-dependent work. */
  private async prepareNativeChangeSetReadSet(
    projectId: ProjectId,
    operations: readonly ChangeSetOperation[],
    entries: readonly ChangeSetReadSetEntry[],
  ): Promise<readonly ChangeSetReadSetEntry[]> {
    const resolved = new Map<string, ChangeSetReadSetEntry>();
    for (const entry of entries) {
      const unversioned =
        entry.resource === 'knowledge_alias' || entry.resource === 'mention_link' || entry.resource === 'assertion_evidence';
      const expectedVersion = unversioned
        ? (await this.currentChangeSetReadSetEntry(projectId, entry)).actualVersion
        : entry.expectedVersion;
      resolved.set(changeSetResourceKey(entry.resource, entry.id), { ...entry, expectedVersion });
    }
    const earlier = new Set<string>();
    const reference = async (resource: ChangeSetResource, id: string) => {
      const key = changeSetResourceKey(resource, id);
      if (earlier.has(key)) return;
      const { actualVersion } = await this.currentChangeSetReadSetEntry(projectId, { resource, id, expectedVersion: null });
      if (actualVersion === null) throw notFound(resource, id);
      if (!resolved.has(key)) resolved.set(key, { resource, id, expectedVersion: actualVersion });
    };
    for (const operation of operations) {
      switch (operation.type) {
        case 'knowledge.node.save':
        case 'evidence.assertion.save':
          break;
        case 'knowledge.alias.save':
          await reference('knowledge_node', operation.command.nodeId);
          break;
        case 'knowledge.relation.save':
          await reference('knowledge_node', operation.command.sourceId);
          await reference('knowledge_node', operation.command.targetId);
          break;
        case 'evidence.anchor.save': {
          const c = operation.command;
          const document = await this.getDocument(projectId, c.documentId);
          const revision = await this.getRevision(projectId, c.documentId, c.revisionId);
          if (!document || !revision) throw notFound('evidence document revision', c.revisionId);
          if (document.headRevisionId !== c.revisionId)
            throw conflict('document_revision', c.documentId, c.revisionId, document.headRevisionId);
          if (c.fromUtf16 >= c.toUtf16) throw validationError('Evidence anchors require a non-empty UTF-16 range');
          assertRevisionUtf16Boundary(revision.markdown, c.fromUtf16);
          assertRevisionUtf16Boundary(revision.markdown, c.toUtf16);
          if (bodyDigest(revision.markdown.slice(c.fromUtf16, c.toUtf16)) !== c.quoteSha256)
            throw validationError('Evidence quote hash does not match the referenced revision range');
          const current = await this.getEvidenceAnchor(projectId, c.id);
          if (current && current.documentId !== c.documentId) throw validationError('Evidence anchor document identity cannot change');
          resolved.set(changeSetResourceKey('document', c.documentId), {
            resource: 'document',
            id: c.documentId,
            expectedVersion: document.version,
            expectedRevisionId: c.revisionId,
          });
          break;
        }
        case 'evidence.mention.save':
          await reference('evidence_anchor', operation.command.evidenceId);
          await reference('knowledge_node', operation.command.nodeId);
          break;
        case 'evidence.assertion.link':
          await reference('assertion', operation.command.assertionId);
          await reference('evidence_anchor', operation.command.evidenceId);
          break;
        default:
          throw validationError('Only native Knowledge and Evidence operations can be proposed');
      }
      for (const target of operationWriteTargets(operation)) earlier.add(changeSetResourceKey(target.resource, target.id));
    }
    return [...resolved.values()];
  }

  private async checkHierarchyCreate(command: CreateDocumentCommand, hierarchy: HierarchyDocumentCreate) {
    const { projectId, documentId } = command;
    const { kind, logicalId } = hierarchy;
    const volume = kind === 'volume' ? undefined : hierarchy.volume;
    const chapter = kind === 'scene' ? hierarchy.chapter : undefined;
    const parentId = chapter?.documentId ?? volume?.documentId ?? null;
    if (
      !documentId ||
      kind !== command.kind ||
      !isHierarchyKind(kind) ||
      typeof logicalId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(logicalId) ||
      (kind !== 'volume' && !volume) ||
      (kind === 'scene' && !chapter) ||
      command.parentId !== parentId ||
      command.appendToEnd !== true ||
      (kind !== 'scene' && command.markdown !== '')
    ) {
      throw validationError('A hierarchy creation requires a canonical document and parent scope');
    }
    const paths = hierarchyDocumentPaths(hierarchy);
    try {
      assertProjectPath(paths.metadataPath);
      if (paths.manuscriptPath) assertProjectPath(paths.manuscriptPath);
      for (const reference of [volume, chapter]) {
        if (reference && (!reference.lookupId || reference.lookupId.includes('/'))) throw new Error('Invalid parent path segment');
      }
    } catch {
      throw validationError('A hierarchy creation requires path-safe identities');
    }
    const { metadataPath, manuscriptPath } = paths;
    const reservedPaths = manuscriptPath ? [metadataPath, manuscriptPath] : [metadataPath];
    const documents = await this.listDocuments(projectId, undefined, MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1);
    const mappingRows = await this.listModuleRecords(projectId, CORE_DOCUMENT_PATHS);
    const documentById = new Map(documents.map(document => [document.id, document]));
    const mappingById = new Map(mappingRows.map(record => [record.key, record.value]));
    function matchesLookup(document: Document, lookupId: string): boolean {
      const metadata = mappingById.get(document.id)?.metadata;
      const logicalId =
        metadata && typeof metadata === 'object' && !Array.isArray(metadata) && typeof metadata.id === 'string' ? metadata.id : document.id;
      return lookupId === document.id || lookupId === logicalId;
    }
    const currentVolume = volume && documentById.get(volume.documentId);
    const currentChapter = chapter && documentById.get(chapter.documentId);
    if (
      (volume && (currentVolume?.kind !== 'volume' || currentVolume.parentId !== null || !matchesLookup(currentVolume, volume.lookupId))) ||
      (chapter &&
        (currentChapter?.kind !== 'chapter' ||
          currentChapter.parentId !== volume?.documentId ||
          !matchesLookup(currentChapter, chapter.lookupId)))
    ) {
      throw new PersistenceError('conflict', 'A hierarchy parent changed since the proposal was created', {
        resource: 'hierarchy_parent_changed',
        id: parentId ?? projectId,
      });
    }
    if (documents.some(document => matchesLookup(document, logicalId))) {
      throw new PersistenceError('conflict', 'The hierarchy identity already exists', { resource: 'hierarchy_id_exists', id: logicalId });
    }
    for (const mapping of mappingRows) {
      const path = reservedPaths.find(path => mapping.value.metadataPath === path || mapping.value.manuscriptPath === path);
      if (path) {
        const active = documentById.has(mapping.key as DocumentId);
        throw new PersistenceError(
          'conflict',
          active ? 'The hierarchy path already exists' : 'The hierarchy path is reserved by retained document history',
          {
            resource: active ? 'hierarchy_path_exists' : 'hierarchy_path_reserved',
            id: path,
          },
        );
      }
    }
    for (const path of reservedPaths) {
      const artifact = await this.getModuleRecord(projectId, 'core.artifacts', path);
      if (artifact && artifact.value.deleted !== true) {
        throw new PersistenceError('conflict', 'The hierarchy path already exists', { resource: 'hierarchy_path_exists', id: path });
      }
    }
    const orderKey = nextOrderKey(
      documents.filter(document => document.parentId === parentId && document.kind === kind).map(document => document.orderKey),
    );
    return { paths, orderKey };
  }

  private async createHierarchyDocument(
    command: CreateDocumentCommand,
    hierarchy: HierarchyDocumentCreate,
    authorId: string,
  ): Promise<DocumentWriteResult> {
    const { paths, orderKey } = await this.checkHierarchyCreate(command, hierarchy);
    const created = await this.createDocument({ ...command, orderKey, appendToEnd: false, authorId });
    await this.saveModuleRecord({
      projectId: command.projectId,
      moduleId: CORE_DOCUMENT_PATHS,
      key: created.document.id,
      expectedVersion: null,
      value: { ...paths, metadata: { id: hierarchy.logicalId, title: created.document.title, order: created.document.orderKey } },
    });
    return created;
  }

  private async assertHierarchyReorderScope(changeSet: ChangeSet): Promise<void> {
    const { projectId, operations, readSet, provenance } = changeSet;
    const versions = new Map(readSet.filter(entry => entry.resource === 'document').map(entry => [entry.id, entry.expectedVersion]));
    const expected = operations
      .map(operation => {
        if (
          operation.type !== 'document.update' ||
          operation.command.parentId !== undefined ||
          operation.command.title !== undefined ||
          operation.command.orderKey === undefined ||
          versions.get(operation.command.documentId) !== operation.command.expectedVersion
        ) {
          throw validationError('A hierarchy reorder must contain versioned order updates only');
        }
        return operation.command.documentId;
      })
      .sort();
    await this.assertHierarchySiblingScope(projectId, provenance.details, expected);
  }

  private async assertHierarchyDeleteScope(changeSet: ChangeSet): Promise<void> {
    const { projectId, operations, readSet, provenance } = changeSet;
    const { siblingIds } = provenance.details;
    const versions = new Map(readSet.filter(entry => entry.resource === 'document').map(entry => [entry.id, entry.expectedVersion]));
    const selected = operations.map(operation => {
      if (operation.type !== 'document.delete' || versions.get(operation.command.documentId) !== operation.command.expectedVersion) {
        throw validationError('A hierarchy deletion must contain versioned document deletions only');
      }
      return operation.command.documentId;
    });
    const targetId = selected.at(-1);
    if (
      !targetId ||
      !Array.isArray(siblingIds) ||
      !siblingIds.every(id => typeof id === 'string') ||
      !siblingIds.includes(targetId) ||
      new Set(selected).size !== selected.length
    ) {
      throw validationError('A hierarchy deletion requires a canonical subtree and sibling set');
    }
    await this.assertHierarchySiblingScope(projectId, provenance.details, siblingIds);
    const current = await this.query(
      `WITH RECURSIVE subtree AS (
        SELECT id FROM document WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL
        UNION
        SELECT child.id FROM document child JOIN subtree parent ON child.parent_id = parent.id
          WHERE child.project_id = $1 AND child.deleted_at IS NULL
      ) SELECT id FROM subtree`,
      [projectId, targetId],
    );
    const expected = new Set<string>(selected);
    if (current.rows.length !== expected.size || current.rows.some(row => !expected.has(asString(row.id)))) {
      throw new PersistenceError('conflict', 'The hierarchy subtree changed since it was read', {
        resource: 'hierarchy_subtree',
        id: targetId,
      });
    }
  }

  private async assertHierarchySiblingScope(projectId: ProjectId, details: JsonObject, expected: readonly string[]): Promise<void> {
    const { kind, parentId, volumeId } = details;
    if (
      !(
        (kind === 'volume' && parentId === null && volumeId === null) ||
        (kind === 'chapter' && typeof parentId === 'string' && parentId === volumeId) ||
        (kind === 'scene' && typeof parentId === 'string' && typeof volumeId === 'string')
      )
    ) {
      throw validationError('A hierarchy change requires a canonical sibling scope');
    }
    const scopeConflict = () =>
      new PersistenceError('conflict', 'The hierarchy sibling set changed since it was read', {
        resource: 'hierarchy_siblings',
        id: parentId ?? projectId,
      });
    if (volumeId !== null && (await this.getDocument(projectId, volumeId as DocumentId))?.kind !== 'volume') throw scopeConflict();
    if (kind === 'scene') {
      const chapter = await this.getDocument(projectId, parentId as DocumentId);
      if (chapter?.kind !== 'chapter' || chapter.parentId !== volumeId) throw scopeConflict();
    }
    const rows = await this.listDocuments(projectId, parentId as DocumentId | null, MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1);
    const actual = rows
      .filter(document => document.kind === kind)
      .map(document => document.id)
      .sort();
    if (
      rows.length > MAX_ACTIVE_DOCUMENTS_PER_PROJECT ||
      actual.length !== expected.length ||
      actual.some((id, index) => id !== expected[index])
    )
      throw scopeConflict();
  }

  private async currentChangeSetReadSetEntry(
    projectId: ProjectId,
    entry: ChangeSetReadSetEntry,
  ): Promise<{ actualVersion: number | null; actualRevisionId: string | null }> {
    let actualVersion: number | null;
    let actualRevisionId: string | null = null;
    switch (entry.resource) {
      case 'document': {
        const result = await this.query(
          'SELECT version, head_revision_id FROM document WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE',
          [projectId, entry.id],
        );
        actualVersion = result.rows[0] ? asNumber(result.rows[0].version) : null;
        actualRevisionId = result.rows[0] ? asNullableString(result.rows[0].head_revision_id) : null;
        break;
      }
      case 'module_record': {
        let identity: unknown;
        try {
          identity = JSON.parse(entry.id);
        } catch {
          throw validationError('Invalid module record identity');
        }
        if (!Array.isArray(identity) || identity.length !== 2 || identity.some(part => typeof part !== 'string'))
          throw validationError('Invalid module record identity');
        const result = await this.query(
          'SELECT version FROM module_record WHERE project_id = $1 AND module_id = $2 AND key = $3 FOR UPDATE',
          [projectId, identity[0], identity[1]],
        );
        actualVersion = result.rows[0] ? asNumber(result.rows[0].version) : null;
        break;
      }
      case 'knowledge_node':
      case 'knowledge_relation':
      case 'evidence_anchor':
      case 'assertion': {
        const table = {
          knowledge_node: 'knowledge_node',
          knowledge_relation: 'knowledge_relation',
          evidence_anchor: 'text_anchor',
          assertion: 'assertion',
        }[entry.resource];
        const result = await this.query(`SELECT version FROM ${table} WHERE project_id = $1 AND id = $2 FOR UPDATE`, [projectId, entry.id]);
        actualVersion = result.rows[0] ? asNumber(result.rows[0].version) : null;
        break;
      }
      case 'knowledge_alias': {
        const result = await this.query('SELECT 1 FROM knowledge_alias WHERE project_id = $1 AND id = $2 FOR UPDATE', [
          projectId,
          entry.id,
        ]);
        actualVersion = result.rows[0] ? 1 : null;
        break;
      }
      case 'mention_link': {
        const [evidenceId, nodeId, ...rest] = entry.id.split(':');
        if (!evidenceId || !nodeId || rest.length > 0) throw validationError('Mention-link read-set ids must be evidenceId:nodeId');
        const result = await this.query(
          'SELECT 1 FROM mention_link WHERE project_id = $1 AND evidence_id = $2 AND node_id = $3 FOR UPDATE',
          [projectId, evidenceId, nodeId],
        );
        actualVersion = result.rows[0] ? 1 : null;
        break;
      }
      case 'assertion_evidence': {
        const [assertionId, evidenceId, ...rest] = entry.id.split(':');
        if (!assertionId || !evidenceId || rest.length > 0)
          throw validationError('Assertion-evidence read-set ids must be assertionId:evidenceId');
        const result = await this.query(
          'SELECT 1 FROM assertion_evidence WHERE project_id = $1 AND assertion_id = $2 AND evidence_id = $3 FOR UPDATE',
          [projectId, assertionId, evidenceId],
        );
        actualVersion = result.rows[0] ? 1 : null;
        break;
      }
      default: {
        const exhaustive: never = entry.resource;
        throw validationError(`Unsupported ChangeSet read-set resource: ${String(exhaustive)}`);
      }
    }
    return { actualVersion, actualRevisionId };
  }

  private async assertChangeSetReadSet(projectId: ProjectId, entries: readonly ChangeSetReadSetEntry[]): Promise<void> {
    for (const entry of entries) {
      const { actualVersion, actualRevisionId } = await this.currentChangeSetReadSetEntry(projectId, entry);
      if (actualVersion !== entry.expectedVersion) {
        throw conflict(entry.resource, entry.id, entry.expectedVersion, actualVersion);
      }
      if (entry.expectedRevisionId !== undefined && actualRevisionId !== entry.expectedRevisionId) {
        throw conflict(entry.resource, entry.id, entry.expectedRevisionId, actualRevisionId);
      }
    }
  }

  async applyChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
  }): Promise<ChangeSetApplicationResult> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    const selected = await this.query('SELECT * FROM change_set WHERE project_id = $1 AND id = $2 FOR UPDATE', [
      command.projectId,
      command.changeSetId,
    ]);
    const row = selected.rows[0];
    if (!row) throw notFound('change set', command.changeSetId);
    const changeSet = mapChangeSet(row);
    if (changeSet.status === 'applied') {
      if (command.expectedVersion !== changeSet.version - 1) {
        throw conflict('change_set', changeSet.id, command.expectedVersion, changeSet.version);
      }
      const stored = asJsonObject(row.application_result) as unknown as Omit<ChangeSetApplicationResult, 'replayed'>;
      return { ...stored, replayed: true };
    }
    if (changeSet.status !== 'approved') {
      throw new PersistenceError('invalid_change_set_state', `Cannot apply a ${changeSet.status} ChangeSet`, {
        resource: 'change_set',
        id: command.changeSetId,
        expected: 'approved',
        actual: changeSet.status,
      });
    }
    if (changeSet.version !== command.expectedVersion) {
      throw conflict('change_set', changeSet.id, command.expectedVersion, changeSet.version);
    }

    await this.assertChangeSetApplicable(changeSet);
    const results: ChangeSetOperationResult[] = [];
    for (const operation of changeSet.operations) results.push(await this.applyOperation(operation, changeSet.approvedBy));
    const updated = await this.query(
      `UPDATE change_set SET status = 'applied', version = version + 1, applied_at = clock_timestamp(), application_result = '{}'::jsonb
       WHERE project_id = $1 AND id = $2 AND version = $3 AND status = 'approved' RETURNING *`,
      [command.projectId, command.changeSetId, command.expectedVersion],
    );
    if (!updated.rows[0]) throw conflict('change_set', changeSet.id, command.expectedVersion, null);
    const nextChangeSet = mapChangeSet(updated.rows[0]);
    const resultWithoutReplay = { changeSet: nextChangeSet, results };
    await this.query('UPDATE change_set SET application_result = $3::jsonb WHERE project_id = $1 AND id = $2', [
      command.projectId,
      command.changeSetId,
      toJson(resultWithoutReplay),
    ]);
    this.markChanged(command.projectId);
    const finalRow = await this.query('SELECT * FROM change_set WHERE project_id = $1 AND id = $2', [
      command.projectId,
      command.changeSetId,
    ]);
    return { changeSet: mapChangeSet(firstRow(finalRow)), results, replayed: false };
  }
}

function mapDatabaseError(error: unknown): never {
  throw databaseError(error);
}

/**
 * Finite-wait budgets of the runtime pool (DATABASE-DETAIL-CONTRACT bounded-write-transactions).
 * Values are derived from the PostgreSQL 17 measurement recorded in that contract; callers may only override them explicitly.
 */
export const POSTGRES_WAIT_BUDGET = {
  connectionTimeoutMillis: 5_000,
  lock_timeout: 5_000,
  statement_timeout: 8_000,
  idle_in_transaction_session_timeout: 10_000,
} as const;

/** Shared finite-wait runtime pool policy. Schema migrations and backups retain their separate budgets. */
export function createRuntimePostgresPool(config: PoolConfig | string): Pool {
  const pool = new Pool({ ...POSTGRES_WAIT_BUDGET, ...(typeof config === 'string' ? { connectionString: config } : config) });
  // An idle client error is emitted by the pool after pg discards the dead connection.
  // Do not expose the connection string, SQL or error message in operational logs.
  pool.on('error', (error: Error & { code?: string }) => {
    const code = typeof error.code === 'string' && /^[A-Z0-9]{2,8}$/u.test(error.code) ? error.code : 'unknown';
    console.error(`Idle PostgreSQL connection failed (${code})`);
  });
  return pool;
}

export class PostgresPersistence implements Persistence {
  private readonly pool: Pool;

  constructor(config: PoolConfig | string) {
    this.pool = createRuntimePostgresPool(config);
  }

  async checkHealth(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async findUnprovenCurrentSnapshotProjectIds(
    projectionEpoch: number,
    options: { projectId?: ProjectId; after?: ProjectId; limit?: number } = {},
  ): Promise<readonly ProjectId[]> {
    const { projectId = null, after = null, limit = 100 } = options;
    if (!Number.isSafeInteger(projectionEpoch) || projectionEpoch < 1 || !Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw validationError('Invalid snapshot projection epoch or project page size');
    }
    const result = await this.pool.query<{ id: ProjectId }>(
      `SELECT p.id
       FROM project p
       JOIN module_record snapshot ON snapshot.project_id = p.id
         AND snapshot.module_id = 'core.authority.snapshots'
         AND snapshot.key = 'snapshot:' || p.version
       WHERE ($2::uuid IS NULL OR p.id = $2)
         AND ($3::uuid IS NULL OR p.id > $3)
         AND NOT EXISTS (
           SELECT 1 FROM module_record proof
           WHERE proof.project_id = snapshot.project_id AND proof.module_id = snapshot.module_id
             AND proof.key = 'proof:projection:' || $1::text || ':' || snapshot.key
             AND proof.value->'snapshotRecordVersion' = to_jsonb(snapshot.version)
         )
       ORDER BY p.id LIMIT $4`,
      [projectionEpoch, projectId, after, limit],
    );
    return result.rows.map(row => row.id);
  }

  async findUnmigratedPublishingProjectIds(
    options: { projectId?: ProjectId; after?: ProjectId; limit?: number } = {},
  ): Promise<readonly ProjectId[]> {
    return this.findLegacyArtifactProjectIds(PRIVATE_PUBLISHING_PATHS, options);
  }

  async findUnmigratedNlpFeatureSettingsProjectIds(
    options: { projectId?: ProjectId; after?: ProjectId; limit?: number } = {},
  ): Promise<readonly ProjectId[]> {
    return this.findLegacyArtifactProjectIds([NLP_LEGACY_FEATURE_SETTINGS_PATH], options);
  }

  private async findLegacyArtifactProjectIds(
    paths: readonly string[],
    options: { projectId?: ProjectId; after?: ProjectId; limit?: number },
  ): Promise<readonly ProjectId[]> {
    const { projectId = null, after = null, limit = 100 } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw validationError('Invalid legacy artifact maintenance project page size');
    }
    const result = await this.pool.query<{ id: ProjectId }>(
      `SELECT p.id FROM project p
       WHERE ($2::uuid IS NULL OR p.id = $2)
         AND ($3::uuid IS NULL OR p.id > $3)
         AND EXISTS (
           SELECT 1 FROM module_record source
           WHERE source.project_id = p.id AND source.module_id = 'core.artifacts'
             AND source.key = ANY($1::text[])
             AND source.value->'deleted' IS DISTINCT FROM 'true'::jsonb
         )
       ORDER BY p.id LIMIT $4`,
      [paths, projectId, after, limit],
    );
    return result.rows.map(row => row.id);
  }

  /** Recognize the existing dedicated updater reader from the actual DB session, not a client flag. */
  async snapshotStartupMode(): Promise<'transition' | 'validate'> {
    const result = await this.pool.query("SELECT current_user AS role_name, current_setting('default_transaction_read_only') AS read_only");
    const row = result.rows[0];
    if (!row) throw new Error('PostgreSQL startup identity is unavailable');
    if (row.role_name === 'codexia_preflight') {
      if (row.read_only !== 'on') throw new Error('Updater preflight must use read-only PostgreSQL transactions');
      return 'validate';
    }
    if (row.read_only !== 'off') throw new Error('Writer startup requires writable PostgreSQL transactions');
    return 'transition';
  }

  private async acquireClient(): Promise<PoolClient> {
    try {
      return await this.pool.connect();
    } catch {
      throw databaseUnavailable();
    }
  }

  private async acquireReadClient(signal: AbortSignal): Promise<PoolClient> {
    let onAbort: (() => void) | undefined;
    const stop = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const acquire = this.acquireClient().then(client => {
      if (signal.aborted) {
        client.release();
        signal.throwIfAborted();
      }
      return client;
    });
    try {
      return await Promise.race([acquire, stop]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async read<T>(
    work: (reader: PersistenceReader) => Promise<T>,
    options?: { signal: AbortSignal; statementTimeoutMs: number },
  ): Promise<T> {
    options?.signal.throwIfAborted();
    const client = options ? await this.acquireReadClient(options.signal) : await this.acquireClient();
    let released = false;
    let connectionError: Error | undefined;
    const onClientError = (error: Error) => {
      connectionError = error;
    };
    client.on('error', onClientError);
    let discard = false;
    const onAbort = () => {
      released = true;
      client.release(true);
    };
    options?.signal.addEventListener('abort', onAbort, { once: true });
    try {
      options?.signal.throwIfAborted();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (options) await client.query("SELECT set_config('statement_timeout', $1, true)", [String(options.statementTimeoutMs)]);
      const reader = new PostgresTransaction(client, true);
      const result = await work(reader);
      options?.signal.throwIfAborted();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (!released)
        await client.query('ROLLBACK').catch(() => {
          discard = true;
        });
      options?.signal.throwIfAborted();
      return mapDatabaseError(connectionError ?? error);
    } finally {
      options?.signal.removeEventListener('abort', onAbort);
      client.removeListener('error', onClientError);
      if (!released) client.release(discard || connectionError ? true : undefined);
    }
  }

  async transaction<T>(work: (transaction: PersistenceTransaction) => Promise<T>): Promise<T> {
    const client = await this.acquireClient();
    try {
      return await runClientTransaction(client, async () => {
        const transaction = new PostgresTransaction(client, false);
        const result = await work(transaction);
        await transaction.finalizeProjectVersions();
        return result;
      });
    } catch (error) {
      return mapDatabaseError(error);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * Runs `work` inside BEGIN/COMMIT on a connected client and always releases it.
 * A server-side termination (idle-in-transaction timeout, admin kill) arrives as a client 'error'
 * event while no query is active; without a listener it would crash the process, so it is captured
 * and thrown instead of the follow-on error. A failed ROLLBACK or connection error destroys the
 * connection instead of returning it to the pool.
 */
export async function runClientTransaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  let connectionError: Error | undefined;
  const onClientError = (error: Error) => {
    connectionError = error;
  };
  client.on('error', onClientError);
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw connectionError ?? error;
  } finally {
    client.removeListener('error', onClientError);
    client.release(discard || connectionError ? true : undefined);
  }
}

export function createPostgresPersistence(config: PoolConfig | string): PostgresPersistence {
  return new PostgresPersistence(config);
}
