import type {
  Assertion,
  AssertionEvidence,
  AssertionId,
  ChangeSet,
  ChangeSetId,
  ChangeSetOperation,
  Document,
  DocumentId,
  DocumentRevision,
  EvidenceAnchor,
  EvidenceId,
  JsonObject,
  KnowledgeAlias,
  KnowledgeNode,
  KnowledgeNodeId,
  KnowledgeRelation,
  KnowledgeRelationId,
  MentionLink,
  ModuleRecord,
  Project,
  ProjectId,
  RevisionId,
} from '@codexia/persistence-contracts';
import type { QueryResultRow } from 'pg';

export type DbRow = QueryResultRow;

export function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  throw new Error(`Unexpected database string value: ${String(value)}`);
}

export function asNullableString(value: unknown): string | null {
  return value === null ? null : asString(value);
}

export function firstRow<Row>(result: { rows: Row[] }): Row {
  const row = result.rows[0];
  if (row === undefined) throw new Error('The statement returned no row');
  return row;
}

export function asNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  throw new Error(`Unexpected database number value: ${String(value)}`);
}

export function asNullableNumber(value: unknown): number | null {
  return value === null ? null : asNumber(value);
}

export function asJsonObject(value: unknown): JsonObject {
  if (typeof value === 'string') return JSON.parse(value) as JsonObject;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
  throw new Error('Unexpected database JSON object value');
}

export function asJsonArray<T>(value: unknown): T[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (Array.isArray(parsed)) return parsed as T[];
  throw new Error('Unexpected database JSON array value');
}

export function mapProject(row: DbRow): Project {
  return {
    id: asString(row.id) as ProjectId,
    title: asString(row.title),
    settings: asJsonObject(row.settings),
    version: asNumber(row.version),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export function mapDocument(row: DbRow): Document {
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

export function mapRevision(row: DbRow): DocumentRevision {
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

export function mapKnowledgeNode(row: DbRow): KnowledgeNode {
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

export function mapKnowledgeAlias(row: DbRow): KnowledgeAlias {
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

export function mapKnowledgeRelation(row: DbRow): KnowledgeRelation {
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

export function mapEvidenceAnchor(row: DbRow): EvidenceAnchor {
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

export function mapAssertion(row: DbRow): Assertion {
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

export function mapChangeSet(row: DbRow): ChangeSet {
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

export function mapMentionLink(row: DbRow): MentionLink {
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

export function mapAssertionEvidence(row: DbRow): AssertionEvidence {
  return {
    projectId: asString(row.project_id) as ProjectId,
    assertionId: asString(row.assertion_id) as AssertionId,
    evidenceId: asString(row.evidence_id) as EvidenceId,
    role: asString(row.evidence_role) as AssertionEvidence['role'],
    createdAt: asString(row.created_at),
  };
}

export function mapModuleRecord(row: DbRow): ModuleRecord {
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
