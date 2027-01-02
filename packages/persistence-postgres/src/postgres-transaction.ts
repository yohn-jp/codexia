import { randomUUID } from 'node:crypto';
import {
  assertProjectPath,
  isHierarchyKind,
  MAX_ACTIVE_DOCUMENTS_PER_PROJECT,
  nextOrderKey,
  ORDER_KEY_MAX_LENGTH,
  orderKeyAt,
  PRIVATE_PUBLISHING_PATHS,
} from '@codexia/contracts';
import { VOCABULARY_MODULE, vocabularyRecord } from '@codexia/contracts/vocabulary';
import {
  type Assertion,
  type AssertionEvidence,
  type AssertionId,
  assertHierarchyPathReservations,
  type ChangeSet,
  type ChangeSetApplicationResult,
  type ChangeSetId,
  type ChangeSetOperation,
  type ChangeSetOperationResult,
  type ChangeSetReadSetEntry,
  type ChangeSetResource,
  CORE_DOCUMENT_PATHS,
  type CreateChangeSetCommand,
  type CreateDocumentCommand,
  type CreateProjectCommand,
  claimedHierarchyPaths,
  type DeleteDocumentCommand,
  type Document,
  type DocumentHeadRevisionHash,
  type DocumentHeadRevisionLookup,
  type DocumentHeadRevisionText,
  type DocumentId,
  type DocumentRevision,
  type DocumentRevisionKey,
  type DocumentRevisionPage,
  type DocumentRevisionSummaryPage,
  type DocumentWriteResult,
  type EvidenceAnchor,
  type EvidenceAnchorHistory,
  type EvidenceId,
  type EvidenceLinkPage,
  evidenceQuote,
  FACT_REVIEW_MODULE,
  HIERARCHY_CREATE_SOURCE,
  HIERARCHY_DELETE_SOURCE,
  HIERARCHY_REORDER_SOURCE,
  HIERARCHY_UPDATE_SOURCE,
  type HierarchyDocumentCreate,
  hierarchyDocumentPaths,
  type IdempotencyKey,
  type JsonObject,
  type KnowledgeAlias,
  type KnowledgeGraphBatch,
  type KnowledgeGraphBatchLimits,
  type KnowledgeLinkWriteOptions,
  type KnowledgeMergeChangeCommand,
  type KnowledgeNode,
  type KnowledgeNodeId,
  type KnowledgeNodeSearch,
  type KnowledgeProjectionBatch,
  type KnowledgeProjectionBatchLimits,
  type KnowledgeRelation,
  type LinkAssertionEvidenceCommand,
  type MentionLink,
  MODULE_CHANGESET_SOURCE,
  type ModuleRecord,
  NOTE_CHANGESET_SOURCE,
  type OpenWorkExportRows,
  PersistenceError,
  type PersistenceTransaction,
  type Project,
  type ProjectId,
  type ProjectPageCursor,
  type ProposeKnowledgeMergeCommand,
  PUBLISHING_CHANGESET_SOURCE,
  type RecordProjectAuditCommand,
  type RestoreDocumentRevisionCommand,
  type ReviewReference,
  type RevisionId,
  replayDocumentTextChanges,
  type SaveAssertionCommand,
  type SaveDocumentCommand,
  type SaveEvidenceAnchorCommand,
  type SaveHierarchyPathMappingCommand,
  type SaveKnowledgeAliasCommand,
  type SaveKnowledgeNodeCommand,
  type SaveKnowledgeRelationCommand,
  type SaveMentionLinkCommand,
  type SaveModuleRecordCommand,
  STORY_ARTIFACTS,
  STORY_CHANGESET_SOURCE,
  storyDocumentId,
  storyMetadata,
  type TextChange,
  textReplacementChanges,
  type UpdateDocumentCommand,
  type UpdatedDocument,
  type UpdateProjectCommand,
  unrecordedHierarchyPaths,
  VOCABULARY_CHANGESET_SOURCE,
} from '@codexia/persistence-contracts';
import type { PoolClient, QueryResult } from 'pg';
import {
  changeSetResourceKey,
  digest,
  knowledgeMergeReadSet,
  knowledgeMergeWriteSet,
  operationWriteTargets,
  validateChangeSetOperations,
} from './change-set-validation.js';
import { saveFactReviewRecord } from './fact-reviews.js';
import { assertKnowledgeConfirmation, isCurrentConfirmedAnchor, KnowledgeConfirmationError } from './knowledge-confirmation.js';
import { applyKnowledgeMerge, knowledgeMergeOperation, planKnowledgeMerge } from './knowledge-merge.js';
import {
  assertConfidence,
  assertHash,
  assertNonEmpty,
  conflict,
  idempotencyConflict,
  notFound,
  validationError,
} from './persistence-errors.js';
import { listProjectAudit } from './project-audit.js';
import { readQuery } from './query-assets.js';
import {
  asJsonObject,
  asNullableString,
  asNumber,
  asString,
  type DbRow,
  firstRow,
  mapAssertion,
  mapAssertionEvidence,
  mapChangeSet,
  mapDocument,
  mapEvidenceAnchor,
  mapKnowledgeAlias,
  mapKnowledgeNode,
  mapKnowledgeRelation,
  mapMentionLink,
  mapModuleRecord,
  mapProject,
  mapRevision,
} from './row-mappers.js';
import { advanceTextAnchor, bodyDigest, narrowTextChanges } from './text-changes.js';

const PROJECT_FINALIZE_VERSIONS_SQL = readQuery('project/finalize-versions');
const PROJECT_RECORD_AUDIT_SQL = readQuery('project/record-audit');
const PROJECT_GET_SQL = readQuery('project/get');
const PROJECT_LIST_PAGE_SQL = readQuery('project/list-page');
const DOCUMENT_GET_SQL = readQuery('document/get');
const DOCUMENT_LIST_ALL_SQL = readQuery('document/list-all');
const DOCUMENT_LIST_CHILDREN_SQL = readQuery('document/list-children');
const DOCUMENT_LIST_BY_IDS_SQL = readQuery('document/list-by-ids');
const DOCUMENT_GET_REVISION_SQL = readQuery('document/get-revision');
const DOCUMENT_GET_REVISION_THROUGH_HEAD_SQL = readQuery('document/get-revision-through-head');
const DOCUMENT_LIST_REVISIONS_SQL = readQuery('document/list-revisions');
const DOCUMENT_LIST_REVISIONS_THROUGH_HEAD_SQL = readQuery('document/list-revisions-through-head');
const KNOWLEDGE_GET_NODE_SQL = readQuery('knowledge/get-node');
const KNOWLEDGE_LIST_NODES_SQL = readQuery('knowledge/list-nodes');
const KNOWLEDGE_SEARCH_NODES_SQL = readQuery('knowledge/search-nodes');
const KNOWLEDGE_LIST_ALL_NODES_SQL = readQuery('knowledge/list-all-nodes');
const KNOWLEDGE_LIST_ASSERTIONS_SQL = readQuery('knowledge/list-assertions');
const KNOWLEDGE_LIST_ASSERTIONS_REFERENCING_NODE_SQL = readQuery('knowledge/list-assertions-referencing-node');
const KNOWLEDGE_LIST_ALIASES_SQL = readQuery('knowledge/list-aliases');
const KNOWLEDGE_LIST_RELATIONS_SQL = readQuery('knowledge/list-relations');
const ANCHOR_GET_BATCH_SQL = readQuery('anchor/get-batch');
const KNOWLEDGE_GET_ASSERTIONS_BATCH_SQL = readQuery('knowledge/get-assertions-batch');
const ANCHOR_GET_SQL = readQuery('anchor/get');
const ANCHOR_LIST_DOCUMENT_IDS_SQL = readQuery('anchor/list-document-ids');
const ANCHOR_LIST_DOCUMENT_EVIDENCE_SQL = readQuery('anchor/list-document-evidence');
const ANCHOR_LIST_HISTORY_SQL = readQuery('anchor/list-history');
const ANCHOR_GET_MENTION_SQL = readQuery('anchor/get-mention');
const ANCHOR_LIST_MENTIONS_SQL = readQuery('anchor/list-mentions');
const KNOWLEDGE_LIST_NODE_MENTIONS_SQL = readQuery('knowledge/list-node-mentions');
const KNOWLEDGE_GET_ASSERTION_SQL = readQuery('knowledge/get-assertion');
const KNOWLEDGE_LIST_ASSERTION_EVIDENCE_SQL = readQuery('knowledge/list-assertion-evidence');
const KNOWLEDGE_LIST_EVIDENCE_ASSERTIONS_SQL = readQuery('knowledge/list-evidence-assertions');
const CHANGE_SET_READ_SET_MODULE_RECORD_SQL = readQuery('change-set/read-set-module-record');
const CHANGE_SET_GET_SQL = readQuery('change-set/get');
const CHANGE_SET_GET_BY_IDEMPOTENCY_KEY_SQL = readQuery('change-set/get-by-idempotency-key');
const CHANGE_SET_LIST_SQL = readQuery('change-set/list');
const CHANGE_SET_GET_RECEIPT_SQL = readQuery('change-set/get-receipt');
const PROJECT_CREATE_SQL = readQuery('project/create');
const PROJECT_GRANT_OWNER_MEMBERSHIP_SQL = readQuery('project/grant-owner-membership');
const PROJECT_UPDATE_SQL = readQuery('project/update');
const PROJECT_LOCK_VERSION_SQL = readQuery('project/lock-version');
const PROJECT_LOCK_SQL = readQuery('project/lock');
const DOCUMENT_CHECK_PARENT_CYCLE_SQL = readQuery('document/check-parent-cycle');
const DOCUMENT_UPDATE_SQL = readQuery('document/update');
const DOCUMENT_LIST_SIBLING_IDS_SQL = readQuery('document/list-sibling-ids');
const DOCUMENT_RENUMBER_SIBLINGS_SQL = readQuery('document/renumber-siblings');
const DOCUMENT_HAS_CHILDREN_SQL = readQuery('document/has-children');
const DOCUMENT_DELETE_SQL = readQuery('document/delete');
const MODULE_GET_RECORD_SQL = readQuery('module/get-record');
const MODULE_GET_RECORDS_SQL = readQuery('module/get-records');
const MODULE_LIST_RECORDS_SQL = readQuery('module/list-records');
const MODULE_LIST_HIERARCHY_CANDIDATES_SQL = readQuery('module/list-hierarchy-candidates');
const REVIEW_LIST_APPLICATION_CANDIDATES_SQL = readQuery('review/list-application-candidates');
const REVIEW_LIST_REFERENCES_SQL = readQuery('review/list-references');
const MODULE_LIST_PORTABLE_MODULES_SQL = readQuery('module/list-portable-modules');
const MODULE_INSERT_RECORD_SQL = readQuery('module/insert-record');
const MODULE_UPDATE_RECORD_SQL = readQuery('module/update-record');
const DOCUMENT_LOCK_IDEMPOTENCY_KEY_SQL = readQuery('document/lock-idempotency-key');
const DOCUMENT_GET_IDEMPOTENT_WRITE_SQL = readQuery('document/get-idempotent-write');
const DOCUMENT_INSERT_REVISION_SQL = readQuery('document/insert-revision');
const DOCUMENT_UPDATE_HEAD_SQL = readQuery('document/update-head');
const DOCUMENT_RECORD_OPERATION_SQL = readQuery('document/record-operation');
const DOCUMENT_COMPARE_ORDER_KEYS_SQL = readQuery('document/compare-order-keys');
const DOCUMENT_COUNT_ACTIVE_SQL = readQuery('document/count-active');
const DOCUMENT_GET_LAST_ORDER_KEY_SQL = readQuery('document/get-last-order-key');
const DOCUMENT_CREATE_SQL = readQuery('document/create');
const DOCUMENT_LOCK_HEAD_SQL = readQuery('document/lock-head');
const ANCHOR_LOCK_CURRENT_REVISION_SQL = readQuery('anchor/lock-current-revision');
const ANCHOR_PROPOSE_MENTIONS_AFTER_REVISION_SQL = readQuery('anchor/propose-mentions-after-revision');
const KNOWLEDGE_INSERT_NODE_SQL = readQuery('knowledge/insert-node');
const KNOWLEDGE_UPDATE_NODE_SQL = readQuery('knowledge/update-node');
const KNOWLEDGE_INSERT_ALIAS_SQL = readQuery('knowledge/insert-alias');
const KNOWLEDGE_INSERT_RELATION_SQL = readQuery('knowledge/insert-relation');
const KNOWLEDGE_UPDATE_RELATION_SQL = readQuery('knowledge/update-relation');
const KNOWLEDGE_GET_RELATION_VERSION_SQL = readQuery('knowledge/get-relation-version');
const ANCHOR_GET_DOCUMENT_VERSION_SQL = readQuery('anchor/get-document-version');
const ANCHOR_SAVE_MENTION_SQL = readQuery('anchor/save-mention');
const KNOWLEDGE_INSERT_ASSERTION_SQL = readQuery('knowledge/insert-assertion');
const KNOWLEDGE_UPDATE_ASSERTION_SQL = readQuery('knowledge/update-assertion');
const KNOWLEDGE_GET_ASSERTION_VERSION_SQL = readQuery('knowledge/get-assertion-version');
const KNOWLEDGE_LINK_ASSERTION_EVIDENCE_SQL = readQuery('knowledge/link-assertion-evidence');
const CHANGE_SET_CREATE_SQL = readQuery('change-set/create');
const CHANGE_SET_APPROVE_SQL = readQuery('change-set/approve');
const CHANGE_SET_REJECT_SQL = readQuery('change-set/reject');
const DOCUMENT_LIST_DELETE_SUBTREE_SQL = readQuery('document/list-delete-subtree');
const CHANGE_SET_LOCK_SQL = readQuery('change-set/lock');
const CHANGE_SET_APPLY_SQL = readQuery('change-set/apply');
const CHANGE_SET_SAVE_RECEIPT_SQL = readQuery('change-set/save-receipt');
const PROJECT_REVISION_HISTORY_SQL = readQuery('document/project-revision-history');
const KNOWLEDGE_GRAPH_ALIASES_SQL = readQuery('knowledge/graph-aliases');
const KNOWLEDGE_GRAPH_RELATIONS_SQL = readQuery('knowledge/graph-relations');
const KNOWLEDGE_NODE_MENTIONS_SQL = readQuery('knowledge/node-mentions');
const KNOWLEDGE_ANCHOR_REVISIONS_SQL = readQuery('knowledge/anchor-revisions');
const KNOWLEDGE_EVIDENCE_MENTIONS_SQL = readQuery('knowledge/evidence-mentions');
const KNOWLEDGE_EVIDENCE_ASSERTIONS_SQL = readQuery('knowledge/evidence-assertions');

const KNOWLEDGE_PROJECTION_NODE_BATCH_SIZE = 32;
const KNOWLEDGE_PROJECTION_EVIDENCE_BATCH_SIZE = 128;
const KNOWLEDGE_PROJECTION_REVISION_BATCH_SIZE = 32;

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) result.push(values.slice(offset, offset + size));
  return result;
}

function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function encodeCursor(value: unknown): string {
  return asString(value);
}

function assertRevisionPageSize(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('Revision page size must be between 1 and 200');
}

/** Turns the `limit + 1` rows of a revision query into a page and the cursor after it. */
function revisionPage<T>(rows: DbRow[], limit: number, map: (row: DbRow) => T): { revisions: T[]; nextBefore: string | null } {
  const page = rows.slice(0, limit);
  return {
    revisions: page.map(map),
    nextBefore: rows.length > limit && page.length > 0 ? encodeCursor(page[page.length - 1]?.id) : null,
  };
}

function assertLinkableKnowledgeNode(node: KnowledgeNode): void {
  if (node.status === 'retired' || node.deletedAt) throw validationError('A retired Knowledge node cannot receive confirmed links');
}

interface CurrentReadSetEntry {
  actualVersion: number | null;
  actualRevisionId: string | null;
}

/** Each query takes the project and one array per identity column, and returns the 1-based `ordinal` of each row found. */
const versionedRows = (table: string, columns = 'target.version', condition = '') => ({
  columns: 1,
  // biome-ignore lint/plugin/no-inline-postgres-sql: The read-set resource map supplies fixed columns, table and condition.
  statement: `SELECT wanted.ordinal, ${columns} FROM unnest($2::uuid[]) WITH ORDINALITY AS wanted(id, ordinal)
    JOIN ${table} target ON target.project_id = $1 AND target.id = wanted.id${condition} FOR UPDATE OF target`,
});
const linkRows = (table: string, first: string, second: string) => ({
  columns: 2,
  // biome-ignore lint/plugin/no-inline-postgres-sql: The read-set resource map supplies fixed table and identity columns.
  statement: `SELECT wanted.ordinal, 1 AS version FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY AS wanted(first, second, ordinal)
    JOIN ${table} target ON target.project_id = $1 AND target.${first} = wanted.first AND target.${second} = wanted.second
    FOR UPDATE OF target`,
});
const READ_SET_QUERIES: Record<ChangeSetReadSetEntry['resource'], { columns: number; statement: string }> = {
  document: versionedRows('document', 'target.version, target.head_revision_id', ' AND target.deleted_at IS NULL'),
  module_record: {
    columns: 2,
    statement: CHANGE_SET_READ_SET_MODULE_RECORD_SQL,
  },
  knowledge_node: versionedRows('knowledge_node'),
  knowledge_relation: versionedRows('knowledge_relation'),
  evidence_anchor: versionedRows('text_anchor'),
  assertion: versionedRows('assertion'),
  knowledge_alias: versionedRows('knowledge_alias', '1 AS version'),
  mention_link: linkRows('mention_link', 'evidence_id', 'node_id'),
  assertion_evidence: linkRows('assertion_evidence', 'assertion_id', 'evidence_id'),
};

/** The column values that identify a read-set target, or why its id cannot name one. */
function readSetIdentity(entry: ChangeSetReadSetEntry): string[] | PersistenceError {
  if (!Object.hasOwn(READ_SET_QUERIES, entry.resource))
    return validationError(`Unsupported ChangeSet read-set resource: ${String(entry.resource)}`);
  if (entry.resource === 'module_record') {
    let identity: unknown;
    try {
      identity = JSON.parse(entry.id);
    } catch {
      return validationError('Invalid module record identity');
    }
    if (!Array.isArray(identity) || identity.length !== 2 || identity.some(part => typeof part !== 'string'))
      return validationError('Invalid module record identity');
    return identity as string[];
  }
  if (entry.resource !== 'mention_link' && entry.resource !== 'assertion_evidence') return [entry.id];
  const [first, second, ...rest] = entry.id.split(':');
  if (first && second && rest.length === 0) return [first, second];
  return validationError(
    entry.resource === 'mention_link'
      ? 'Mention-link read-set ids must be evidenceId:nodeId'
      : 'Assertion-evidence read-set ids must be assertionId:evidenceId',
  );
}

/** Rejects a malformed creation before any state is read. */
function hierarchyCreateTarget(command: CreateDocumentCommand, hierarchy: HierarchyDocumentCreate) {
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
  return { projectId, documentId, logicalId, volume, chapter, parentId, paths };
}

type HierarchyCreateTarget = ReturnType<typeof hierarchyCreateTarget>;
type HierarchyScope = { documents: readonly Document[]; mappingRows: readonly ModuleRecord[] };

/** Stored ids use this exact form; no other text can name a document or be cast to its column type. */
function isDocumentId(value: unknown): value is DocumentId {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
}

export class PostgresTransaction implements PersistenceTransaction {
  private readonly pendingProjectVersions = new Set<ProjectId>();
  private readonly finalizedProjectVersions = new Set<ProjectId>();

  constructor(
    private readonly client: PoolClient,
    private readonly readOnly: boolean,
    private readonly ownerActorId?: string,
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
    await this.query(PROJECT_FINALIZE_VERSIONS_SQL, [projects]);
  }

  async *scanOpenWorkExport<K extends keyof OpenWorkExportRows>(
    projectId: ProjectId,
    section: K,
    maximumRowBytes: number | null,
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
        map: row => mapModuleRecord(row),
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
    const pageBytes = Math.min(maximumRowBytes ?? Infinity, 2 * 1024 * 1024);
    while (true) {
      const { rows } = await this.query(
        // biome-ignore lint/plugin/no-inline-postgres-sql: Export sections select closed internal source and cursor definitions.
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
           CASE WHEN $2::int IS NULL OR row_bytes <= $2 THEN to_jsonb(budget) - 'ordinal' - 'row_bytes' - 'page_bytes' END AS payload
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

  async listProjectAudit(projectId: ProjectId, limit: number, cursor?: import('@codexia/persistence-contracts').ProjectAuditCursor) {
    return listProjectAudit(this.client, projectId, limit, cursor);
  }

  async recordProjectAudit(command: RecordProjectAuditCommand): Promise<void> {
    this.ensureWritable();
    await this.query(PROJECT_RECORD_AUDIT_SQL, [
      command.projectId,
      randomUUID(),
      command.actorId,
      command.operation,
      toJson(command.targets),
      command.beforeVersion,
      command.afterVersion,
    ]);
  }

  async getProject(projectId: ProjectId): Promise<Project | undefined> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(projectId)) return undefined;
    const result = await this.query(PROJECT_GET_SQL, [projectId]);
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
    const result = await this.query(PROJECT_LIST_PAGE_SQL, [limit, after?.updatedAt ?? null, after?.id ?? null, ids ?? null]);
    return result.rows.map(mapProject);
  }

  async getDocument(projectId: ProjectId, documentId: DocumentId): Promise<Document | undefined> {
    const result = await this.query(DOCUMENT_GET_SQL, [projectId, documentId]);
    return result.rows[0] ? mapDocument(result.rows[0]) : undefined;
  }

  async listDocuments(projectId: ProjectId, parentId?: DocumentId | null, limit = 500): Promise<readonly Document[]> {
    // One past the active document limit, so that callers can detect an overflow.
    const maximum = MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1;
    if (!Number.isInteger(limit) || limit < 1 || limit > maximum)
      throw validationError(`Document page size must be between 1 and ${maximum}`);
    const result =
      parentId === undefined
        ? await this.query(DOCUMENT_LIST_ALL_SQL, [projectId, limit])
        : await this.query(DOCUMENT_LIST_CHILDREN_SQL, [projectId, parentId, limit]);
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
        ? await this.query(DOCUMENT_GET_REVISION_SQL, [projectId, documentId, revisionId])
        : await this.query(DOCUMENT_GET_REVISION_THROUGH_HEAD_SQL, [projectId, documentId, revisionId, throughHead]);
    return result.rows[0] ? mapRevision(result.rows[0]) : undefined;
  }

  private async selectDocumentHeadRevisions(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
    projection: 'body' | 'hash' | 'bytes' | { containing: string },
  ) {
    if (heads.length === 0) return [];
    const containing = typeof projection === 'object';
    // "C" compares bytes, so the test is an exact substring of the stored text whatever the database collation.
    const fields = containing
      ? 'revision.sha256, CASE WHEN strpos(revision.markdown COLLATE "C", $4) > 0 THEN revision.markdown END AS markdown'
      : projection === 'body'
        ? 'revision.project_id, revision.document_id, revision.id, revision.parent_revision_id, revision.markdown, revision.sha256, revision.author_id, revision.created_at'
        : 'revision.sha256';
    const selection =
      projection === 'bytes'
        ? 'CASE WHEN count(revision.id) = count(*) THEN sum(octet_length(revision.markdown)) END AS markdown_bytes'
        : `requested.document_id AS requested_document_id, requested.revision_id AS requested_revision_id, ${fields}`;
    const result = await this.query(
      // biome-ignore lint/plugin/no-inline-postgres-sql: The body/hash/byte/match projection selects fixed internal columns and ordering.
      `SELECT ${selection}
       FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY
         AS requested(document_id, revision_id, request_order)
       LEFT JOIN document_revision AS revision
         ON revision.project_id = $1 AND revision.document_id = requested.document_id AND revision.id = requested.revision_id
       ${projection === 'bytes' ? '' : 'ORDER BY requested.request_order'}`,
      [projectId, heads.map(head => head.documentId), heads.map(head => head.revisionId), ...(containing ? [projection.containing] : [])],
    );
    return result.rows;
  }

  async getDocumentHeadRevisions(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
  ): Promise<readonly DocumentHeadRevisionLookup[]> {
    return (await this.selectDocumentHeadRevisions(projectId, heads, 'body')).map(row => ({
      documentId: asString(row.requested_document_id) as DocumentId,
      revisionId: asString(row.requested_revision_id) as RevisionId,
      revision: row.id === null ? null : mapRevision(row),
    }));
  }

  async getDocumentHeadMarkdownBytes(projectId: ProjectId, heads: readonly DocumentRevisionKey[]): Promise<number | null> {
    if (heads.length === 0) return 0;
    const [row] = await this.selectDocumentHeadRevisions(projectId, heads, 'bytes');
    return row?.markdown_bytes == null ? null : asNumber(row.markdown_bytes);
  }

  async getDocumentHeadRevisionHashes(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
  ): Promise<readonly DocumentHeadRevisionHash[]> {
    return (await this.selectDocumentHeadRevisions(projectId, heads, 'hash')).map(row => ({
      documentId: asString(row.requested_document_id) as DocumentId,
      revisionId: asString(row.requested_revision_id) as RevisionId,
      sha256: row.sha256 === null ? null : asString(row.sha256).trim(),
    }));
  }

  async getDocumentHeadRevisionsContaining(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
    text: string,
  ): Promise<readonly DocumentHeadRevisionText[]> {
    return (await this.selectDocumentHeadRevisions(projectId, heads, { containing: text })).map(row => ({
      documentId: asString(row.requested_document_id) as DocumentId,
      revisionId: asString(row.requested_revision_id) as RevisionId,
      sha256: row.sha256 === null ? null : asString(row.sha256).trim(),
      markdown: row.markdown === null ? null : asString(row.markdown),
    }));
  }

  async listRevisions(projectId: ProjectId, documentId: DocumentId, limit: number, before?: string): Promise<DocumentRevisionSummaryPage> {
    assertRevisionPageSize(limit);
    const result = await this.query(DOCUMENT_LIST_REVISIONS_SQL, [projectId, documentId, before ?? null, limit + 1]);
    return revisionPage(result.rows, limit, row => {
      const { markdown, ...revision } = mapRevision(row);
      return { ...revision, preview: markdown };
    });
  }

  async listRevisionsThroughHead(
    projectId: ProjectId,
    documentId: DocumentId,
    limit: number,
    throughHead: RevisionId,
    before?: string,
  ): Promise<DocumentRevisionPage> {
    assertRevisionPageSize(limit);
    // Page over the walk's own keys so that only the returned revisions are joined back to their rows.
    const result = await this.query(DOCUMENT_LIST_REVISIONS_THROUGH_HEAD_SQL, [
      projectId,
      documentId,
      before ?? null,
      limit + 1,
      throughHead,
    ]);
    return revisionPage(result.rows, limit, mapRevision);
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
    const result = await this.query<{ id: string; document_id: string; created_at: Date }>(PROJECT_REVISION_HISTORY_SQL, [
      projectId,
      heads.map(head => head.documentId),
      heads.map(head => head.revisionId),
      limit,
    ]);
    return result.rows.map(row => ({
      id: asString(row.id) as RevisionId,
      documentId: asString(row.document_id) as DocumentId,
      createdAt: asString(row.created_at),
    }));
  }

  async getKnowledgeNode(projectId: ProjectId, nodeId: KnowledgeNodeId): Promise<KnowledgeNode | undefined> {
    const result = await this.query(KNOWLEDGE_GET_NODE_SQL, [projectId, nodeId]);
    return result.rows[0] ? mapKnowledgeNode(result.rows[0]) : undefined;
  }

  async listKnowledgeNodes(projectId: ProjectId, limit = 100): Promise<readonly KnowledgeNode[]> {
    const result = await this.query(KNOWLEDGE_LIST_NODES_SQL, [projectId, limit]);
    return result.rows.map(mapKnowledgeNode);
  }

  async searchKnowledgeNodes(projectId: ProjectId, search: KnowledgeNodeSearch): Promise<readonly KnowledgeNode[]> {
    if (!Number.isInteger(search.limit) || search.limit < 1 || search.limit > 101)
      throw validationError('Knowledge search page size must be between 1 and 101');
    const result = await this.query(KNOWLEDGE_SEARCH_NODES_SQL, [
      projectId,
      search.query ?? null,
      search.type ?? null,
      search.status ?? null,
      search.after?.name ?? null,
      search.after?.id ?? null,
      search.limit,
    ]);
    return result.rows.map(mapKnowledgeNode);
  }

  async listAllKnowledgeNodes(projectId: ProjectId, limit = 1000): Promise<readonly KnowledgeNode[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Archive knowledge page size must be between 1 and 1000');
    const result = await this.query(KNOWLEDGE_LIST_ALL_NODES_SQL, [projectId, limit]);
    return result.rows.map(mapKnowledgeNode);
  }

  async listAssertions(projectId: ProjectId, limit = 1000): Promise<readonly Assertion[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Archive assertion page size must be between 1 and 1000');
    const result = await this.query(KNOWLEDGE_LIST_ASSERTIONS_SQL, [projectId, limit]);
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
    const result = await this.query(KNOWLEDGE_LIST_ASSERTIONS_REFERENCING_NODE_SQL, [projectId, nodeId, limit, afterId ?? null]);
    return result.rows.map(mapAssertion);
  }

  async listKnowledgeAliases(projectId: ProjectId, nodeId: KnowledgeNodeId, limit = 500): Promise<readonly KnowledgeAlias[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Knowledge alias page size must be between 1 and 1000');
    const result = await this.query(KNOWLEDGE_LIST_ALIASES_SQL, [projectId, nodeId, limit]);
    return result.rows.map(mapKnowledgeAlias);
  }

  async listKnowledgeRelations(projectId: ProjectId, nodeId: KnowledgeNodeId, limit = 500): Promise<readonly KnowledgeRelation[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Knowledge relation page size must be between 1 and 1000');
    const result = await this.query(KNOWLEDGE_LIST_RELATIONS_SQL, [projectId, nodeId, limit]);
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
      const aliasRows = await this.query(KNOWLEDGE_GRAPH_ALIASES_SQL, [projectId, nodeChunk, limits.aliasesPerNode]);
      for (const row of aliasRows.rows) {
        aliases.push({ nodeId: asString(row.parent_node_id) as KnowledgeNodeId, alias: mapKnowledgeAlias(row) });
      }

      const relationRows = await this.query(KNOWLEDGE_GRAPH_RELATIONS_SQL, [projectId, nodeChunk, limits.relationsPerNode]);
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
      const mentionRows = await this.query(KNOWLEDGE_NODE_MENTIONS_SQL, [projectId, nodeChunk, limits.mentionsPerNode]);
      mentions.push(...mentionRows.rows.map(mapMentionLink));
    }

    const evidenceIds = [...new Set(mentions.map(mention => mention.evidenceId))];
    const anchors: EvidenceAnchor[] = [];
    for (const evidenceChunk of chunks(evidenceIds, KNOWLEDGE_PROJECTION_EVIDENCE_BATCH_SIZE)) {
      const anchorRows = await this.query(ANCHOR_GET_BATCH_SQL, [projectId, evidenceChunk]);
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
      const revisionRows = await this.query(KNOWLEDGE_ANCHOR_REVISIONS_SQL, [
        projectId,
        revisionChunk.map(pair => pair.documentId),
        revisionChunk.map(pair => pair.revisionId),
      ]);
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
      const assertionRows = await this.query(KNOWLEDGE_GET_ASSERTIONS_BATCH_SQL, [projectId, assertionChunk]);
      assertions.push(...assertionRows.rows.map(mapAssertion));
    }

    return { aliases, relations, mentions, anchors, revisions, assertionEvidence, assertions };
  }

  async getEvidenceAnchor(projectId: ProjectId, evidenceId: EvidenceId): Promise<EvidenceAnchor | undefined> {
    const result = await this.query(ANCHOR_GET_SQL, [projectId, evidenceId]);
    return result.rows[0] ? mapEvidenceAnchor(result.rows[0]) : undefined;
  }

  async listEvidenceDocumentIds(projectId: ProjectId, limit = 1000): Promise<readonly DocumentId[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Evidence document page size must be between 1 and 1000');
    const result = await this.query(ANCHOR_LIST_DOCUMENT_IDS_SQL, [projectId, limit]);
    return result.rows.map(row => asString(row.document_id) as DocumentId);
  }

  async listDocumentEvidence(
    projectId: ProjectId,
    documentId: DocumentId,
    revisionId?: RevisionId,
    limit = 200,
  ): Promise<readonly EvidenceAnchor[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw validationError('Evidence page size must be between 1 and 500');
    const result = await this.query(ANCHOR_LIST_DOCUMENT_EVIDENCE_SQL, [projectId, documentId, revisionId ?? null, limit]);
    return result.rows.map(mapEvidenceAnchor);
  }

  async listEvidenceHistory(projectId: ProjectId, evidenceId: EvidenceId, limit = 500): Promise<readonly EvidenceAnchorHistory[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Evidence history page size must be between 1 and 1000');
    const result = await this.query(ANCHOR_LIST_HISTORY_SQL, [projectId, evidenceId, limit]);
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
    const result = await this.query(ANCHOR_GET_MENTION_SQL, [projectId, evidenceId, nodeId]);
    return result.rows[0] ? mapMentionLink(result.rows[0]) : undefined;
  }

  async listMentionLinks(projectId: ProjectId, evidenceId: EvidenceId, limit = 500): Promise<readonly MentionLink[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Evidence mention page size must be between 1 and 1000');
    const result = await this.query(ANCHOR_LIST_MENTIONS_SQL, [projectId, evidenceId, limit]);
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
      const mentions = await this.query(KNOWLEDGE_EVIDENCE_MENTIONS_SQL, [projectId, evidenceChunk, mentionsPerAnchor]);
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
    const result = await this.query(KNOWLEDGE_EVIDENCE_ASSERTIONS_SQL, [projectId, evidenceIds, limit]);
    return result.rows.map(mapAssertionEvidence);
  }

  async listNodeMentions(projectId: ProjectId, nodeId: KnowledgeNodeId, limit = 200): Promise<readonly MentionLink[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw validationError('Mention page size must be between 1 and 500');
    const result = await this.query(KNOWLEDGE_LIST_NODE_MENTIONS_SQL, [projectId, nodeId, limit]);
    return result.rows.map(mapMentionLink);
  }

  async getAssertion(projectId: ProjectId, assertionId: AssertionId): Promise<Assertion | undefined> {
    const result = await this.query(KNOWLEDGE_GET_ASSERTION_SQL, [projectId, assertionId]);
    return result.rows[0] ? mapAssertion(result.rows[0]) : undefined;
  }

  async listAssertionEvidence(projectId: ProjectId, assertionId: AssertionId, limit = 500): Promise<readonly AssertionEvidence[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw validationError('Assertion evidence page size must be between 1 and 1000');
    const result = await this.query(KNOWLEDGE_LIST_ASSERTION_EVIDENCE_SQL, [projectId, assertionId, limit]);
    return result.rows.map(mapAssertionEvidence);
  }

  async listEvidenceAssertions(projectId: ProjectId, evidenceId: EvidenceId, limit = 100): Promise<readonly AssertionEvidence[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw validationError('Assertion evidence page size must be between 1 and 200');
    const result = await this.query(KNOWLEDGE_LIST_EVIDENCE_ASSERTIONS_SQL, [projectId, evidenceId, limit]);
    return result.rows.map(mapAssertionEvidence);
  }

  async getChangeSet(projectId: ProjectId, changeSetId: ChangeSetId): Promise<ChangeSet | undefined> {
    const result = await this.query(CHANGE_SET_GET_SQL, [projectId, changeSetId]);
    return result.rows[0] ? mapChangeSet(result.rows[0]) : undefined;
  }

  private async changeSetRowByIdempotencyKey(projectId: ProjectId, key: IdempotencyKey): Promise<DbRow | undefined> {
    const result = await this.query(CHANGE_SET_GET_BY_IDEMPOTENCY_KEY_SQL, [projectId, key]);
    return result.rows[0];
  }

  async getChangeSetByIdempotencyKey(projectId: ProjectId, key: IdempotencyKey): Promise<ChangeSet | undefined> {
    const row = await this.changeSetRowByIdempotencyKey(projectId, key);
    return row ? mapChangeSet(row) : undefined;
  }

  async listChangeSets(
    projectId: ProjectId,
    limit = 50,
    { excludeSources = [], offset = 0 }: { excludeSources?: readonly string[]; offset?: number } = {},
  ): Promise<readonly ChangeSet[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('ChangeSet page size must be between 1 and 200');
    if (!Number.isSafeInteger(offset) || offset < 0) throw validationError('ChangeSet page offset must be a non-negative integer');
    const result = await this.query(CHANGE_SET_LIST_SQL, [projectId, excludeSources, limit, offset]);
    return result.rows.map(mapChangeSet);
  }

  async getChangeSetReceipt(projectId: ProjectId, changeSetId: ChangeSetId): Promise<ChangeSetApplicationResult | undefined> {
    const result = await this.query(CHANGE_SET_GET_RECEIPT_SQL, [projectId, changeSetId]);
    const row = result.rows[0];
    if (row?.status !== 'applied') return undefined;
    const stored = asJsonObject(row.application_result) as unknown as Omit<ChangeSetApplicationResult, 'replayed'>;
    return { ...stored, replayed: false };
  }

  async createProject(command: CreateProjectCommand): Promise<Project> {
    this.ensureWritable();
    assertNonEmpty(command.title, 'Project title');
    const id = command.id ?? (randomUUID() as ProjectId);
    const result = await this.query(PROJECT_CREATE_SQL, [id, command.title, toJson(command.settings ?? {})]);
    const project = mapProject(firstRow(result));
    if (command.memberUserId !== undefined) {
      // The grant fails with the project if the user is no longer an active member permitted to create.
      const granted = await this.query(PROJECT_GRANT_OWNER_MEMBERSHIP_SQL, [project.id, command.memberUserId]);
      if (granted.rowCount !== 1) throw new PersistenceError('validation', 'Project creation is not permitted for this user');
    }
    if (this.ownerActorId)
      await this.recordProjectAudit({
        projectId: project.id,
        actorId: this.ownerActorId,
        operation: 'project.create',
        targets: [{ resource: 'project', id: project.id }],
        beforeVersion: null,
        afterVersion: project.version,
      });
    return project;
  }

  async updateProject(command: UpdateProjectCommand): Promise<Project> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    if (command.title !== undefined) assertNonEmpty(command.title, 'Project title');
    const result = await this.query(PROJECT_UPDATE_SQL, [
      command.projectId,
      command.expectedVersion,
      command.title ?? null,
      command.settings === undefined ? null : toJson(command.settings),
    ]);
    if (!result.rows[0])
      throw conflict('project', command.projectId, command.expectedVersion, (await this.getProject(command.projectId))?.version ?? null);
    this.markChanged(command.projectId);
    const project = mapProject(result.rows[0]);
    return this.finalizedProjectVersions.has(command.projectId) ? project : { ...project, version: project.version + 1 };
  }

  async assertProjectVersion(projectId: ProjectId, expectedVersion?: number): Promise<void> {
    this.ensureWritable();
    const result = await this.query(PROJECT_LOCK_VERSION_SQL, [projectId]);
    if (!result.rows[0]) throw notFound('project', projectId);
    const actual = asNumber(result.rows[0].version);
    if (expectedVersion !== undefined && actual !== expectedVersion) throw conflict('project', projectId, expectedVersion, actual);
  }

  private async lockProject(projectId: ProjectId): Promise<void> {
    const result = await this.query(PROJECT_LOCK_SQL, [projectId]);
    if (!result.rows[0]) throw notFound('project', projectId);
  }

  async updateDocument(command: UpdateDocumentCommand): Promise<UpdatedDocument> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    if (command.title !== undefined) assertNonEmpty(command.title, 'Document title');
    if (command.position !== undefined) {
      if (!Number.isInteger(command.position) || command.position < 1)
        throw validationError('Document position must be a positive integer');
      if (command.orderKey !== undefined) throw validationError('Document position and order key cannot be combined');
    }
    if (command.parentId !== undefined && command.parentId !== null) {
      if (!(await this.getDocument(command.projectId, command.parentId))) throw notFound('parent document', command.parentId);
      const cycle = await this.query(DOCUMENT_CHECK_PARENT_CYCLE_SQL, [command.projectId, command.parentId, command.documentId]);
      if (cycle.rows.length) throw validationError('Document hierarchy cannot contain a cycle');
    }
    const result = await this.query(DOCUMENT_UPDATE_SQL, [
      command.projectId,
      command.documentId,
      command.expectedVersion,
      command.parentId !== undefined,
      command.parentId ?? null,
      command.title ?? null,
      command.orderKey ?? null,
    ]);
    if (!result.rows[0]) {
      const current = await this.getDocument(command.projectId, command.documentId);
      if (!current) throw notFound('document', command.documentId);
      throw conflict('document', command.documentId, command.expectedVersion, current.version);
    }
    this.markChanged(command.projectId);
    const updated = mapDocument(result.rows[0]);
    if (command.position === undefined) return updated;
    const { advanced } = await this.renumberSiblings(command.projectId, updated.parentId, {
      documentId: updated.id,
      position: command.position,
    });
    return { ...((await this.getDocument(command.projectId, updated.id)) ?? updated), renumbered: advanced };
  }

  /**
   * Give active siblings fixed-width keys in their canonical (order_key, id) order, optionally moving one to a
   * 1-based position. Returns the last key and the documents whose version advanced. A moved document keeps the version
   * its own update already advanced, so it is not among them.
   */
  private async renumberSiblings(
    projectId: ProjectId,
    parentId: DocumentId | null,
    move?: { documentId: DocumentId; position: number },
  ): Promise<{ lastKey: string; advanced: NonNullable<UpdatedDocument['renumbered']> }> {
    const siblings = await this.query(DOCUMENT_LIST_SIBLING_IDS_SQL, [projectId, parentId]);
    const ids = siblings.rows.map(row => asString(row.id));
    if (move) {
      ids.splice(ids.indexOf(move.documentId), 1);
      ids.splice(move.position - 1, 0, move.documentId);
    }
    const written = await this.query(DOCUMENT_RENUMBER_SIBLINGS_SQL, [
      projectId,
      ids,
      ids.map((_, index) => orderKeyAt(index + 1)),
      move?.documentId ?? null,
    ]);
    this.markChanged(projectId);
    return {
      lastKey: orderKeyAt(ids.length),
      advanced: written.rows
        .map(row => ({ id: asString(row.id) as DocumentId, version: asNumber(row.version) }))
        .filter(row => row.id !== move?.documentId),
    };
  }

  async deleteDocument(command: DeleteDocumentCommand): Promise<Document> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    const children = await this.query(DOCUMENT_HAS_CHILDREN_SQL, [command.projectId, command.documentId]);
    if (children.rows.length) throw validationError('Delete child documents before their parent');
    const result = await this.query(DOCUMENT_DELETE_SQL, [command.projectId, command.documentId, command.expectedVersion]);
    if (!result.rows[0]) {
      const current = await this.getDocument(command.projectId, command.documentId);
      if (!current) throw notFound('document', command.documentId);
      throw conflict('document', command.documentId, command.expectedVersion, current.version);
    }
    this.markChanged(command.projectId);
    return mapDocument(result.rows[0]);
  }

  async getModuleRecord(projectId: ProjectId, moduleId: string, key: string): Promise<ModuleRecord | undefined> {
    const result = await this.query(MODULE_GET_RECORD_SQL, [projectId, moduleId, key]);
    return result.rows[0] ? mapModuleRecord(result.rows[0]) : undefined;
  }

  async getModuleRecords(projectId: ProjectId, moduleId: string, keys: readonly string[]): Promise<readonly ModuleRecord[]> {
    if (!keys.length) return [];
    const result = await this.query(MODULE_GET_RECORDS_SQL, [projectId, moduleId, keys]);
    return result.rows.map(row => mapModuleRecord(row));
  }

  async listModuleRecords(projectId: ProjectId, moduleId?: string): Promise<readonly ModuleRecord[]> {
    const result = await this.query(MODULE_LIST_RECORDS_SQL, [projectId, moduleId ?? null]);
    return result.rows.map(row => mapModuleRecord(row));
  }

  async listProposalApplicationCandidates(projectId: ProjectId, moduleId: string, operationId: string): Promise<readonly ModuleRecord[]> {
    // Pass malformed non-array values through to Core so narrowing the SQL result cannot hide them.
    const result = await this.query(REVIEW_LIST_APPLICATION_CANDIDATES_SQL, [projectId, moduleId, operationId]);
    return result.rows.map(row => mapModuleRecord(row));
  }

  async listReviewReferences(
    projectId: ProjectId,
    moduleId: string,
    limit: number,
    privateVisible: boolean,
    after?: ReviewReference,
  ): Promise<readonly ReviewReference[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 201) throw validationError('Invalid review page size');
    // Use a microsecond timestamp for the keyset. A JavaScript Date would round away the page boundary.
    const page = await this.query(REVIEW_LIST_REFERENCES_SQL, [
      projectId,
      moduleId,
      privateVisible,
      PRIVATE_PUBLISHING_PATHS,
      PUBLISHING_CHANGESET_SOURCE,
      after?.createdAt ?? null,
      after?.kind ?? null,
      after?.id ?? null,
      limit,
    ]);
    return page.rows.map(row => ({
      kind: asString(row.kind) as ReviewReference['kind'],
      id: asString(row.id),
      createdAt: asString(row.created_at),
    }));
  }

  async listPortableModuleRecords(
    projectId: ProjectId,
    authorityModuleReadLimit: number,
  ): Promise<{ records: AsyncIterable<ModuleRecord>; omittedAuthorityModules: readonly string[] }> {
    const omitted = await this.query(MODULE_LIST_PORTABLE_MODULES_SQL, [projectId, authorityModuleReadLimit]);
    return {
      // The JSON limit applies to retained output, not the stored row including metadata or excluded records.
      records: this.scanOpenWorkExport(projectId, 'moduleRecords', null),
      omittedAuthorityModules: omitted.rows.map(row => asString(row.module_id)),
    };
  }

  /** Verify a saved vocabulary source against the immutable revision, under the project lock.
   * An already saved source can outlive a document, but a new record must not be attached to a deleted document.
   */
  private async assertVocabularySource(command: SaveModuleRecordCommand, currentOnly = false): Promise<void> {
    if (command.moduleId !== VOCABULARY_MODULE) return;
    const parsed = vocabularyRecord.safeParse(command.value);
    if (!parsed.success) throw validationError('Vocabulary record does not match its canonical format');
    if ('removed' in parsed.data || !parsed.data.source || parsed.data.source.excluded) return;
    const source = parsed.data.source;
    const document = await this.getDocument(command.projectId, source.documentId as DocumentId);
    if (!document || !isHierarchyKind(document.kind)) throw validationError('Vocabulary source document is unavailable');
    const revision = await this.getRevision(command.projectId, document.id, source.revisionId as RevisionId);
    if (!revision || (currentOnly && document.headRevisionId !== revision.id))
      throw validationError('Vocabulary source revision is unavailable');
    if (bodyDigest(evidenceQuote(revision.markdown, source.fromUtf16, source.toUtf16)) !== source.quoteSha256)
      throw validationError('Vocabulary source quote does not match its revision');
  }

  async saveModuleRecord(command: SaveModuleRecordCommand): Promise<ModuleRecord> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.moduleId, 'Module id');
    assertNonEmpty(command.key, 'Module record key');
    await this.assertVocabularySource(command);
    const result =
      command.expectedVersion === null
        ? await this.query(MODULE_INSERT_RECORD_SQL, [command.projectId, command.moduleId, command.key, toJson(command.value)])
        : await this.query(MODULE_UPDATE_RECORD_SQL, [
            command.projectId,
            command.moduleId,
            command.key,
            toJson(command.value),
            command.expectedVersion,
          ]);
    if (!result.rows[0])
      throw conflict(
        'module_record',
        JSON.stringify([command.moduleId, command.key]),
        command.expectedVersion,
        (await this.getModuleRecord(command.projectId, command.moduleId, command.key))?.version ?? null,
      );
    if (!command.moduleId.startsWith('core.authority.')) this.markChanged(command.projectId);
    return mapModuleRecord(result.rows[0]);
  }

  /** Serialize same-project retries before checking the durable idempotency receipt. */
  private async lockIdempotencyKey(projectId: ProjectId, key: IdempotencyKey): Promise<void> {
    await this.query(DOCUMENT_LOCK_IDEMPOTENCY_KEY_SQL, [JSON.stringify([projectId, key])]);
  }

  private async existingIdempotentWrite(
    projectId: ProjectId,
    idempotencyKey: IdempotencyKey,
    requestSha256: string,
  ): Promise<DocumentWriteResult | undefined> {
    const result = await this.query(DOCUMENT_GET_IDEMPOTENT_WRITE_SQL, [projectId, idempotencyKey]);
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
      ...(row.after_project_version === null || row.after_project_version === undefined
        ? {}
        : { projectVersion: asNumber(row.after_project_version) }),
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
    const result = await this.query(DOCUMENT_INSERT_REVISION_SQL, [
      command.projectId,
      command.documentId,
      id,
      command.parentRevisionId,
      command.markdown,
      bodyDigest(command.markdown),
      command.authorId,
    ]);
    return mapRevision(firstRow(result));
  }

  private async updateDocumentHead(
    projectId: ProjectId,
    documentId: DocumentId,
    expectedHead: RevisionId | null,
    revisionId: RevisionId,
  ): Promise<Document> {
    const result = await this.query(DOCUMENT_UPDATE_HEAD_SQL, [projectId, documentId, expectedHead, revisionId]);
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
  }): Promise<number> {
    const project = await this.getProject(command.projectId);
    if (!project) throw notFound('project', command.projectId);
    const beforeVersion = project.version - (this.finalizedProjectVersions.has(command.projectId) ? 1 : 0);
    const afterVersion = beforeVersion + 1;
    const auditProject = this.ownerActorId ? await this.getProject(command.projectId) : undefined;
    if (this.ownerActorId && !auditProject) throw notFound('project', command.projectId);
    await this.query(DOCUMENT_RECORD_OPERATION_SQL, [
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
      this.ownerActorId ?? null,
      beforeVersion,
      afterVersion,
    ]);
    return afterVersion;
  }

  async appendOrderKey(previousKey: string | null): Promise<string | undefined> {
    const key = nextOrderKey(previousKey === null ? [] : [previousKey]);
    if (key.length > ORDER_KEY_MAX_LENGTH) return undefined;
    if (previousKey !== null) {
      const comparison = await this.query(DOCUMENT_COMPARE_ORDER_KEYS_SQL, [key, previousKey]);
      if (comparison.rows[0]?.advances !== true) throw validationError('Append order is incompatible with the PostgreSQL collation');
    }
    return key;
  }

  async createDocument(command: CreateDocumentCommand): Promise<DocumentWriteResult> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.idempotencyKey, 'Idempotency key');
    assertNonEmpty(command.authorId, 'Author id');
    assertNonEmpty(command.title, 'Document title');
    assertNonEmpty(command.kind, 'Document kind');
    // PostgreSQL would silently store U+FFFD for a lone surrogate; a body save rejects it as well.
    if (/\p{Surrogate}/u.test(command.markdown)) throw validationError('Document markdown must be well-formed Unicode');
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

    const activeDocuments = asNumber(firstRow(await this.query(DOCUMENT_COUNT_ACTIVE_SQL, [command.projectId])).active_count);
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
      const lastSibling = await this.query(DOCUMENT_GET_LAST_ORDER_KEY_SQL, [command.projectId, parentId]);
      const previousKey = lastSibling.rows[0] ? asString(lastSibling.rows[0].order_key) : null;
      // An appended key must stay portable; compact the siblings without changing their order.
      const appended =
        (await this.appendOrderKey(previousKey)) ??
        (await this.appendOrderKey((await this.renumberSiblings(command.projectId, parentId)).lastKey));
      if (appended === undefined) throw validationError('Compacted sibling order exceeds the portable bound');
      orderKey = appended;
    }
    await this.query(DOCUMENT_CREATE_SQL, [command.projectId, documentId, parentId, command.kind, command.title, orderKey]);
    const revision = await this.insertRevision({
      projectId: command.projectId,
      documentId,
      parentRevisionId: null,
      markdown: command.markdown,
      authorId: command.authorId,
    });
    const document = await this.updateDocumentHead(command.projectId, documentId, null, revision.id);
    const projectVersion = await this.recordDocumentOperation({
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
    return { document, revision, projectVersion, replayed: false };
  }

  private async lockedHead(projectId: ProjectId, documentId: DocumentId): Promise<Document> {
    const result = await this.query(DOCUMENT_LOCK_HEAD_SQL, [projectId, documentId]);
    if (!result.rows[0]) throw notFound('document', documentId);
    return mapDocument(result.rows[0]);
  }

  /** Append history from an anchor write's returned rows in the same SQL statement. */
  private writeAnchorPositions(mode: 'insert' | 'update', values: readonly unknown[]) {
    const statement =
      mode === 'insert'
        ? // biome-ignore lint/plugin/no-inline-postgres-sql: Fixed insert arm of the shared atomic anchor/history CTE.
          `INSERT INTO text_anchor(project_id, id, document_id, current_revision_id, from_utf16, to_utf16, quote_sha256, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *, true AS records_history`
        : // biome-ignore lint/plugin/no-inline-postgres-sql: Fixed update arm of the shared atomic anchor/history CTE.
          `UPDATE text_anchor AS anchor SET current_revision_id = $3, from_utf16 = next.from_utf16, to_utf16 = next.to_utf16,
           quote_sha256 = next.quote_sha256, status = next.status, version = anchor.version + 1, updated_at = clock_timestamp()
         FROM unnest($4::uuid[], $5::integer[], $6::integer[], $7::text[], $8::text[], $9::integer[], $10::boolean[])
           AS next(id, from_utf16, to_utf16, quote_sha256, status, expected_version, records_history)
         WHERE anchor.project_id = $1 AND anchor.document_id = $2 AND anchor.id = next.id AND anchor.version = next.expected_version
         RETURNING anchor.*, next.records_history`;
    return this.query(
      // biome-ignore lint/plugin/no-inline-postgres-sql: Inserts or updates anchor rows and appends history in one statement.
      `WITH advanced AS (${statement}), history AS (
         INSERT INTO anchor_history(project_id, evidence_id, document_id, version, revision_id, from_utf16, to_utf16, status)
         SELECT project_id, id, document_id, version, current_revision_id, from_utf16, to_utf16, status FROM advanced WHERE records_history
       ) SELECT * FROM advanced`,
      values,
    );
  }

  /** Update existing positions and append history from the same rows, including a one-anchor explicit save. */
  private async updateAnchorPositions(
    projectId: ProjectId,
    documentId: DocumentId,
    revisionId: RevisionId,
    positions: readonly (Pick<EvidenceAnchor, 'id' | 'fromUtf16' | 'toUtf16' | 'quoteSha256' | 'status'> & {
      expectedVersion: number;
      recordsHistory: boolean;
    })[],
  ) {
    return this.writeAnchorPositions('update', [
      projectId,
      documentId,
      revisionId,
      positions.map(anchor => anchor.id),
      positions.map(anchor => anchor.fromUtf16),
      positions.map(anchor => anchor.toUtf16),
      positions.map(anchor => anchor.quoteSha256),
      positions.map(anchor => anchor.status),
      positions.map(anchor => anchor.expectedVersion),
      positions.map(anchor => anchor.recordsHistory),
    ]);
  }

  private async advanceEvidenceAnchors(
    projectId: ProjectId,
    documentId: DocumentId,
    base: Pick<DocumentRevision, 'id' | 'markdown'>,
    nextRevisionId: RevisionId,
    nextMarkdown: string,
    changes: readonly TextChange[],
  ): Promise<void> {
    const result = await this.query(ANCHOR_LOCK_CURRENT_REVISION_SQL, [projectId, documentId, base.id]);
    if (result.rows.length === 0) return;
    const edits = narrowTextChanges(base.markdown, changes);
    const advanced = result.rows.map(row => ({
      ...advanceTextAnchor(mapEvidenceAnchor(row), edits, nextMarkdown),
      expectedVersion: asNumber(row.version),
    }));
    // The preceding SELECT locks the entire batch. The shared writer retains one statement for the whole batch.
    const updated = await this.updateAnchorPositions(projectId, documentId, nextRevisionId, advanced);
    if (updated.rows.length !== advanced.length) throw new Error('Locked evidence anchor batch changed during revision update');
    const unconfirmed = advanced.filter(anchor => anchor.revokesMentions).map(anchor => anchor.id);
    if (unconfirmed.length === 0) return;
    await this.query(ANCHOR_PROPOSE_MENTIONS_AFTER_REVISION_SQL, [projectId, unconfirmed]);
  }

  /** Finalize a change to an existing head, including anchor advancement and its durable operation receipt. */
  private async commitDocumentRevision(
    command: Pick<SaveDocumentCommand, 'projectId' | 'documentId' | 'authorId' | 'idempotencyKey'>,
    base: DocumentRevision,
    markdown: string,
    changes: readonly TextChange[],
    receipt: { operationType: 'document.save' | 'document.restore'; requestSha256: string; changeDescription: unknown; clientId: string },
  ): Promise<DocumentWriteResult> {
    const revision = await this.insertRevision({
      projectId: command.projectId,
      documentId: command.documentId,
      parentRevisionId: base.id,
      markdown,
      authorId: command.authorId,
    });
    const document = await this.updateDocumentHead(command.projectId, command.documentId, base.id, revision.id);
    await this.advanceEvidenceAnchors(command.projectId, command.documentId, base, revision.id, markdown, changes);
    const projectVersion = await this.recordDocumentOperation({
      projectId: command.projectId,
      documentId: command.documentId,
      baseRevisionId: base.id,
      revision,
      document,
      idempotencyKey: command.idempotencyKey,
      ...receipt,
    });
    return { document, revision, projectVersion, replayed: false };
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
    return this.commitDocumentRevision(command, base, markdown, command.changes, {
      operationType: 'document.save',
      requestSha256,
      changeDescription: command.changes,
      clientId: command.clientId,
    });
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
    const base = await this.getRevision(command.projectId, command.documentId, command.baseRevisionId);
    if (!base) throw notFound('base document revision', command.baseRevisionId);
    return this.commitDocumentRevision(command, base, source.markdown, textReplacementChanges(base.markdown, source.markdown), {
      operationType: 'document.restore',
      requestSha256,
      changeDescription: { restoredFrom: source.id },
      clientId: '',
    });
  }

  async saveKnowledgeNode(command: SaveKnowledgeNodeCommand): Promise<KnowledgeNode> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.type, 'Knowledge node type');
    assertNonEmpty(command.name, 'Knowledge node name');
    if (command.expectedVersion === null) {
      const result = await this.query(KNOWLEDGE_INSERT_NODE_SQL, [
        command.projectId,
        command.id,
        command.type,
        command.name,
        toJson(command.attributes),
        command.status,
      ]);
      this.markChanged(command.projectId);
      return mapKnowledgeNode(firstRow(result));
    }
    const result = await this.query(KNOWLEDGE_UPDATE_NODE_SQL, [
      command.projectId,
      command.id,
      command.type,
      command.name,
      toJson(command.attributes),
      command.status,
      command.expectedVersion,
    ]);
    if (!result.rows[0]) {
      const current = await this.getKnowledgeNode(command.projectId, command.id);
      if (!current) throw conflict('knowledge_node', command.id, command.expectedVersion, null);
      throw conflict('knowledge_node', command.id, command.expectedVersion, current.version);
    }
    this.markChanged(command.projectId);
    return mapKnowledgeNode(result.rows[0]);
  }

  async saveKnowledgeAlias(command: SaveKnowledgeAliasCommand, options?: KnowledgeLinkWriteOptions): Promise<KnowledgeAlias> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.surface, 'Knowledge alias surface');
    assertNonEmpty(command.normalized, 'Knowledge alias normalized value');
    const node = await this.getKnowledgeNode(command.projectId, command.nodeId);
    if (!node) throw notFound('knowledge node', command.nodeId);
    if (command.status === 'confirmed' && !options?.preserveHistory) assertLinkableKnowledgeNode(node);
    const result = await this.query(KNOWLEDGE_INSERT_ALIAS_SQL, [
      command.projectId,
      command.id,
      command.nodeId,
      command.surface,
      command.normalized,
      command.scope,
      command.status,
    ]);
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
      result = await this.query(KNOWLEDGE_INSERT_RELATION_SQL, [
        command.projectId,
        command.id,
        command.sourceId,
        command.targetId,
        command.type,
        toJson(command.attributes),
        toJson(command.validity),
        command.status,
      ]);
    } else {
      result = await this.query(KNOWLEDGE_UPDATE_RELATION_SQL, [
        command.projectId,
        command.id,
        command.sourceId,
        command.targetId,
        command.type,
        toJson(command.attributes),
        toJson(command.validity),
        command.status,
        command.expectedVersion,
      ]);
      if (!result.rows[0]) {
        const current = await this.query(KNOWLEDGE_GET_RELATION_VERSION_SQL, [command.projectId, command.id]);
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

  private async validateEvidenceAnchorTarget(command: SaveEvidenceAnchorCommand, lockHead: boolean): Promise<Document> {
    assertHash(command.quoteSha256, 'quoteSha256');
    const revision = await this.getRevision(command.projectId, command.documentId, command.revisionId);
    if (!revision) throw notFound('evidence document revision', command.revisionId);
    // Applying a write serializes head validation with document saves. A proposal reads the same target for its read set.
    const document = lockHead
      ? await this.lockedHead(command.projectId, command.documentId)
      : await this.getDocument(command.projectId, command.documentId);
    if (!document) throw notFound('evidence document revision', command.revisionId);
    if (document.headRevisionId !== command.revisionId) {
      throw conflict('document_revision', command.documentId, command.revisionId, document.headRevisionId);
    }
    if (bodyDigest(evidenceQuote(revision.markdown, command.fromUtf16, command.toUtf16)) !== command.quoteSha256) {
      throw validationError('Evidence quote hash does not match the referenced revision range');
    }
    return document;
  }

  async saveEvidenceAnchor(command: SaveEvidenceAnchorCommand): Promise<EvidenceAnchor> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    await this.validateEvidenceAnchorTarget(command, true);

    let result: QueryResult<DbRow>;
    if (command.expectedVersion === null) {
      result = await this.writeAnchorPositions('insert', [
        command.projectId,
        command.id,
        command.documentId,
        command.revisionId,
        command.fromUtf16,
        command.toUtf16,
        command.quoteSha256,
        command.status,
      ]);
    } else {
      result = await this.updateAnchorPositions(command.projectId, command.documentId, command.revisionId, [
        { ...command, expectedVersion: command.expectedVersion, recordsHistory: true },
      ]);
      if (!result.rows[0]) {
        const current = await this.query(ANCHOR_GET_DOCUMENT_VERSION_SQL, [command.projectId, command.id]);
        // An existing anchor belongs to its original document. A mismatched document is not a version conflict.
        if (current.rows[0] && current.rows[0].document_id !== command.documentId) {
          throw notFound('evidence_anchor', command.id);
        }
        throw conflict('evidence_anchor', command.id, command.expectedVersion, current.rows[0] ? asNumber(current.rows[0].version) : null);
      }
    }
    this.markChanged(command.projectId);
    return mapEvidenceAnchor(firstRow(result));
  }

  async saveMentionLink(command: SaveMentionLinkCommand, options?: KnowledgeLinkWriteOptions): Promise<MentionLink> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.source, 'Mention source');
    assertConfidence(command.confidence);
    const anchor = await this.getEvidenceAnchor(command.projectId, command.evidenceId);
    if (!anchor) throw notFound('evidence anchor', command.evidenceId);
    const node = await this.getKnowledgeNode(command.projectId, command.nodeId);
    if (!node) throw notFound('knowledge node', command.nodeId);
    if (command.status === 'confirmed' && !options?.preserveHistory) {
      assertLinkableKnowledgeNode(node);
      const document = await this.getDocument(command.projectId, anchor.documentId);
      if (!document) throw validationError('A deleted document cannot receive a confirmed mention');
      if (!isCurrentConfirmedAnchor(anchor, document))
        throw new KnowledgeConfirmationError(
          'ANCHOR_REQUIRES_AUTHOR_CONFIRMATION',
          'Confirm the current Text Anchor before confirming its Knowledge link',
        );
    }
    const result = await this.query(ANCHOR_SAVE_MENTION_SQL, [
      command.projectId,
      command.evidenceId,
      command.nodeId,
      command.status,
      command.source,
      command.confidence,
      command.extractorVersion,
    ]);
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
      result = await this.query(KNOWLEDGE_INSERT_ASSERTION_SQL, [
        command.projectId,
        command.id,
        toJson(command.proposition),
        command.modality,
        command.perspective,
        toJson(command.narrativeTime),
        command.confidence,
        command.status,
      ]);
    } else {
      result = await this.query(KNOWLEDGE_UPDATE_ASSERTION_SQL, [
        command.projectId,
        command.id,
        toJson(command.proposition),
        command.modality,
        command.perspective,
        toJson(command.narrativeTime),
        command.confidence,
        command.status,
        command.expectedVersion,
      ]);
      if (!result.rows[0]) {
        const current = await this.query(KNOWLEDGE_GET_ASSERTION_VERSION_SQL, [command.projectId, command.id]);
        throw conflict('assertion', command.id, command.expectedVersion, current.rows[0] ? asNumber(current.rows[0].version) : null);
      }
    }
    this.markChanged(command.projectId);
    return mapAssertion(firstRow(result));
  }

  async linkAssertionEvidence(command: LinkAssertionEvidenceCommand, mode: 'upsert' | 'add' = 'upsert'): Promise<AssertionEvidence> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    if (!(await this.getAssertion(command.projectId, command.assertionId))) throw notFound('assertion', command.assertionId);
    if (!(await this.getEvidenceAnchor(command.projectId, command.evidenceId))) throw notFound('evidence anchor', command.evidenceId);
    const result = await this.query(KNOWLEDGE_LINK_ASSERTION_EVIDENCE_SQL, [
      command.projectId,
      command.assertionId,
      command.evidenceId,
      command.role,
      mode === 'upsert',
    ]);
    if (!result.rows.length) throw conflict('assertion_evidence', `${command.assertionId}:${command.evidenceId}`, command.role, null);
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
      command.provenance.source === PUBLISHING_CHANGESET_SOURCE || command.provenance.source === VOCABULARY_CHANGESET_SOURCE;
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
      command.provenance.source === HIERARCHY_UPDATE_SOURCE ||
      command.provenance.source === NOTE_CHANGESET_SOURCE ||
      command.provenance.source === STORY_CHANGESET_SOURCE ||
      command.provenance.source === MODULE_CHANGESET_SOURCE ||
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
    if (scopedModuleRecord || command.provenance.source === STORY_CHANGESET_SOURCE || command.provenance.source === MODULE_CHANGESET_SOURCE)
      await this.assertChangeSetReadSet(command.projectId, readSet);
    const firstOperation = command.operations[0];
    if (command.provenance.source === VOCABULARY_CHANGESET_SOURCE && firstOperation?.type === 'module.record.save')
      await this.assertVocabularySource(firstOperation.command, true);
    if (command.provenance.source === STORY_CHANGESET_SOURCE) {
      // Parents created earlier in the set exist only at application, which repeats each ordinary check.
      const creations = command.operations.flatMap(operation =>
        operation.type === 'document.create' && operation.hierarchy && operation.command.documentId
          ? [hierarchyCreateTarget(operation.command, operation.hierarchy)]
          : [],
      );
      const scope = await this.loadHierarchyScope(command.projectId, creations);
      const pending = new Set<DocumentId>();
      for (const creation of creations) {
        await this.checkHierarchyCreate(creation, scope, pending);
        pending.add(creation.documentId);
      }
      for (const operation of command.operations) {
        if (operation.type === 'story.hierarchy.save' && !pending.has(operation.command.documentId))
          await this.assertStoryHierarchyIdentity(operation.command);
      }
    } else if (firstOperation?.type === 'document.create' && firstOperation.hierarchy) {
      // The validator bound every following operation to this new chapter. Check child identities and paths now,
      // then repeat the ordinary parent check at application once the earlier operation has created the chapter.
      const parent = hierarchyCreateTarget(firstOperation.command, firstOperation.hierarchy);
      const children = command.operations.slice(1).map(child => {
        if (child.type !== 'document.create' || !child.hierarchy) throw validationError('Invalid hierarchy batch');
        return hierarchyCreateTarget(child.command, child.hierarchy);
      });
      // The project lock is held and nothing is written between these checks, so one read covers the whole batch.
      const scope = await this.loadHierarchyScope(command.projectId, [parent, ...children]);
      await this.checkHierarchyCreate(parent, scope);
      for (const child of children) await this.checkHierarchyCreate(child, scope, new Set([parent.documentId]));
    }
    const id = command.id ?? (randomUUID() as ChangeSetId);
    const result = await this.query(CHANGE_SET_CREATE_SQL, [
      command.projectId,
      id,
      command.authorId,
      toJson(command.operations),
      toJson(readSet),
      toJson(command.writeSet),
      toJson(command.provenance),
      command.idempotencyKey,
      requestSha256,
    ]);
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
        details.origin === command.origin &&
        details.mode === command.coauthorAudit?.mode &&
        details.clientId === command.coauthorAudit?.clientId;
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
        ...command.coauthorAudit,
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
    if (
      changeSet.provenance.source === 'native-knowledge-service' ||
      changeSet.provenance.source === HIERARCHY_UPDATE_SOURCE ||
      changeSet.provenance.source === NOTE_CHANGESET_SOURCE ||
      changeSet.provenance.source === STORY_CHANGESET_SOURCE ||
      changeSet.provenance.source === MODULE_CHANGESET_SOURCE
    ) {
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
        ? await this.query(CHANGE_SET_APPROVE_SQL, [command.projectId, command.changeSetId, command.expectedVersion, command.actorId])
        : await this.query(CHANGE_SET_REJECT_SQL, [command.projectId, command.changeSetId, command.expectedVersion, command.actorId]);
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
      case 'story.artifact.save':
      case 'module.artifact.save': {
        const { projectId, path, content, expectedVersion } = operation.command;
        return this.saveModuleRecord({
          projectId,
          moduleId: STORY_ARTIFACTS,
          key: path,
          value: content === null ? { deleted: true } : { content, encoding: 'utf8' },
          expectedVersion,
        });
      }
      case 'scratch.file.save': {
        const { projectId, path, content, encoding, expectedVersion } = operation.command;
        return this.saveModuleRecord({ projectId, moduleId: STORY_ARTIFACTS, key: path, value: { content, encoding }, expectedVersion });
      }
      case 'story.hierarchy.save': {
        const { expectedVersion: _observed, ...mapping } = operation.command;
        await this.assertStoryHierarchyIdentity(mapping);
        return this.saveHierarchyPathMapping(mapping);
      }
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
      case 'evidence.fact-review.save': {
        const c = operation.command;
        return (await saveFactReviewRecord(this, c.projectId, c.assertionId, c.reviews, c.expectedVersion)).record;
      }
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
          const document = await this.validateEvidenceAnchorTarget(c, false);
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
        case 'evidence.fact-review.save': {
          const c = operation.command;
          await reference('assertion', c.assertionId);
          for (const review of c.reviews) {
            await reference('evidence_anchor', review.evidenceId);
            await reference('assertion_evidence', `${c.assertionId}:${review.evidenceId}`);
          }
          // Observe the actual history under the project lock. The command still retains the author's version for the existing per-basis CAS.
          const id = JSON.stringify([FACT_REVIEW_MODULE, c.assertionId]);
          const entry = { resource: 'module_record' as const, id, expectedVersion: null };
          resolved.set(changeSetResourceKey(entry.resource, id), {
            ...entry,
            expectedVersion: (await this.currentChangeSetReadSetEntry(projectId, entry)).actualVersion,
          });
          break;
        }
        default:
          throw validationError('Only native Knowledge and Evidence operations can be proposed');
      }
      for (const target of operationWriteTargets(operation)) earlier.add(changeSetResourceKey(target.resource, target.id));
    }
    return [...resolved.values()];
  }

  private async assertHierarchyPathsAvailable(
    projectId: ProjectId,
    claimed: readonly string[],
    mappings: readonly ModuleRecord[],
    documentId?: DocumentId,
  ): Promise<void> {
    await assertHierarchyPathReservations(mappings, claimed, async id => !!(await this.getDocument(projectId, id)), documentId);
    for (const path of claimed) {
      const artifact = await this.getModuleRecord(projectId, 'core.artifacts', path);
      if (artifact && artifact.value.deleted !== true) {
        throw new PersistenceError('conflict', 'The hierarchy path already exists', { resource: 'hierarchy_path_exists', id: path });
      }
    }
  }

  async saveHierarchyPathMapping(command: SaveHierarchyPathMappingCommand): Promise<ModuleRecord> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    const { projectId, documentId } = command;
    const previous = await this.getModuleRecord(projectId, CORE_DOCUMENT_PATHS, documentId);
    const claimed = claimedHierarchyPaths(command, previous?.value);
    if (claimed.length) {
      await this.assertHierarchyPathsAvailable(
        projectId,
        claimed,
        await this.listHierarchyCandidates(projectId, [], claimed, []),
        documentId,
      );
    }
    return this.writeHierarchyPathMapping(command, previous?.version ?? null);
  }

  private writeHierarchyPathMapping(command: SaveHierarchyPathMappingCommand, expectedVersion: number | null): Promise<ModuleRecord> {
    const { projectId, documentId, metadata, ...paths } = command;
    return this.saveModuleRecord({
      projectId,
      moduleId: CORE_DOCUMENT_PATHS,
      key: documentId,
      value: { ...paths, metadata },
      expectedVersion,
    });
  }

  /**
   * Reads only the documents and path records that checks of these creations can act on. Application writes between
   * checks, so it reads a fresh scope for each creation.
   */
  private async loadHierarchyScope(projectId: ProjectId, targets: readonly HierarchyCreateTarget[]): Promise<HierarchyScope> {
    if (!targets.length) return { documents: [], mappingRows: [] };
    const parentIds = targets.flatMap(({ volume, chapter }) => [volume, chapter].flatMap(parent => parent?.documentId ?? []));
    const logicalIds = targets.map(target => target.logicalId);
    const mappingRows = await this.listHierarchyCandidates(
      projectId,
      parentIds.filter(isDocumentId),
      targets.flatMap(target => claimedHierarchyPaths(target.paths)),
      logicalIds,
    );
    // A document claims an identity with its own id or with the one its path record names.
    const ids = [...new Set([...parentIds, ...logicalIds, ...mappingRows.map(record => record.key)].filter(isDocumentId))];
    const result = await this.query(DOCUMENT_LIST_BY_IDS_SQL, [projectId, ids]);
    return { documents: result.rows.map(mapDocument), mappingRows };
  }

  private async listHierarchyCandidates(
    projectId: ProjectId,
    keys: readonly string[],
    paths: readonly string[],
    logicalIds: readonly string[],
  ): Promise<readonly ModuleRecord[]> {
    const result = await this.query(MODULE_LIST_HIERARCHY_CANDIDATES_SQL, [projectId, CORE_DOCUMENT_PATHS, keys, paths, logicalIds]);
    return result.rows.map(row => mapModuleRecord(row));
  }

  private async checkHierarchyCreate(target: HierarchyCreateTarget, scope: HierarchyScope, pending?: ReadonlySet<DocumentId>) {
    const { projectId, logicalId, volume, chapter, parentId, paths } = target;
    const { documents, mappingRows } = scope;
    const documentById = new Map(documents.map(document => [document.id, document]));
    const mappingById = new Map(mappingRows.map(record => [record.key, record.value]));
    function matchesLookup(document: Document, lookupId: string): boolean {
      return lookupId === document.id || lookupId === storyDocumentId(document, storyMetadata(mappingById.get(document.id)));
    }
    const currentVolume = volume && documentById.get(volume.documentId);
    const currentChapter = chapter && documentById.get(chapter.documentId);
    if (
      (volume &&
        !pending?.has(volume.documentId) &&
        (currentVolume?.kind !== 'volume' || currentVolume.parentId !== null || !matchesLookup(currentVolume, volume.lookupId))) ||
      (chapter &&
        !pending?.has(chapter.documentId) &&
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
    await this.assertHierarchyPathsAvailable(projectId, claimedHierarchyPaths(paths), mappingRows);
  }

  private async createHierarchyDocument(
    command: CreateDocumentCommand,
    hierarchy: HierarchyDocumentCreate,
    authorId: string,
  ): Promise<DocumentWriteResult> {
    const target = hierarchyCreateTarget(command, hierarchy);
    await this.checkHierarchyCreate(target, await this.loadHierarchyScope(command.projectId, [target]));
    const { paths } = target;
    const created = await this.createDocument({ ...command, appendToEnd: true, authorId });
    await this.writeHierarchyPathMapping(
      {
        projectId: command.projectId,
        documentId: created.document.id,
        ...paths,
        metadata: { id: hierarchy.logicalId, title: created.document.title, order: created.document.orderKey },
      },
      null,
    );
    return created;
  }

  /** Story attributes never rename or relocate the identity of an existing hierarchy document. */
  private async assertStoryHierarchyIdentity(command: SaveHierarchyPathMappingCommand): Promise<void> {
    const { projectId, documentId, metadata, metadataPath, manuscriptPath } = command;
    const document = await this.getDocument(projectId, documentId);
    const mapping = await this.getModuleRecord(projectId, CORE_DOCUMENT_PATHS, documentId);
    const current = mapping?.value ?? (document && (await this.projectedHierarchyPaths(document)));
    if (
      !document ||
      !current ||
      current.metadataPath !== metadataPath ||
      current.manuscriptPath !== manuscriptPath ||
      storyDocumentId(document, metadata) !== storyDocumentId(document, storyMetadata(mapping?.value))
    )
      throw validationError('Story attributes must keep the identity and paths of their hierarchy document');
  }

  /** A document created without Story attributes keeps the identity and paths its snapshot already projects. */
  private async projectedHierarchyPaths(document: Document) {
    const parent = document.parentId ? await this.getDocument(document.projectId, document.parentId) : undefined;
    const grandparent = parent?.parentId ? await this.getDocument(document.projectId, parent.parentId) : undefined;
    const paths = unrecordedHierarchyPaths(document, parent?.id, grandparent?.id);
    return paths && { ...paths };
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
    const current = await this.query(DOCUMENT_LIST_DELETE_SUBTREE_SQL, [projectId, targetId]);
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

  private async currentChangeSetReadSetEntry(projectId: ProjectId, entry: ChangeSetReadSetEntry): Promise<CurrentReadSetEntry> {
    const [current] = await this.currentChangeSetReadSet(projectId, [entry]);
    if (current instanceof PersistenceError) throw current;
    return current as CurrentReadSetEntry;
  }

  /**
   * Locks and reads the current state of every target with one statement per resource kind, under the project lock.
   * The result is in entry order; a malformed identity is returned at its position, so the first failing entry is
   * still the one reported.
   */
  private async currentChangeSetReadSet(
    projectId: ProjectId,
    entries: readonly ChangeSetReadSetEntry[],
  ): Promise<readonly (CurrentReadSetEntry | PersistenceError | undefined)[]> {
    const current: (CurrentReadSetEntry | PersistenceError | undefined)[] = entries.map(() => ({
      actualVersion: null,
      actualRevisionId: null,
    }));
    const groups = new Map<ChangeSetReadSetEntry['resource'], { position: number; identity: string[] }[]>();
    for (const [position, entry] of entries.entries()) {
      const identity = readSetIdentity(entry);
      if (identity instanceof PersistenceError) {
        current[position] = identity;
        continue;
      }
      // PostgreSQL accepts noncanonical UUID spellings as well. Leave those (and potentially
      // unbindable values) to a single lookup at their original position instead of validating or rejecting them here.
      if (
        entries.length > 1 &&
        identity.some(part =>
          entry.resource === 'module_record'
            ? part.includes('\0')
            : part.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(part),
        )
      ) {
        current[position] = undefined;
        continue;
      }
      const group = groups.get(entry.resource) ?? [];
      group.push({ position, identity });
      groups.set(entry.resource, group);
    }
    for (const [resource, group] of groups) {
      const { statement, columns } = READ_SET_QUERIES[resource];
      const result = await this.query(statement, [
        projectId,
        ...Array.from({ length: columns }, (_, column) => group.map(item => item.identity[column])),
      ]);
      for (const row of result.rows) {
        const target = group[asNumber(row.ordinal) - 1];
        if (target)
          current[target.position] = {
            actualVersion: asNumber(row.version),
            actualRevisionId: asNullableString(row.head_revision_id ?? null),
          };
      }
    }
    return current;
  }

  private async assertChangeSetReadSet(projectId: ProjectId, entries: readonly ChangeSetReadSetEntry[]): Promise<void> {
    const current = await this.currentChangeSetReadSet(projectId, entries);
    for (const [position, entry] of entries.entries()) {
      const actual = current[position] ?? (await this.currentChangeSetReadSetEntry(projectId, entry));
      if (actual instanceof PersistenceError) throw actual;
      if (actual.actualVersion !== entry.expectedVersion) {
        throw conflict(entry.resource, entry.id, entry.expectedVersion, actual.actualVersion);
      }
      if (entry.expectedRevisionId !== undefined && actual.actualRevisionId !== entry.expectedRevisionId) {
        throw conflict(entry.resource, entry.id, entry.expectedRevisionId, actual.actualRevisionId);
      }
    }
  }

  async applyChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
    appliedBy?: string;
  }): Promise<ChangeSetApplicationResult> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    const selected = await this.query(CHANGE_SET_LOCK_SQL, [command.projectId, command.changeSetId]);
    const row = selected.rows[0];
    if (!row) throw notFound('change set', command.changeSetId);
    const changeSet = mapChangeSet(row);
    if (changeSet.status === 'applied') {
      if (command.expectedVersion !== changeSet.version - 1) {
        throw conflict('change_set', changeSet.id, command.expectedVersion, changeSet.version);
      }
      const { appliedBy: _, ...stored } = asJsonObject(row.application_result) as unknown as Omit<
        ChangeSetApplicationResult,
        'replayed'
      > & {
        appliedBy?: string;
      };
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
    const beforeProject = await this.getProject(command.projectId);
    if (!beforeProject) throw notFound('project', command.projectId);
    const beforeProjectVersion = beforeProject.version;
    const results: ChangeSetOperationResult[] = [];
    const assertionConfirmations = new Map<AssertionId, boolean>();
    for (const operation of changeSet.operations) {
      if (operation.type === 'evidence.assertion.save') {
        const { id } = operation.command;
        const previous = await this.getAssertion(command.projectId, id);
        assertionConfirmations.set(id, assertionConfirmations.get(id) === true || previous?.proposition.kind === 'knowledge-statement/v1');
      }
      results.push(await this.applyOperation(operation, changeSet.approvedBy));
    }
    // A batch can create the supporting node, anchor and link after saving its assertion.
    for (const [id, previouslyKnowledgeStatement] of assertionConfirmations) {
      const assertion = await this.getAssertion(command.projectId, id);
      if (assertion)
        await assertKnowledgeConfirmation(
          this,
          command.projectId,
          id,
          assertion.proposition,
          assertion.status,
          previouslyKnowledgeStatement,
        );
    }
    const updated = await this.query(CHANGE_SET_APPLY_SQL, [command.projectId, command.changeSetId, command.expectedVersion]);
    if (!updated.rows[0]) throw conflict('change_set', changeSet.id, command.expectedVersion, null);
    const nextChangeSet = mapChangeSet(updated.rows[0]);
    this.markChanged(command.projectId);
    await this.finalizeProjectVersions(command.projectId);
    const afterProject = await this.getProject(command.projectId);
    if (!afterProject) throw notFound('project', command.projectId);
    const afterProjectVersion = afterProject.version;
    const resultWithoutReplay = { changeSet: nextChangeSet, results, beforeProjectVersion, afterProjectVersion };
    const savedReceipt = await this.query(CHANGE_SET_SAVE_RECEIPT_SQL, [
      command.projectId,
      command.changeSetId,
      toJson({ ...resultWithoutReplay, appliedBy: command.appliedBy ?? changeSet.approvedBy }),
    ]);
    firstRow(savedReceipt);
    return { ...resultWithoutReplay, replayed: false };
  }
}
