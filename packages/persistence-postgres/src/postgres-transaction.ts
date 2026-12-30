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
  assertRevisionUtf16Boundary,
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
  type HierarchyPathMapping,
  hierarchyDocumentPaths,
  hierarchyPathConflict,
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
  type ModuleRecord,
  NOTE_CHANGESET_SOURCE,
  type OpenWorkExportRows,
  PersistenceError,
  type PersistenceTransaction,
  type Project,
  type ProjectId,
  type ProjectPageCursor,
  type ProposalReviewQueueOptions,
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
  storyDocumentId,
  storyMetadata,
  type TextChange,
  textReplacementChanges,
  type UpdateDocumentCommand,
  type UpdatedDocument,
  type UpdateProjectCommand,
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
import { assertKnowledgeConfirmation } from './knowledge-confirmation.js';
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
  statement: `SELECT wanted.ordinal, ${columns} FROM unnest($2::uuid[]) WITH ORDINALITY AS wanted(id, ordinal)
    JOIN ${table} target ON target.project_id = $1 AND target.id = wanted.id${condition} FOR UPDATE OF target`,
});
const linkRows = (table: string, first: string, second: string) => ({
  columns: 2,
  statement: `SELECT wanted.ordinal, 1 AS version FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY AS wanted(first, second, ordinal)
    JOIN ${table} target ON target.project_id = $1 AND target.${first} = wanted.first AND target.${second} = wanted.second
    FOR UPDATE OF target`,
});
const READ_SET_QUERIES: Record<ChangeSetReadSetEntry['resource'], { columns: number; statement: string }> = {
  document: versionedRows('document', 'target.version, target.head_revision_id', ' AND target.deleted_at IS NULL'),
  module_record: {
    columns: 2,
    statement: `SELECT wanted.ordinal, target.version FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS wanted(module_id, key, ordinal)
      JOIN module_record target ON target.project_id = $1 AND target.module_id = wanted.module_id AND target.key = wanted.key
      FOR UPDATE OF target`,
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
    await this.query('UPDATE project SET version = version + 1, updated_at = clock_timestamp() WHERE id = ANY($1::uuid[])', [projects]);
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
    await this.query(
      `INSERT INTO project_operation_audit(project_id,id,actor_id,operation,targets,before_version,after_version)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)`,
      [
        command.projectId,
        randomUUID(),
        command.actorId,
        command.operation,
        toJson(command.targets),
        command.beforeVersion,
        command.afterVersion,
      ],
    );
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
    // One past the active document limit, so that callers can detect an overflow.
    const maximum = MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1;
    if (!Number.isInteger(limit) || limit < 1 || limit > maximum)
      throw validationError(`Document page size must be between 1 and ${maximum}`);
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

  private async selectDocumentHeadRevisions(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
    projection: 'body' | 'hash' | 'bytes',
  ) {
    if (heads.length === 0) return [];
    const fields =
      projection === 'body'
        ? 'revision.project_id, revision.document_id, revision.id, revision.parent_revision_id, revision.markdown, revision.sha256, revision.author_id, revision.created_at'
        : 'revision.sha256';
    const selection =
      projection === 'bytes'
        ? 'CASE WHEN count(revision.id) = count(*) THEN sum(octet_length(revision.markdown)) END AS markdown_bytes'
        : `requested.document_id AS requested_document_id, requested.revision_id AS requested_revision_id, ${fields}`;
    const result = await this.query(
      `SELECT ${selection}
       FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY
         AS requested(document_id, revision_id, request_order)
       LEFT JOIN document_revision AS revision
         ON revision.project_id = $1 AND revision.document_id = requested.document_id AND revision.id = requested.revision_id
       ${projection === 'bytes' ? '' : 'ORDER BY requested.request_order'}`,
      [projectId, heads.map(head => head.documentId), heads.map(head => head.revisionId)],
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

  async listRevisions(projectId: ProjectId, documentId: DocumentId, limit: number, before?: string): Promise<DocumentRevisionSummaryPage> {
    assertRevisionPageSize(limit);
    const result = await this.query(
      `SELECT revision.id, revision.project_id, revision.document_id, revision.parent_revision_id, revision.sha256,
         revision.author_id, revision.created_at, left(revision.markdown, 701) AS markdown
       FROM document_revision AS revision
       WHERE revision.project_id = $1 AND revision.document_id = $2
         AND ($3::uuid IS NULL OR (revision.created_at, revision.id) < (
           SELECT cursor.created_at, cursor.id FROM document_revision AS cursor
           WHERE cursor.project_id = $1 AND cursor.document_id = $2 AND cursor.id = $3
         ))
       ORDER BY revision.created_at DESC, revision.id DESC LIMIT $4`,
      [projectId, documentId, before ?? null, limit + 1],
    );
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
    const result = await this.query(
      `WITH RECURSIVE ancestry(id,parent_revision_id,created_at) AS (
         SELECT id,parent_revision_id,created_at FROM document_revision WHERE project_id=$1 AND document_id=$2 AND id=$5
         UNION ALL
         SELECT r.id,r.parent_revision_id,r.created_at FROM document_revision r JOIN ancestry a ON r.id=a.parent_revision_id
         WHERE r.project_id=$1 AND r.document_id=$2
       ), page AS (
         SELECT id FROM ancestry
         WHERE $3::uuid IS NULL OR (created_at, id) < (SELECT cursor.created_at, cursor.id FROM ancestry AS cursor WHERE cursor.id = $3)
         ORDER BY created_at DESC, id DESC LIMIT $4
       )
       SELECT revision.* FROM page JOIN document_revision AS revision
         ON revision.project_id = $1 AND revision.document_id = $2 AND revision.id = page.id
       ORDER BY revision.created_at DESC, revision.id DESC`,
      [projectId, documentId, before ?? null, limit + 1, throughHead],
    );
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
    { excludeSources = [], offset = 0 }: { excludeSources?: readonly string[]; offset?: number } = {},
  ): Promise<readonly ChangeSet[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('ChangeSet page size must be between 1 and 200');
    if (!Number.isSafeInteger(offset) || offset < 0) throw validationError('ChangeSet page offset must be a non-negative integer');
    const result = await this.query(
      `SELECT * FROM change_set WHERE project_id = $1 AND COALESCE(provenance->>'source', '') <> ALL($2::text[])
       ORDER BY created_at DESC, id LIMIT $3 OFFSET $4`,
      [projectId, excludeSources, limit, offset],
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
    const project = mapProject(firstRow(result));
    if (command.memberUserId !== undefined) {
      // The grant fails with the project if the user is no longer an active member permitted to create.
      const granted = await this.query(
        `INSERT INTO project_member(project_id, user_id, permissions)
         SELECT $1, user_id, ARRAY['read', 'write', 'propose', 'approve', 'publish', 'manage']
         FROM member WHERE user_id = $2 AND active AND create_projects FOR SHARE`,
        [project.id, command.memberUserId],
      );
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
    const siblings = await this.query(
      `SELECT id FROM document WHERE project_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL
       ORDER BY order_key, id`,
      [projectId, parentId],
    );
    const ids = siblings.rows.map(row => asString(row.id));
    if (move) {
      ids.splice(ids.indexOf(move.documentId), 1);
      ids.splice(move.position - 1, 0, move.documentId);
    }
    const written = await this.query(
      `UPDATE document d SET order_key = ranked.order_key, version = d.version + (d.id IS DISTINCT FROM $4::uuid)::integer,
       updated_at = clock_timestamp() FROM unnest($2::uuid[], $3::text[]) AS ranked(id, order_key)
       WHERE d.project_id = $1 AND d.id = ranked.id AND d.order_key <> ranked.order_key
       RETURNING d.id, d.version`,
      [projectId, ids, ids.map((_, index) => orderKeyAt(index + 1)), move?.documentId ?? null],
    );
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
    return result.rows[0] ? mapModuleRecord(result.rows[0]) : undefined;
  }

  async getModuleRecords(projectId: ProjectId, moduleId: string, keys: readonly string[]): Promise<readonly ModuleRecord[]> {
    if (!keys.length) return [];
    const result = await this.query('SELECT * FROM module_record WHERE project_id = $1 AND module_id = $2 AND key = ANY($3::text[])', [
      projectId,
      moduleId,
      keys,
    ]);
    return result.rows.map(row => mapModuleRecord(row));
  }

  async listModuleRecords(projectId: ProjectId, moduleId?: string): Promise<readonly ModuleRecord[]> {
    const result = await this.query(
      'SELECT * FROM module_record WHERE project_id = $1 AND ($2::text IS NULL OR module_id = $2) ORDER BY module_id, key',
      [projectId, moduleId ?? null],
    );
    return result.rows.map(row => mapModuleRecord(row));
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
    const page = await this.query(
      `WITH reviews AS (
      SELECT 'core-proposal' AS kind, substring(key from 10) AS id, created_at FROM module_record
      WHERE project_id=$1 AND module_id=$2 AND key LIKE 'proposal:%'
        AND ($3::boolean OR NOT EXISTS (
          SELECT 1 FROM jsonb_path_query(value, '$.proposal.operations[*].writes[*].path') AS path(value)
          WHERE path.value #>> '{}' = ANY($4::text[])))
      UNION ALL
      SELECT 'native-change-set', id::text, created_at FROM change_set
      WHERE project_id=$1 AND ($3::boolean OR COALESCE(provenance->>'source','') <> $5)
    ) SELECT kind, id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM reviews
    WHERE $6::timestamptz IS NULL OR created_at < $6::timestamptz OR
       (created_at = $6::timestamptz AND (kind COLLATE "C", id COLLATE "C") > ($7::text COLLATE "C", $8::text COLLATE "C"))
    ORDER BY reviews.created_at DESC, kind COLLATE "C", id COLLATE "C" LIMIT $9`,
      [
        projectId,
        moduleId,
        privateVisible,
        PRIVATE_PUBLISHING_PATHS,
        PUBLISHING_CHANGESET_SOURCE,
        after?.createdAt ?? null,
        after?.kind ?? null,
        after?.id ?? null,
        limit,
      ],
    );
    return page.rows.map(row => ({
      kind: asString(row.kind) as ReviewReference['kind'],
      id: asString(row.id),
      createdAt: asString(row.created_at),
    }));
  }

  async listProposalReviewQueue(
    projectIds: readonly ProjectId[] | null,
    moduleId: string,
    limit: number,
    { excludePrivateProposals, privateProjectIds }: ProposalReviewQueueOptions = {},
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
        AND (cardinality($3::text[]) = 0 OR p.id = ANY($4::uuid[]) OR NOT EXISTS (
          SELECT 1
          FROM jsonb_path_query(m.value, '$.proposal.operations[*].writes[*].path') AS write_path(value)
          WHERE write_path.value #>> '{}' = ANY($3::text[])
        ))`;
    const args = [projectIds, moduleId, excludePrivateProposals ? PRIVATE_PUBLISHING_PATHS : [], privateProjectIds ?? []];
    const count = await this.query(`SELECT count(*) AS count ${scope}`, args);
    const unresolvedCount = asNumber(count.rows[0]?.count);
    const page = await this.query(
      `SELECT m.*, p.version AS project_version ${scope}
      ORDER BY scope.position, p.updated_at DESC, p.id, m.key LIMIT $5`,
      [...args, limit],
    );
    return {
      unresolvedCount,
      records: page.rows.map(row => ({
        record: mapModuleRecord(row),
        projectVersion: asNumber(row.project_version),
      })),
    };
  }

  async listPortableModuleRecords(
    projectId: ProjectId,
  ): Promise<{ records: AsyncIterable<ModuleRecord>; omittedAuthorityModules: readonly string[] }> {
    const omitted = await this.query(
      "SELECT DISTINCT module_id FROM module_record WHERE project_id=$1 AND module_id LIKE 'core.authority.%' ORDER BY module_id",
      [projectId],
    );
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
    return mapModuleRecord(result.rows[0]);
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
    const auditProject = this.ownerActorId ? await this.getProject(command.projectId) : undefined;
    if (this.ownerActorId && !auditProject) throw notFound('project', command.projectId);
    const currentVersion = auditProject?.version ?? null;
    const beforeVersion = currentVersion === null ? null : currentVersion - (this.finalizedProjectVersions.has(command.projectId) ? 1 : 0);
    await this.query(
      `INSERT INTO edit_operation(
         project_id, idempotency_key, operation_type, document_id, base_revision_id, new_revision_id,
         request_sha256, change_desc, client_id, response_document, audit_actor_id, before_project_version, after_project_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, $12, $13)`,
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
        this.ownerActorId ?? null,
        beforeVersion,
        beforeVersion === null ? null : beforeVersion + 1,
      ],
    );
  }

  async appendOrderKey(previousKey: string | null): Promise<string | undefined> {
    const key = nextOrderKey(previousKey === null ? [] : [previousKey]);
    if (key.length > ORDER_KEY_MAX_LENGTH) return undefined;
    if (previousKey !== null) {
      const comparison = await this.query('SELECT $1::text > $2::text AS advances', [key, previousKey]);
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
      // An appended key must stay portable; compact the siblings without changing their order.
      const appended =
        (await this.appendOrderKey(previousKey)) ??
        (await this.appendOrderKey((await this.renumberSiblings(command.projectId, parentId)).lastKey));
      if (appended === undefined) throw validationError('Compacted sibling order exceeds the portable bound');
      orderKey = appended;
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
    return this.query(
      `WITH advanced AS (
         UPDATE text_anchor AS anchor SET current_revision_id = $3, from_utf16 = next.from_utf16, to_utf16 = next.to_utf16,
           quote_sha256 = next.quote_sha256, status = next.status, version = anchor.version + 1, updated_at = clock_timestamp()
         FROM unnest($4::uuid[], $5::integer[], $6::integer[], $7::text[], $8::text[], $9::integer[], $10::boolean[])
           AS next(id, from_utf16, to_utf16, quote_sha256, status, expected_version, records_history)
         WHERE anchor.project_id = $1 AND anchor.document_id = $2 AND anchor.id = next.id AND anchor.version = next.expected_version
         RETURNING anchor.*, next.records_history
       ), history AS (
         INSERT INTO anchor_history(project_id, evidence_id, document_id, version, revision_id, from_utf16, to_utf16, status)
         SELECT project_id, id, document_id, version, current_revision_id, from_utf16, to_utf16, status FROM advanced WHERE records_history
       )
       SELECT * FROM advanced`,
      [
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
      ],
    );
  }

  private async advanceEvidenceAnchors(
    projectId: ProjectId,
    documentId: DocumentId,
    base: Pick<DocumentRevision, 'id' | 'markdown'>,
    nextRevisionId: RevisionId,
    nextMarkdown: string,
    changes: readonly TextChange[],
  ): Promise<void> {
    const result = await this.query(
      `SELECT * FROM text_anchor
       WHERE project_id = $1 AND document_id = $2 AND current_revision_id = $3
       ORDER BY id FOR UPDATE`,
      [projectId, documentId, base.id],
    );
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
    await this.query(
      `UPDATE mention_link SET status = 'proposed', updated_at = clock_timestamp()
       WHERE project_id = $1 AND evidence_id = ANY($2::uuid[]) AND status = 'confirmed'`,
      [projectId, unconfirmed],
    );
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
    await this.recordDocumentOperation({
      projectId: command.projectId,
      documentId: command.documentId,
      baseRevisionId: base.id,
      revision,
      document,
      idempotencyKey: command.idempotencyKey,
      ...receipt,
    });
    return { document, revision, replayed: false };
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

  async saveKnowledgeAlias(command: SaveKnowledgeAliasCommand, options?: KnowledgeLinkWriteOptions): Promise<KnowledgeAlias> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    assertNonEmpty(command.surface, 'Knowledge alias surface');
    assertNonEmpty(command.normalized, 'Knowledge alias normalized value');
    const node = await this.getKnowledgeNode(command.projectId, command.nodeId);
    if (!node) throw notFound('knowledge node', command.nodeId);
    if (command.status === 'confirmed' && !options?.preserveHistory) assertLinkableKnowledgeNode(node);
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
    if (bodyDigest(evidenceQuote(revision.markdown, command.fromUtf16, command.toUtf16)) !== command.quoteSha256) {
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
      result = await this.updateAnchorPositions(command.projectId, command.documentId, command.revisionId, [
        { ...command, expectedVersion: command.expectedVersion, recordsHistory: true },
      ]);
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
    if (command.expectedVersion === null) {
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
    }
    this.markChanged(command.projectId);
    return anchor;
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
      if (!(await this.getDocument(command.projectId, anchor.documentId)))
        throw validationError('A deleted document cannot receive a confirmed mention');
    }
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

  async linkAssertionEvidence(command: LinkAssertionEvidenceCommand, mode: 'upsert' | 'add' = 'upsert'): Promise<AssertionEvidence> {
    this.ensureWritable();
    await this.lockProject(command.projectId);
    if (!(await this.getAssertion(command.projectId, command.assertionId))) throw notFound('assertion', command.assertionId);
    if (!(await this.getEvidenceAnchor(command.projectId, command.evidenceId))) throw notFound('evidence anchor', command.evidenceId);
    const result = await this.query(
      `INSERT INTO assertion_evidence(project_id, assertion_id, evidence_id, evidence_role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, assertion_id, evidence_id) DO UPDATE SET evidence_role = EXCLUDED.evidence_role
       WHERE $5::boolean OR assertion_evidence.evidence_role = EXCLUDED.evidence_role
       RETURNING *`,
      [command.projectId, command.assertionId, command.evidenceId, command.role, mode === 'upsert'],
    );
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
    if (command.provenance.source === VOCABULARY_CHANGESET_SOURCE && firstOperation?.type === 'module.record.save')
      await this.assertVocabularySource(firstOperation.command, true);
    if (firstOperation?.type === 'document.create' && firstOperation.hierarchy) {
      await this.checkHierarchyCreate(firstOperation.command, firstOperation.hierarchy);
      // The validator bound every following operation to this new chapter. Check child identities and paths now,
      // then repeat the ordinary parent check at application once the earlier operation has created the chapter.
      for (const child of command.operations.slice(1)) {
        if (child.type !== 'document.create' || !child.hierarchy) throw validationError('Invalid hierarchy batch');
        await this.checkHierarchyCreate(child.command, child.hierarchy, firstOperation.command.documentId);
      }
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
      changeSet.provenance.source === NOTE_CHANGESET_SOURCE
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
    paths: HierarchyPathMapping,
    claimed: readonly string[],
    mappings: readonly ModuleRecord[],
    documentId?: DocumentId,
  ): Promise<void> {
    if (claimed.length && paths.metadataPath === paths.manuscriptPath) {
      throw new PersistenceError('conflict', 'The hierarchy paths must be distinct', {
        resource: 'hierarchy_path_exists',
        id: paths.metadataPath,
      });
    }
    const conflict = hierarchyPathConflict(mappings, claimed, documentId);
    if (conflict) {
      const active = await this.getDocument(projectId, conflict.mapping.key as DocumentId);
      throw new PersistenceError(
        'conflict',
        active ? 'The hierarchy path already exists' : 'The hierarchy path is reserved by retained document history',
        { resource: active ? 'hierarchy_path_exists' : 'hierarchy_path_reserved', id: conflict.path },
      );
    }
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
        command,
        claimed,
        await this.listModuleRecords(projectId, CORE_DOCUMENT_PATHS),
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

  private async checkHierarchyCreate(command: CreateDocumentCommand, hierarchy: HierarchyDocumentCreate, pendingChapterId?: DocumentId) {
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
    const documents = await this.listDocuments(projectId, undefined, MAX_ACTIVE_DOCUMENTS_PER_PROJECT + 1);
    const mappingRows = await this.listModuleRecords(projectId, CORE_DOCUMENT_PATHS);
    const documentById = new Map(documents.map(document => [document.id, document]));
    const mappingById = new Map(mappingRows.map(record => [record.key, record.value]));
    function matchesLookup(document: Document, lookupId: string): boolean {
      return lookupId === document.id || lookupId === storyDocumentId(document, storyMetadata(mappingById.get(document.id)));
    }
    const currentVolume = volume && documentById.get(volume.documentId);
    const currentChapter = chapter && documentById.get(chapter.documentId);
    if (
      (volume && (currentVolume?.kind !== 'volume' || currentVolume.parentId !== null || !matchesLookup(currentVolume, volume.lookupId))) ||
      (chapter &&
        chapter.documentId !== pendingChapterId &&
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
    await this.assertHierarchyPathsAvailable(projectId, paths, claimedHierarchyPaths(paths), mappingRows);
    return paths;
  }

  private async createHierarchyDocument(
    command: CreateDocumentCommand,
    hierarchy: HierarchyDocumentCreate,
    authorId: string,
  ): Promise<DocumentWriteResult> {
    const paths = await this.checkHierarchyCreate(command, hierarchy);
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
    const updated = await this.query(
      `UPDATE change_set SET status = 'applied', version = version + 1, applied_at = clock_timestamp(), application_result = '{}'::jsonb
       WHERE project_id = $1 AND id = $2 AND version = $3 AND status = 'approved' RETURNING *`,
      [command.projectId, command.changeSetId, command.expectedVersion],
    );
    if (!updated.rows[0]) throw conflict('change_set', changeSet.id, command.expectedVersion, null);
    const nextChangeSet = mapChangeSet(updated.rows[0]);
    this.markChanged(command.projectId);
    await this.finalizeProjectVersions(command.projectId);
    const afterProject = await this.getProject(command.projectId);
    if (!afterProject) throw notFound('project', command.projectId);
    const afterProjectVersion = afterProject.version;
    const resultWithoutReplay = { changeSet: nextChangeSet, results, beforeProjectVersion, afterProjectVersion };
    await this.query('UPDATE change_set SET application_result = $3::jsonb WHERE project_id = $1 AND id = $2', [
      command.projectId,
      command.changeSetId,
      toJson({ ...resultWithoutReplay, appliedBy: command.appliedBy ?? changeSet.approvedBy }),
    ]);
    const finalRow = await this.query('SELECT * FROM change_set WHERE project_id = $1 AND id = $2', [
      command.projectId,
      command.changeSetId,
    ]);
    return { changeSet: mapChangeSet(firstRow(finalRow)), results, beforeProjectVersion, afterProjectVersion, replayed: false };
  }
}
