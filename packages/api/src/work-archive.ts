import { createHash } from 'node:crypto';
import {
  assertProjectPath,
  canonicalJsonText,
  HIERARCHY_KINDS,
  isPrivatePublishingPath,
  ORDER_KEY_MAX_LENGTH,
  orderKeyAt,
  PRIVATE_PUBLISHING_PATHS,
  PUBLISHING_EPISODES_KEY,
  parsePublishingEpisodesRecord,
} from '@codexia/contracts';
import { isStoryMetadataPath, isStructuredNotes, parseStoryEntityMetadata } from '@codexia/contracts/story-notes';
import { VOCABULARY_MODULE, vocabularyRecord } from '@codexia/contracts/vocabulary';
import {
  ASSERTION_STATUSES,
  type AssertionId,
  CORE_DOCUMENT_PATHS,
  type Document,
  type DocumentId,
  EVIDENCE_ROLES,
  EVIDENCE_STATUSES,
  type EvidenceAnchor,
  type EvidenceId,
  evidenceQuote,
  type JsonObject,
  KNOWLEDGE_ALIAS_STATUSES,
  KNOWLEDGE_NODE_STATUSES,
  KNOWLEDGE_RELATION_STATUSES,
  type KnowledgeAliasId,
  type KnowledgeNodeId,
  type KnowledgeRelationId,
  MENTION_STATUSES,
  type Persistence,
  PersistenceError,
  type PersistenceReader,
  type Project,
  type ProjectId,
  type RevisionId,
} from '@codexia/persistence-contracts';
import { z } from 'zod';
import { FACT_REVIEW_MODULE, factReviewRecord } from './fact-reviews.js';
import { httpContract } from './http-contract.js';

/**
 * Portable author-owned current-state exchange, not a PostgreSQL/WAL backup.
 * The archive never claims to preserve original revision IDs, historical
 * versions, private grants, source credentials or pending approvals.
 */
export const WORK_ARCHIVE_FORMAT = 'codexia-work/v1' as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const id = z.string().regex(UUID);
const nonEmpty = z.string().min(1).max(512);
const jsonObject = z.record(z.string(), z.unknown());
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const reviewBasisSchema = z.tuple([sha256, z.enum(EVIDENCE_ROLES), id, sha256]);
// The portable wire models own collection and text limits; Zod validates the retained records.
function archiveLimits(model: string, keyword: 'maxItems' | 'maxLength' = 'maxItems') {
  const schema = httpContract.schemas.find(({ $id }) => $id === `urn:codexia:http-contract:${model}`);
  const properties = schema?.properties as Record<string, { maxItems?: number; maxLength?: number }> | undefined;
  return (property?: string): number => {
    const limit = (property === undefined ? schema : properties?.[property])?.[keyword];
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
      throw new Error(`Missing portable archive ${keyword} bound: ${model}${property === undefined ? '' : `.${property}`}`);
    }
    return limit;
  };
}

const archiveLimit = archiveLimits('WorkArchiveExport');
const knowledgeLimit = archiveLimits('WorkArchiveExportKnowledge');
const evidenceLimit = archiveLimits('WorkArchiveExportEvidence');
const unresolvedLimit = archiveLimits('WorkArchiveExportUnresolvedEvidence');
const archiveRecordKeyMaxLength = archiveLimits('WorkArchiveExportModuleRecord', 'maxLength')('key');
const archiveOmittedRecordMaxLength = archiveLimits('ArchiveOmittedRecord', 'maxLength')();
const documentSchema = z
  .object({
    id,
    parentId: id.nullable(),
    kind: nonEmpty,
    title: nonEmpty,
    orderKey: z.string().max(ORDER_KEY_MAX_LENGTH),
    markdown: z.string(),
    revisionId: id,
  })
  .strict();
const nodeSchema = z
  .object({
    id,
    type: nonEmpty,
    name: nonEmpty,
    attributes: jsonObject,
    status: z.enum(KNOWLEDGE_NODE_STATUSES),
  })
  .strict();
const aliasSchema = z
  .object({
    id,
    nodeId: id,
    surface: nonEmpty,
    normalized: nonEmpty,
    scope: z.string().nullable(),
    status: z.enum(KNOWLEDGE_ALIAS_STATUSES),
  })
  .strict();
const relationSchema = z
  .object({
    id,
    sourceId: id,
    targetId: id,
    type: nonEmpty,
    attributes: jsonObject,
    validity: jsonObject,
    status: z.enum(KNOWLEDGE_RELATION_STATUSES),
  })
  .strict();
const anchorSchema = z
  .object({
    id,
    documentId: id,
    revisionId: id,
    fromUtf16: z.int32().nonnegative(),
    toUtf16: z.int32().nonnegative(),
    quoteSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    status: z.enum(EVIDENCE_STATUSES),
  })
  .strict();
const mentionSchema = z
  .object({
    evidenceId: id,
    nodeId: id,
    status: z.enum(MENTION_STATUSES),
    source: nonEmpty,
    confidence: z.number().min(0).max(1).nullable(),
    extractorVersion: z.string().nullable(),
  })
  .strict();
const assertionSchema = z
  .object({
    id,
    proposition: jsonObject,
    modality: nonEmpty,
    perspective: nonEmpty,
    narrativeTime: jsonObject,
    confidence: z.number().min(0).max(1).nullable(),
    status: z.enum(ASSERTION_STATUSES),
  })
  .strict();
const assertionEvidenceSchema = z
  .object({
    assertionId: id,
    evidenceId: id,
    role: z.enum(EVIDENCE_ROLES),
  })
  .strict();
export const unresolvedSchema = z
  .object({
    anchors: z.array(anchorSchema).max(unresolvedLimit('anchors')),
    mentions: z.array(mentionSchema).max(unresolvedLimit('mentions')),
    assertionEvidence: z.array(assertionEvidenceSchema).max(unresolvedLimit('assertionEvidence')),
  })
  .strict();
const moduleRecordSchema = z
  .object({ moduleId: nonEmpty, key: z.string().min(1).max(archiveRecordKeyMaxLength), value: jsonObject })
  .strict();

export const workArchiveSchema = z
  .object({
    format: z.literal(WORK_ARCHIVE_FORMAT),
    project: z.object({ title: nonEmpty, settings: jsonObject }).strict(),
    documents: z.array(documentSchema).max(archiveLimit('documents')),
    knowledge: z
      .object({
        nodes: z.array(nodeSchema).max(knowledgeLimit('nodes')),
        aliases: z.array(aliasSchema).max(knowledgeLimit('aliases')),
        relations: z.array(relationSchema).max(knowledgeLimit('relations')),
      })
      .strict(),
    evidence: z
      .object({
        anchors: z.array(anchorSchema).max(evidenceLimit('anchors')),
        mentions: z.array(mentionSchema).max(evidenceLimit('mentions')),
        assertions: z.array(assertionSchema).max(evidenceLimit('assertions')),
        assertionEvidence: z.array(assertionEvidenceSchema).max(evidenceLimit('assertionEvidence')),
        unresolved: unresolvedSchema,
      })
      .strict(),
    moduleRecords: z.array(moduleRecordSchema).max(archiveLimit('moduleRecords')),
    omittedRecords: z.array(z.string().max(archiveOmittedRecordMaxLength)).max(archiveLimit('omittedRecords')),
  })
  .strict();

export type WorkArchive = z.infer<typeof workArchiveSchema>;
export interface WorkImportResult {
  project: Project;
  replayed: boolean;
  unresolvedAnchors: number;
  omittedRecords: number;
}

export class WorkArchiveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function fail(status: number, code: string, message: string): never {
  throw new WorkArchiveError(status, code, message);
}
function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
function unique(values: readonly string[], label: string): void {
  if (values.length !== new Set(values).size) fail(400, 'INVALID_WORK_ARCHIVE', `Duplicate ${label} identity`);
}
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
function failTooLarge(): never {
  fail(413, 'WORK_ARCHIVE_TOO_LARGE', 'Portable work exceeds the 8 MiB current-state exchange limit');
}
function assertBounded(value: unknown): void {
  const encoded = JSON.stringify(value);
  if (typeof encoded !== 'string') fail(400, 'INVALID_WORK_ARCHIVE', 'Archive is not JSON');
  if (Buffer.byteLength(encoded, 'utf8') > MAX_ARCHIVE_BYTES) failTooLarge();
}
/**
 * Lower bound of the final JSON size. Each retained value is serialized exactly as it
 * will appear in the archive, so crossing the limit is certain and later reads can stop.
 */
function createExportSizeFloor(): (value: unknown) => void {
  let bytes = 0;
  return value => {
    bytes += Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (bytes > MAX_ARCHIVE_BYTES) failTooLarge();
  };
}
/** The document a review basis names, or undefined when the basis is malformed. */
function basisDocument(basis: string): string | undefined {
  try {
    const parsed = reviewBasisSchema.safeParse(JSON.parse(basis));
    return parsed.success ? parsed.data[2] : undefined;
  } catch {
    return undefined;
  }
}
function sensitiveKey(key: string): boolean {
  return /(?:secret|password|credential|token|api[-_]?key|private[-_]?key|session|share[-_]?grants)/iu.test(key);
}
function containsSensitiveObjectKeys(value: unknown, depth = 0): boolean {
  if (depth > 32) return true;
  if (Array.isArray(value)) return value.some(item => containsSensitiveObjectKeys(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => sensitiveKey(key) || containsSensitiveObjectKeys(item, depth + 1));
  }
  return false;
}
function excludedRecord(moduleId: string, key: string, value: unknown): boolean {
  return (
    moduleId.startsWith('core.authority.') ||
    moduleId === 'core.portable.archive' ||
    sensitiveKey(key) ||
    sensitiveKey(moduleId) ||
    containsSensitiveObjectKeys(value)
  );
}
function isRetiredPublishingRecord(moduleId: string, key: string): boolean {
  return moduleId === 'core.artifacts' && isPrivatePublishingPath(key);
}
const retiredSources = [
  {
    path: PRIVATE_PUBLISHING_PATHS[0],
    moduleId: 'publishing',
    key: PUBLISHING_EPISODES_KEY,
    code: 'PUBLISHING_MAINTENANCE_REQUIRED',
    label: 'Publishing episodes',
  },
] as const;

/** Retired records are never exported, so one without a current record would be silently lost. */
export async function assertRetiredRecordsReplaced(
  find: (moduleId: string, key: string) => Promise<{ value: JsonObject } | undefined>,
): Promise<void> {
  for (const { path, moduleId, key, code, label } of retiredSources) {
    const retired = await find('core.artifacts', path);
    if (!retired || retired.value.deleted === true) continue;
    if (!(await find(moduleId, key))) {
      fail(409, code, `${label} exist only in an unsupported former format; save them again before portable export`);
    }
  }
}
export function omitPortableModuleRecord(moduleId: string, key: string, value: JsonObject): boolean {
  if (isRetiredPublishingRecord(moduleId, key)) return true;
  return excludedRecord(moduleId, key, value);
}
function safeSettingsValue(value: unknown, omitted: string[], path: string): unknown {
  if (Array.isArray(value)) return value.map((item, index) => safeSettingsValue(item, omitted, `${path}[${index}]`));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) => {
        const childPath = `${path}.${key}`;
        if (sensitiveKey(key)) {
          omitted.push(childPath);
          return [];
        }
        return [[key, safeSettingsValue(item, omitted, childPath)]];
      }),
    );
  }
  return value;
}
export function safeSettings(value: Record<string, unknown>, omitted: string[]): JsonObject {
  return safeSettingsValue(value, omitted, 'project.settings') as JsonObject;
}
function validateGraph(archive: WorkArchive): void {
  if (containsSensitiveObjectKeys(archive.project.settings)) {
    fail(400, 'INVALID_WORK_ARCHIVE', 'Archive contains sensitive project settings');
  }
  unique(
    archive.documents.map(item => item.id),
    'document',
  );
  unique(
    archive.documents.map(item => item.revisionId),
    'document revision',
  );
  unique(
    archive.knowledge.nodes.map(item => item.id),
    'knowledge node',
  );
  unique(
    archive.knowledge.aliases.map(item => item.id),
    'knowledge alias',
  );
  unique(
    archive.knowledge.relations.map(item => item.id),
    'knowledge relation',
  );
  unique(
    archive.evidence.assertions.map(item => item.id),
    'assertion',
  );
  unique(
    [...archive.evidence.anchors, ...archive.evidence.unresolved.anchors].map(item => item.id),
    'evidence',
  );
  unique(
    archive.moduleRecords.map(item => JSON.stringify([item.moduleId, item.key])),
    'module record',
  );
  unique(
    [...archive.evidence.mentions, ...archive.evidence.unresolved.mentions].map(item => JSON.stringify([item.evidenceId, item.nodeId])),
    'mention',
  );
  unique(
    [...archive.evidence.assertionEvidence, ...archive.evidence.unresolved.assertionEvidence].map(item =>
      JSON.stringify([item.assertionId, item.evidenceId]),
    ),
    'assertion evidence',
  );
  const documents = new Map(archive.documents.map(item => [item.id, item]));
  const nodes = new Set(archive.knowledge.nodes.map(item => item.id));
  const activeAnchors = new Set(archive.evidence.anchors.map(item => item.id));
  const unresolvedAnchors = new Set(archive.evidence.unresolved.anchors.map(item => item.id));
  const assertions = new Set(archive.evidence.assertions.map(item => item.id));
  const validatedAncestors = new Set<string>();
  for (const document of archive.documents) {
    if (validatedAncestors.has(document.id)) continue;
    const visited = new Set<string>([document.id]);
    let parent = document.parentId;
    while (parent !== null && !validatedAncestors.has(parent)) {
      if (visited.has(parent)) fail(400, 'INVALID_WORK_ARCHIVE', 'Document hierarchy contains a cycle');
      visited.add(parent);
      const target = documents.get(parent);
      if (!target) fail(400, 'INVALID_WORK_ARCHIVE', 'Document parent reference is missing');
      parent = target.parentId;
    }
    for (const id of visited) validatedAncestors.add(id);
  }
  for (const alias of archive.knowledge.aliases) {
    if (!nodes.has(alias.nodeId)) fail(400, 'INVALID_WORK_ARCHIVE', 'Alias references a missing node');
  }
  for (const relation of archive.knowledge.relations) {
    if (!nodes.has(relation.sourceId) || !nodes.has(relation.targetId))
      fail(400, 'INVALID_WORK_ARCHIVE', 'Relation references a missing node');
  }
  for (const anchor of archive.evidence.anchors) {
    const document = documents.get(anchor.documentId);
    if (
      !document ||
      document.revisionId !== anchor.revisionId ||
      anchor.toUtf16 <= anchor.fromUtf16 ||
      anchor.toUtf16 > document.markdown.length ||
      digest(document.markdown.slice(anchor.fromUtf16, anchor.toUtf16)) !== anchor.quoteSha256
    ) {
      fail(400, 'INVALID_WORK_ARCHIVE', 'Current evidence is not bound to the included manuscript revision');
    }
  }
  for (const mention of archive.evidence.mentions) {
    if (!nodes.has(mention.nodeId) || !activeAnchors.has(mention.evidenceId)) {
      fail(400, 'INVALID_WORK_ARCHIVE', 'Mention references missing current evidence or knowledge');
    }
  }
  for (const mention of archive.evidence.unresolved.mentions) {
    if (!nodes.has(mention.nodeId) || !unresolvedAnchors.has(mention.evidenceId)) {
      fail(400, 'INVALID_WORK_ARCHIVE', 'Unresolved mention references missing evidence or knowledge');
    }
  }
  for (const link of archive.evidence.assertionEvidence) {
    if (!assertions.has(link.assertionId) || !activeAnchors.has(link.evidenceId)) {
      fail(400, 'INVALID_WORK_ARCHIVE', 'Assertion link references missing current evidence or assertion');
    }
  }
  for (const link of archive.evidence.unresolved.assertionEvidence) {
    if (!assertions.has(link.assertionId) || !unresolvedAnchors.has(link.evidenceId)) {
      fail(400, 'INVALID_WORK_ARCHIVE', 'Unresolved assertion link references missing evidence or assertion');
    }
  }
  const links = new Set(
    [...archive.evidence.assertionEvidence, ...archive.evidence.unresolved.assertionEvidence].map(item =>
      JSON.stringify([item.assertionId, item.evidenceId]),
    ),
  );
  const anchorDocuments = new Map(
    [...archive.evidence.anchors, ...archive.evidence.unresolved.anchors].map(item => [item.id, item.documentId]),
  );
  for (const record of archive.moduleRecords) {
    if (record.moduleId === FACT_REVIEW_MODULE) {
      // Earlier values, roles and quotes are legitimate history; only the shape and the targets must hold.
      const parsed = factReviewRecord.safeParse(record.value);
      const targetsHeld =
        parsed.success &&
        assertions.has(record.key) &&
        parsed.data.reviews.every(review => {
          const documentId = anchorDocuments.get(review.evidenceId);
          return links.has(JSON.stringify([record.key, review.evidenceId])) && basisDocument(review.basis) === documentId;
        });
      if (!targetsHeld) fail(400, 'INVALID_WORK_ARCHIVE', 'Archive contains an invalid fact review record');
    }
    if (record.moduleId === VOCABULARY_MODULE) assertArchivedVocabulary(record.value, documents);
    if (isRetiredPublishingRecord(record.moduleId, record.key)) {
      fail(400, 'RETIRED_PUBLISHING_ARCHIVE_FORMAT', 'Archive contains a retired Publishing file record');
    }
    if (excludedRecord(record.moduleId, record.key, record.value)) {
      fail(400, 'INVALID_WORK_ARCHIVE', 'Archive contains reserved or sensitive module records');
    }
    if (record.moduleId === 'core.artifacts') {
      try {
        assertProjectPath(record.key);
      } catch {
        fail(400, 'INVALID_WORK_ARCHIVE', 'Archive contains an artifact with an unsupported project path');
      }
    }
    if (record.moduleId === 'publishing' && record.key === PUBLISHING_EPISODES_KEY) {
      try {
        if (Object.keys(record.value).some(key => key !== 'version' && key !== 'document')) throw new Error();
        parsePublishingEpisodesRecord(record.value as JsonObject);
      } catch {
        fail(400, 'INVALID_WORK_ARCHIVE', 'Archive contains an invalid Publishing episodes record');
      }
    }
  }
}
export function parseWorkArchive(value: unknown): WorkArchive {
  assertBounded(value);
  const parsed = workArchiveSchema.safeParse(value);
  if (!parsed.success) fail(400, 'INVALID_WORK_ARCHIVE', `Invalid codexia-work/v1 archive: ${parsed.error.issues[0]?.path.join('.')}`);
  validateGraph(parsed.data);
  return parsed.data;
}

function validateImportedStoryNotes(archive: WorkArchive): void {
  const documentKinds = new Map(archive.documents.map(({ id, kind }) => [id, kind]));
  for (const { moduleId, key, value } of archive.moduleRecords) {
    let notes: unknown;
    if (moduleId === CORE_DOCUMENT_PATHS && ['volume', 'chapter', 'scene'].includes(documentKinds.get(key) ?? '')) {
      const metadata = value.metadata;
      if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) notes = (metadata as JsonObject).notes;
    } else if (moduleId === 'core.artifacts' && value.deleted !== true && isStoryMetadataPath(key) && typeof value.content === 'string') {
      const text = value.encoding === 'base64' ? Buffer.from(value.content, 'base64').toString('utf8') : value.content;
      try {
        notes = parseStoryEntityMetadata(key, text)?.notes;
      } catch {
        // Unparseable YAML is not an identified Story entity for this notes-only check.
        continue;
      }
    }
    if (notes !== undefined && !isStructuredNotes(notes)) {
      fail(400, 'INVALID_WORK_ARCHIVE', 'Archive contains Story notes without typed blocks');
    }
  }
}

function checkSnapshotCount(count: number, maximum: number, label: string): void {
  if (count >= maximum) fail(413, 'WORK_ARCHIVE_LIMIT', `${label} exceeds the portable export limit`);
}
function checkCompleteGraphPages(rows: readonly { nodeId: KnowledgeNodeId }[], readLimit: number, label: string): void {
  const counts = new Map<KnowledgeNodeId, number>();
  for (const { nodeId } of rows) {
    const count = (counts.get(nodeId) ?? 0) + 1;
    checkSnapshotCount(count, readLimit, `${label} for knowledge node ${nodeId}`);
    counts.set(nodeId, count);
  }
}
async function* archiveAnchorBatches(reader: PersistenceReader, projectId: ProjectId): AsyncIterable<EvidenceAnchor[]> {
  const evidenceDocumentIds = await reader.listEvidenceDocumentIds(projectId, 1000);
  checkSnapshotCount(evidenceDocumentIds.length, 1000, 'Documents with retained evidence');
  const batchSize = 32;
  let batch: EvidenceAnchor[] = [];
  for (const documentId of evidenceDocumentIds) {
    const anchors = await reader.listDocumentEvidence(projectId, documentId, undefined, 500);
    checkSnapshotCount(anchors.length, 500, `Evidence for document ${documentId}`);
    for (const anchor of anchors) {
      batch.push(anchor);
      if (batch.length === batchSize) {
        yield batch;
        batch = [];
      }
    }
  }
  if (batch.length) yield batch;
}
const emptyUnresolved = (): WorkArchive['evidence']['unresolved'] => ({ anchors: [], mentions: [], assertionEvidence: [] });

/** Stored keys can exceed the archive bound; rank such sibling groups, keeping the listed (canonical) order. */
function portableOrderKeys(documents: readonly Document[]): ReadonlyMap<string, string> {
  const groups = new Map<DocumentId | null, Document[]>();
  for (const document of documents) groups.set(document.parentId, [...(groups.get(document.parentId) ?? []), document]);
  const ranked = new Map<string, string>();
  for (const siblings of groups.values()) {
    if (siblings.every(document => document.orderKey.length <= ORDER_KEY_MAX_LENGTH)) continue;
    for (const [index, document] of siblings.entries()) ranked.set(document.id, orderKeyAt(index + 1));
  }
  return ranked;
}

export async function exportWorkArchive(persistence: Persistence, projectId: ProjectId): Promise<WorkArchive> {
  return persistence.read(async reader => {
    const project = await reader.getProject(projectId);
    if (!project) fail(404, 'WORK_NOT_FOUND', 'Work was not found');
    const omittedRecords: string[] = [];
    const addSizeFloor = createExportSizeFloor();
    const documentReadLimit = archiveLimit('documents') + 1;
    const documentRows = await reader.listDocuments(projectId, undefined, documentReadLimit);
    checkSnapshotCount(documentRows.length, documentReadLimit, 'Documents');
    const orderKeys = portableOrderKeys(documentRows);
    const documents: WorkArchive['documents'] = [];
    const heads = documentRows.map(document => {
      if (!document.headRevisionId) fail(409, 'WORK_ARCHIVE_INCOMPLETE', 'A document has no canonical revision');
      return { documentId: document.id, revisionId: document.headRevisionId };
    });
    // Raw UTF-8 Markdown bytes are a lower bound of the final serialized archive.
    const markdownBytes = await reader.getDocumentHeadMarkdownBytes(projectId, heads);
    if (markdownBytes === null) fail(409, 'WORK_ARCHIVE_INCOMPLETE', 'A canonical manuscript revision is missing');
    if (markdownBytes > MAX_ARCHIVE_BYTES) failTooLarge();
    // Keep the exact size check below and batch body lookups in the same snapshot.
    const headBatchSize = 100;
    for (let offset = 0; offset < documentRows.length; offset += headBatchSize) {
      const batch = documentRows.slice(offset, offset + headBatchSize);
      const revisions = await reader.getDocumentHeadRevisions(projectId, heads.slice(offset, offset + headBatchSize));
      for (const [index, document] of batch.entries()) {
        const head = revisions[index];
        if (head?.documentId !== document.id || head.revisionId !== document.headRevisionId || !head.revision)
          fail(409, 'WORK_ARCHIVE_INCOMPLETE', 'A canonical manuscript revision is missing');
        const entry = {
          id: document.id,
          parentId: document.parentId,
          kind: document.kind,
          title: document.title,
          orderKey: orderKeys.get(document.id) ?? document.orderKey,
          markdown: head.revision.markdown,
          revisionId: head.revision.id,
        };
        addSizeFloor(entry);
        documents.push(entry);
      }
    }

    const nodeReadLimit = knowledgeLimit('nodes') + 1;
    const nodeRows = await reader.listAllKnowledgeNodes(projectId, nodeReadLimit);
    checkSnapshotCount(nodeRows.length, nodeReadLimit, 'Knowledge');
    const nodes: WorkArchive['knowledge']['nodes'] = nodeRows.map(({ id, type, name, attributes, status }) => ({
      id,
      type,
      name,
      attributes,
      status,
    }));
    addSizeFloor(nodes);
    const aliases = new Map<string, WorkArchive['knowledge']['aliases'][number]>();
    const relations = new Map<string, WorkArchive['knowledge']['relations'][number]>();
    const graphReadLimit = 1000;
    for await (const graph of reader.scanKnowledgeGraphBatches(
      projectId,
      nodeRows.map(node => node.id),
      { aliasesPerNode: graphReadLimit, relationsPerNode: graphReadLimit },
    )) {
      checkCompleteGraphPages(graph.aliases, graphReadLimit, 'Aliases');
      checkCompleteGraphPages(graph.relations, graphReadLimit, 'Relations');
      for (const {
        alias: { id, nodeId, surface, normalized, scope, status },
      } of graph.aliases) {
        const entry = { id, nodeId, surface, normalized, scope, status };
        if (!aliases.has(id)) addSizeFloor(entry);
        aliases.set(id, entry);
        checkSnapshotCount(aliases.size, knowledgeLimit('aliases') + 1, 'Aliases');
      }
      for (const {
        relation: { id, sourceId, targetId, type, attributes, validity, status },
      } of graph.relations) {
        const entry = { id, sourceId, targetId, type, attributes, validity, status };
        if (!relations.has(id)) addSizeFloor(entry);
        relations.set(id, entry);
        checkSnapshotCount(relations.size, knowledgeLimit('relations') + 1, 'Relations');
      }
    }

    const archiveAnchors: WorkArchive['evidence']['anchors'] = [];
    const mentions: WorkArchive['evidence']['mentions'] = [];
    const assertionEvidence: WorkArchive['evidence']['assertionEvidence'] = [];
    const unresolved = emptyUnresolved();
    const retained = { anchors: archiveAnchors, mentions, assertionEvidence };
    const { records: modules, omittedAuthorityModules } = await reader.listPortableModuleRecords(projectId);
    omittedRecords.push(...omittedAuthorityModules.map(moduleId => `${moduleId}:*`));
    checkSnapshotCount(omittedRecords.length, archiveLimit('omittedRecords') + 1, 'Omitted records');
    for (const omitted of omittedRecords) addSizeFloor(omitted);
    const moduleRecords: WorkArchive['moduleRecords'] = [];
    for await (const item of modules) {
      if (item.moduleId === 'core.portable.archive' && item.key === 'unresolved-evidence') {
        const decoded = unresolvedSchema.safeParse(item.value);
        if (!decoded.success) fail(409, 'WORK_ARCHIVE_INCOMPLETE', 'Retained unresolved evidence is invalid');
        addSizeFloor(decoded.data);
        unresolved.anchors.push(...decoded.data.anchors);
        unresolved.mentions.push(...decoded.data.mentions);
        unresolved.assertionEvidence.push(...decoded.data.assertionEvidence);
      } else if (omitPortableModuleRecord(item.moduleId, item.key, item.value)) {
        if (item.moduleId !== 'core.portable.archive') {
          const omitted = `${item.moduleId}:${item.key}`;
          omittedRecords.push(omitted);
          checkSnapshotCount(omittedRecords.length, archiveLimit('omittedRecords') + 1, 'Omitted records');
          addSizeFloor(omitted);
        }
      } else {
        const record = { moduleId: item.moduleId, key: item.key, value: item.value };
        moduleRecords.push(record);
        checkSnapshotCount(moduleRecords.length, archiveLimit('moduleRecords') + 1, 'Module records');
        addSizeFloor(record);
      }
    }
    await assertRetiredRecordsReplaced((moduleId, key) => reader.getModuleRecord(projectId, moduleId, key));
    const currentRevisions = new Map(documents.map(item => [item.id, item]));
    const linkReadLimits = { mentionsPerAnchor: 1000, assertionsPerAnchor: 200 };
    for await (const anchors of archiveAnchorBatches(reader, projectId)) {
      let index = 0;
      for await (const page of reader.scanEvidenceLinkPages(
        projectId,
        anchors.map(anchor => anchor.id),
        linkReadLimits,
      )) {
        const anchor = anchors[index++];
        if (!anchor || anchor.id !== page.evidenceId) fail(409, 'WORK_ARCHIVE_INCOMPLETE', 'Evidence pages do not match their anchors');
        const entry = {
          id: anchor.id,
          documentId: anchor.documentId,
          revisionId: anchor.revisionId,
          fromUtf16: anchor.fromUtf16,
          toUtf16: anchor.toUtf16,
          quoteSha256: anchor.quoteSha256,
          status: anchor.status,
        };
        const canonical = currentRevisions.get(anchor.documentId);
        const current =
          !!canonical &&
          entry.revisionId === canonical.revisionId &&
          entry.fromUtf16 < entry.toUtf16 &&
          entry.toUtf16 <= canonical.markdown.length &&
          digest(canonical.markdown.slice(entry.fromUtf16, entry.toUtf16)) === entry.quoteSha256;
        addSizeFloor(entry);
        const target = current ? retained : unresolved;
        const limit = current ? evidenceLimit : unresolvedLimit;
        target.anchors.push(entry);
        checkSnapshotCount(target.anchors.length, limit('anchors') + 1, 'Evidence anchors');
        checkSnapshotCount(page.mentions.length, linkReadLimits.mentionsPerAnchor, `Mentions for evidence ${anchor.id}`);
        for (const item of page.mentions) {
          const link = {
            evidenceId: item.evidenceId,
            nodeId: item.nodeId,
            status: item.status,
            source: item.source,
            confidence: item.confidence,
            extractorVersion: item.extractorVersion,
          };
          addSizeFloor(link);
          target.mentions.push(link);
          checkSnapshotCount(target.mentions.length, limit('mentions') + 1, 'Evidence mentions');
        }
        checkSnapshotCount(page.assertions.length, linkReadLimits.assertionsPerAnchor, `Assertion evidence for evidence ${anchor.id}`);
        for (const item of page.assertions) {
          const link = { assertionId: item.assertionId, evidenceId: item.evidenceId, role: item.role };
          addSizeFloor(link);
          target.assertionEvidence.push(link);
          checkSnapshotCount(target.assertionEvidence.length, limit('assertionEvidence') + 1, 'Assertion evidence');
        }
      }
      if (index !== anchors.length) fail(409, 'WORK_ARCHIVE_INCOMPLETE', 'Evidence pages do not match their anchors');
    }
    const assertionReadLimit = evidenceLimit('assertions') + 1;
    const assertionRows = await reader.listAssertions(projectId, assertionReadLimit);
    checkSnapshotCount(assertionRows.length, assertionReadLimit, 'Assertions');
    const assertions: WorkArchive['evidence']['assertions'] = assertionRows.map(item => ({
      id: item.id,
      proposition: item.proposition,
      modality: item.modality,
      perspective: item.perspective,
      narrativeTime: item.narrativeTime,
      confidence: item.confidence,
      status: item.status,
    }));
    addSizeFloor(assertions);
    const settings = safeSettings(project.settings, omittedRecords);
    checkSnapshotCount(omittedRecords.length, archiveLimit('omittedRecords') + 1, 'Omitted records');
    const result: WorkArchive = {
      format: WORK_ARCHIVE_FORMAT,
      project: { title: project.title, settings },
      documents: documents.sort((a, b) => a.id.localeCompare(b.id)),
      knowledge: {
        nodes: nodes.sort((a, b) => a.id.localeCompare(b.id)),
        aliases: [...aliases.values()].sort((a, b) => a.id.localeCompare(b.id)),
        relations: [...relations.values()].sort((a, b) => a.id.localeCompare(b.id)),
      },
      evidence: {
        anchors: archiveAnchors.sort((a, b) => a.id.localeCompare(b.id)),
        mentions: mentions.sort((a, b) => a.evidenceId.localeCompare(b.evidenceId) || a.nodeId.localeCompare(b.nodeId)),
        assertions,
        assertionEvidence: assertionEvidence.sort(
          (a, b) => a.assertionId.localeCompare(b.assertionId) || a.evidenceId.localeCompare(b.evidenceId),
        ),
        unresolved,
      },
      moduleRecords: moduleRecords.sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.key.localeCompare(b.key)),
      omittedRecords: omittedRecords.sort(),
    };
    assertBounded(result);
    return parseWorkArchive(result);
  });
}

function portableProjectId(archive: WorkArchive): { id: ProjectId; hash: string } {
  const serialized = canonicalJsonText(archive);
  const hash = digest(`codexia-work/v1-import\0${serialized}`);
  const id = (hash.slice(0, 8) +
    '-' +
    hash.slice(8, 12) +
    '-5' +
    hash.slice(13, 16) +
    '-a' +
    hash.slice(17, 20) +
    '-' +
    hash.slice(20, 32)) as ProjectId;
  return { id, hash };
}

/**
 * A source of the archived current Revision is verified like an evidence anchor. Another Revision has no body in the
 * archive, so its range cannot be checked and the import marks it as excluded.
 */
function assertArchivedVocabulary(value: unknown, documents: ReadonlyMap<string, WorkArchive['documents'][number]>): void {
  const parsed = vocabularyRecord.safeParse(value);
  if (!parsed.success) fail(400, 'INVALID_WORK_ARCHIVE', 'Archive contains an invalid vocabulary record');
  if ('removed' in parsed.data || !parsed.data.source || parsed.data.source.excluded) return;
  const { documentId, revisionId, fromUtf16, toUtf16, quoteSha256 } = parsed.data.source;
  const document = documents.get(documentId);
  if (document?.revisionId !== revisionId) return;
  let quote: string | undefined;
  try {
    quote = evidenceQuote(document.markdown, fromUtf16, toUtf16);
  } catch (error) {
    if (!(error instanceof PersistenceError)) throw error;
  }
  if (!(HIERARCHY_KINDS as readonly string[]).includes(document.kind) || quote === undefined || digest(quote) !== quoteSha256) {
    fail(400, 'INVALID_WORK_ARCHIVE', 'A vocabulary source does not match the included manuscript revision');
  }
}

/**
 * A vocabulary source follows its Revision into the new work. A range of an earlier Revision or of a removed document
 * has no body here, so it is marked instead of being re-anchored.
 */
function importedVocabulary(
  value: JsonObject,
  archivedRevisions: ReadonlyMap<string, string>,
  newRevisions: ReadonlyMap<string, RevisionId>,
): JsonObject {
  const entry = vocabularyRecord.parse(value);
  if ('removed' in entry || !entry.source) return value;
  const { documentId, revisionId } = entry.source;
  const imported = archivedRevisions.get(documentId) === revisionId ? newRevisions.get(documentId) : undefined;
  return { ...value, source: imported ? { ...entry.source, revisionId: imported } : { ...entry.source, excluded: true } };
}

/** Always import into a new, deterministically idempotent project; no overwrite route exists. */
function documentsInImportOrder(documents: WorkArchive['documents']): WorkArchive['documents'] {
  const documentById = new Map(documents.map(document => [document.id, document]));
  const originalIndexById = new Map(documents.map((document, index) => [document.id, index]));
  const passByDocumentId = new Map<string, number>();

  for (const document of documents) {
    if (passByDocumentId.has(document.id)) continue;

    const unresolved: WorkArchive['documents'] = [];
    let current: WorkArchive['documents'][number] | undefined = document;
    while (current && !passByDocumentId.has(current.id)) {
      unresolved.push(current);
      current = current.parentId === null ? undefined : documentById.get(current.parentId);
    }

    for (let index = unresolved.length - 1; index >= 0; index -= 1) {
      const child = unresolved[index];
      if (!child) fail(400, 'INVALID_WORK_ARCHIVE', 'Unable to resolve document hierarchy');
      if (child.parentId === null) {
        passByDocumentId.set(child.id, 0);
        continue;
      }

      const parentPass = passByDocumentId.get(child.parentId);
      const parentIndex = originalIndexById.get(child.parentId);
      const childIndex = originalIndexById.get(child.id);
      if (parentPass === undefined || parentIndex === undefined || childIndex === undefined) {
        fail(400, 'INVALID_WORK_ARCHIVE', 'Unable to resolve document hierarchy');
      }
      passByDocumentId.set(child.id, parentPass + Number(parentIndex > childIndex));
    }
  }

  const passBuckets: WorkArchive['documents'][] = [];
  for (const document of documents) {
    const pass = passByDocumentId.get(document.id);
    if (pass === undefined) fail(400, 'INVALID_WORK_ARCHIVE', 'Unable to resolve document hierarchy');
    const bucket = passBuckets[pass];
    if (bucket) bucket.push(document);
    else passBuckets[pass] = [document];
  }

  return passBuckets.flat();
}

export async function importWorkArchive(persistence: Persistence, payload: unknown, authorId: string): Promise<WorkImportResult> {
  if (typeof authorId !== 'string' || !authorId.trim()) fail(403, 'AUTHOR_REQUIRED', 'An authenticated author is required');
  const archive = parseWorkArchive(payload);
  validateImportedStoryNotes(archive);
  const target = portableProjectId(archive);
  const readReplay = async (reader: PersistenceReader): Promise<WorkImportResult | undefined> => {
    const existing = await reader.getProject(target.id);
    if (!existing) return undefined;
    const receipt = await reader.getModuleRecord(target.id, 'core.portable.archive', 'import-receipt');
    if (receipt?.value.payloadSha256 !== target.hash || receipt.value.archiveFormat !== WORK_ARCHIVE_FORMAT) {
      fail(409, 'WORK_IMPORT_CONFLICT', 'An existing project conflicts with this import identity');
    }
    return {
      project: existing,
      replayed: true,
      unresolvedAnchors: archive.evidence.unresolved.anchors.length,
      omittedRecords: archive.omittedRecords.length,
    };
  };
  let creatingProject = false;
  const result = await persistence
    .transaction(async tx => {
      const replay = await readReplay(tx);
      if (replay) return replay;
      const documents = documentsInImportOrder(archive.documents);
      creatingProject = true;
      const project = await tx.createProject({
        id: target.id,
        title: archive.project.title,
        settings: archive.project.settings as JsonObject,
      });
      creatingProject = false;
      const newRevisionByDocument = new Map<string, RevisionId>();
      for (const document of documents) {
        const created = await tx.createDocument({
          projectId: project.id,
          documentId: document.id as DocumentId,
          parentId: document.parentId as DocumentId | null,
          kind: document.kind,
          title: document.title,
          orderKey: document.orderKey,
          markdown: document.markdown,
          authorId,
          idempotencyKey: `portable:${target.hash}:${document.id}`,
        });
        newRevisionByDocument.set(document.id, created.revision.id);
      }
      for (const node of archive.knowledge.nodes)
        await tx.saveKnowledgeNode({
          projectId: project.id,
          id: node.id as KnowledgeNodeId,
          type: node.type,
          name: node.name,
          attributes: node.attributes as JsonObject,
          status: node.status,
          expectedVersion: null,
        });
      // Archived links are history: they may confirm a node that was retired afterwards.
      for (const alias of archive.knowledge.aliases)
        await tx.saveKnowledgeAlias(
          {
            projectId: project.id,
            id: alias.id as KnowledgeAliasId,
            nodeId: alias.nodeId as KnowledgeNodeId,
            surface: alias.surface,
            normalized: alias.normalized,
            scope: alias.scope,
            status: alias.status,
          },
          { preserveHistory: true },
        );
      for (const relation of archive.knowledge.relations)
        await tx.saveKnowledgeRelation({
          projectId: project.id,
          id: relation.id as KnowledgeRelationId,
          sourceId: relation.sourceId as KnowledgeNodeId,
          targetId: relation.targetId as KnowledgeNodeId,
          type: relation.type,
          attributes: relation.attributes as JsonObject,
          validity: relation.validity as JsonObject,
          status: relation.status,
          expectedVersion: null,
        });
      for (const anchor of archive.evidence.anchors) {
        const revisionId = newRevisionByDocument.get(anchor.documentId);
        if (!revisionId) throw new Error(`Archived anchor ${anchor.id} references a document without an imported revision`);
        await tx.saveEvidenceAnchor({
          projectId: project.id,
          id: anchor.id as EvidenceId,
          documentId: anchor.documentId as DocumentId,
          revisionId,
          fromUtf16: anchor.fromUtf16,
          toUtf16: anchor.toUtf16,
          quoteSha256: anchor.quoteSha256,
          status: anchor.status,
          expectedVersion: null,
        });
      }
      for (const mention of archive.evidence.mentions)
        await tx.saveMentionLink(
          {
            projectId: project.id,
            evidenceId: mention.evidenceId as EvidenceId,
            nodeId: mention.nodeId as KnowledgeNodeId,
            source: mention.source,
            confidence: mention.confidence,
            extractorVersion: mention.extractorVersion,
            status: mention.status,
          },
          { preserveHistory: true },
        );
      for (const assertion of archive.evidence.assertions)
        await tx.saveAssertion({
          projectId: project.id,
          id: assertion.id as AssertionId,
          proposition: assertion.proposition as JsonObject,
          modality: assertion.modality,
          perspective: assertion.perspective,
          narrativeTime: assertion.narrativeTime as JsonObject,
          confidence: assertion.confidence,
          status: assertion.status,
          expectedVersion: null,
        });
      for (const link of archive.evidence.assertionEvidence)
        await tx.linkAssertionEvidence({
          projectId: project.id,
          assertionId: link.assertionId as AssertionId,
          evidenceId: link.evidenceId as EvidenceId,
          role: link.role,
        });
      const archivedRevisions = new Map(archive.documents.map(({ id, revisionId }) => [id, revisionId]));
      for (const record of archive.moduleRecords) {
        const value = { ...record.value } as JsonObject;
        if (record.moduleId === 'core.knowledge-merge') {
          // Portable historical data cannot assert local authenticated audit provenance.
          delete value.auditActorId;
          delete value.appliedProjectVersion;
        }
        await tx.saveModuleRecord({
          projectId: project.id,
          moduleId: record.moduleId,
          key: record.key,
          value: record.moduleId === VOCABULARY_MODULE ? importedVocabulary(value, archivedRevisions, newRevisionByDocument) : value,
          expectedVersion: null,
        });
      }
      if (
        archive.evidence.unresolved.anchors.length ||
        archive.evidence.unresolved.mentions.length ||
        archive.evidence.unresolved.assertionEvidence.length
      ) {
        await tx.saveModuleRecord({
          projectId: project.id,
          moduleId: 'core.portable.archive',
          key: 'unresolved-evidence',
          value: archive.evidence.unresolved as unknown as JsonObject,
          expectedVersion: null,
        });
      }
      await tx.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.portable.archive',
        key: 'import-receipt',
        value: {
          payloadSha256: target.hash,
          archiveFormat: WORK_ARCHIVE_FORMAT,
          auditActorId: authorId,
          appliedProjectVersion: project.version + 1,
        },
        expectedVersion: null,
      });
      return {
        project,
        replayed: false,
        unresolvedAnchors: archive.evidence.unresolved.anchors.length,
        omittedRecords: archive.omittedRecords.length,
      };
    })
    .catch(async (error: unknown): Promise<WorkImportResult> => {
      if (!creatingProject || !(error instanceof PersistenceError) || error.code !== 'conflict') throw error;
      // A competing INSERT can only win by committing before PostgreSQL rejects ours.
      // The failed transaction has rolled back; validate its durable receipt on a fresh snapshot.
      const replay = await persistence.read(readReplay);
      if (!replay) throw error;
      return replay;
    });
  // PostgreSQL bumps the project version at COMMIT, after the transaction callback returns.
  const committed = await persistence.read(reader => reader.getProject(result.project.id));
  if (!committed) fail(503, 'WORK_IMPORT_INCOMPLETE', 'Committed project could not be read back');
  return { ...result, project: committed };
}
