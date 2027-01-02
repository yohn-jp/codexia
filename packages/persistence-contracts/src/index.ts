/** Stable persistence boundary shared by the application and database adapters. */

declare const idBrand: unique symbol;

export type Id<Tag extends string> = string & { readonly [idBrand]: Tag };

export type ProjectId = Id<'ProjectId'>;
export type DocumentId = Id<'DocumentId'>;
export type RevisionId = Id<'RevisionId'>;
export type KnowledgeNodeId = Id<'KnowledgeNodeId'>;
export type KnowledgeAliasId = Id<'KnowledgeAliasId'>;
export type KnowledgeRelationId = Id<'KnowledgeRelationId'>;
export type EvidenceId = Id<'EvidenceId'>;
export type AssertionId = Id<'AssertionId'>;
export type ChangeSetId = Id<'ChangeSetId'>;
export type ActorId = string;
export type IdempotencyKey = string;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface Project {
  id: ProjectId;
  title: string;
  settings: JsonObject;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Stable continuation position for the owner-facing project library. */
export interface ProjectPageCursor {
  updatedAt: string;
  id: ProjectId;
}

export interface CreateProjectCommand {
  id?: ProjectId;
  title: string;
  settings?: JsonObject;
  /** Additional user who creates the project; receives every permission on it in the same transaction. */
  memberUserId?: string;
}

export interface UpdateProjectCommand {
  projectId: ProjectId;
  expectedVersion: number;
  title?: string;
  settings?: JsonObject;
}

/** Metadata mutations preserve immutable body revisions. */
export interface UpdateDocumentCommand {
  projectId: ProjectId;
  documentId: DocumentId;
  expectedVersion: number;
  parentId?: DocumentId | null;
  title?: string;
  orderKey?: string;
  /** 1-based place among the active siblings; renumbers them atomically. Excludes `orderKey`. */
  position?: number;
}

/** A metadata update result. `renumbered` lists the other documents whose version this update advanced by placing siblings. */
export type UpdatedDocument = Document & { renumbered?: { id: DocumentId; version: number }[] };

export interface DeleteDocumentCommand {
  projectId: ProjectId;
  documentId: DocumentId;
  expectedVersion: number;
}

/** Durable module data; caches remain outside this authoritative record store. */
export interface ModuleRecord {
  projectId: ProjectId;
  moduleId: string;
  key: string;
  value: JsonObject;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface SaveModuleRecordCommand {
  projectId: ProjectId;
  moduleId: string;
  key: string;
  value: JsonObject;
  expectedVersion: number | null;
}

export type DocumentKind = string;

export interface Document {
  id: DocumentId;
  projectId: ProjectId;
  parentId: DocumentId | null;
  kind: DocumentKind;
  title: string;
  orderKey: string;
  headRevisionId: RevisionId | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentRevision {
  id: RevisionId;
  projectId: ProjectId;
  documentId: DocumentId;
  parentRevisionId: RevisionId | null;
  markdown: string;
  sha256: string;
  authorId: ActorId;
  createdAt: string;
}

/** Offsets are UTF-16 code units measured against the same immutable base revision. */
export interface TextChange {
  fromUtf16: number;
  toUtf16: number;
  insert: string;
}

export function splitsUtf16SurrogatePair(text: string, offset: number): boolean {
  const previous = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

export function assertRevisionUtf16Boundary(text: string, offset: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length)
    throw new PersistenceError('validation', 'Text offset is outside the revision');
  if (splitsUtf16SurrogatePair(text, offset)) {
    throw new PersistenceError('validation', 'Text offset splits a UTF-16 surrogate pair');
  }
}

/** The text of an evidence range: non-empty, inside the revision and never splitting a surrogate pair. */
export function evidenceQuote(markdown: string, fromUtf16: number, toUtf16: number): string {
  assertRevisionUtf16Boundary(markdown, fromUtf16);
  assertRevisionUtf16Boundary(markdown, toUtf16);
  if (fromUtf16 >= toUtf16) throw new PersistenceError('validation', 'Evidence anchors require a non-empty UTF-16 range');
  return markdown.slice(fromUtf16, toUtf16);
}

/**
 * The edit between two bodies whose exact changes were not recorded (restore, full-content write).
 * Evidence outside the returned range keeps its position.
 */
export function textReplacementChanges(before: string, after: string): TextChange[] {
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

/** Replay sorted, non-overlapping edits against their immutable base revision. */
export function replayDocumentTextChanges(markdown: string, changes: readonly TextChange[]): string {
  const result: string[] = [];
  let previousEnd = 0;
  for (const change of changes) {
    if (!Number.isInteger(change.fromUtf16) || !Number.isInteger(change.toUtf16) || change.fromUtf16 > change.toUtf16) {
      throw new PersistenceError('validation', 'Text changes must use non-negative integer ranges');
    }
    if (change.fromUtf16 < previousEnd) throw new PersistenceError('validation', 'Text changes must be sorted and non-overlapping');
    assertRevisionUtf16Boundary(markdown, change.fromUtf16);
    assertRevisionUtf16Boundary(markdown, change.toUtf16);
    result.push(markdown.slice(previousEnd, change.fromUtf16), change.insert);
    previousEnd = change.toUtf16;
  }
  result.push(markdown.slice(previousEnd));
  return result.join('');
}

export interface CreateDocumentCommand {
  projectId: ProjectId;
  documentId?: DocumentId;
  parentId?: DocumentId | null;
  kind: DocumentKind;
  title: string;
  orderKey: string;
  /** Derive an append key from the active same-parent siblings under the project transaction lock. */
  appendToEnd?: boolean;
  markdown: string;
  authorId: ActorId;
  idempotencyKey: IdempotencyKey;
}

export interface SaveDocumentCommand {
  projectId: ProjectId;
  documentId: DocumentId;
  baseRevisionId: RevisionId;
  /** Sorted, non-overlapping edits against baseRevisionId. */
  changes: readonly TextChange[];
  /** Lowercase SHA-256 of the resulting UTF-8 Markdown body. */
  resultingSha256: string;
  authorId: ActorId;
  clientId: string;
  idempotencyKey: IdempotencyKey;
}

export interface RestoreDocumentRevisionCommand {
  projectId: ProjectId;
  documentId: DocumentId;
  /** The current head that the caller observed. */
  baseRevisionId: RevisionId;
  /** Restore by creating a new revision whose body is copied from this revision. */
  sourceRevisionId: RevisionId;
  authorId: ActorId;
  idempotencyKey: IdempotencyKey;
}

export interface DocumentWriteResult {
  document: Document;
  revision: DocumentRevision;
  /** Project Version after the committed operation, when this receipt predates version recording. */
  projectVersion?: number;
  replayed: boolean;
}

export interface DocumentRevisionPage {
  revisions: readonly DocumentRevision[];
  nextBefore: string | null;
}

/** One history entry without its body. `preview` is at most the first 701 characters of the Markdown. */
export type DocumentRevisionSummary = Omit<DocumentRevision, 'markdown'> & { preview: string };

export interface DocumentRevisionSummaryPage {
  revisions: readonly DocumentRevisionSummary[];
  nextBefore: string | null;
}

export interface DocumentRevisionKey {
  documentId: DocumentId;
  revisionId: RevisionId;
}

export interface DocumentHeadRevisionLookup extends DocumentRevisionKey {
  revision: DocumentRevision | null;
}

export interface DocumentHeadRevisionHash extends DocumentRevisionKey {
  sha256: string | null;
}

export interface DocumentHeadRevisionText extends DocumentHeadRevisionHash {
  /** Null when the revision is missing or its body does not contain the requested text. */
  markdown: string | null;
}

export const KNOWLEDGE_NODE_STATUSES = ['proposed', 'confirmed', 'retired'] as const;
export const KNOWLEDGE_ALIAS_STATUSES = ['proposed', 'confirmed', 'ambiguous', 'retired'] as const;
export const KNOWLEDGE_RELATION_STATUSES = ['proposed', 'confirmed', 'rejected', 'retired'] as const;
export type KnowledgeNodeStatus = (typeof KNOWLEDGE_NODE_STATUSES)[number];
export type KnowledgeAliasStatus = (typeof KNOWLEDGE_ALIAS_STATUSES)[number];
export type KnowledgeRelationStatus = (typeof KNOWLEDGE_RELATION_STATUSES)[number];

export interface KnowledgeNode {
  id: KnowledgeNodeId;
  projectId: ProjectId;
  type: string;
  name: string;
  attributes: JsonObject;
  status: KnowledgeNodeStatus;
  version: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeNodeSearch {
  query?: string;
  type?: string;
  status?: KnowledgeNodeStatus;
  after?: { name: string; id: KnowledgeNodeId };
  limit: number;
}

export interface SaveKnowledgeNodeCommand {
  projectId: ProjectId;
  id: KnowledgeNodeId;
  type: string;
  name: string;
  attributes: JsonObject;
  status: KnowledgeNodeStatus;
  /** null creates; an integer updates only that observed version. */
  expectedVersion: number | null;
}

export interface KnowledgeAlias {
  id: KnowledgeAliasId;
  projectId: ProjectId;
  nodeId: KnowledgeNodeId;
  surface: string;
  normalized: string;
  scope: string | null;
  status: KnowledgeAliasStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SaveKnowledgeAliasCommand {
  projectId: ProjectId;
  id: KnowledgeAliasId;
  nodeId: KnowledgeNodeId;
  surface: string;
  normalized: string;
  scope: string | null;
  status: KnowledgeAliasStatus;
}

export interface KnowledgeRelation {
  id: KnowledgeRelationId;
  projectId: ProjectId;
  sourceId: KnowledgeNodeId;
  targetId: KnowledgeNodeId;
  type: string;
  attributes: JsonObject;
  validity: JsonObject;
  status: KnowledgeRelationStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface SaveKnowledgeRelationCommand {
  projectId: ProjectId;
  id: KnowledgeRelationId;
  sourceId: KnowledgeNodeId;
  targetId: KnowledgeNodeId;
  type: string;
  attributes: JsonObject;
  validity: JsonObject;
  status: KnowledgeRelationStatus;
  /** null creates; an integer updates only that observed version. */
  expectedVersion: number | null;
}

export const EVIDENCE_STATUSES = ['proposed', 'confirmed', 'needs_review', 'orphaned'] as const;
export const MENTION_STATUSES = ['proposed', 'confirmed', 'ambiguous', 'rejected'] as const;
export const ASSERTION_STATUSES = ['proposed', 'confirmed', 'rejected', 'retired'] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];
export type MentionStatus = (typeof MENTION_STATUSES)[number];
export type AssertionStatus = (typeof ASSERTION_STATUSES)[number];

/** A text anchor is a revision-bound evidence location, not a semantic conclusion. */
export interface EvidenceAnchor {
  id: EvidenceId;
  projectId: ProjectId;
  documentId: DocumentId;
  revisionId: RevisionId;
  fromUtf16: number;
  toUtf16: number;
  quoteSha256: string;
  status: EvidenceStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface SaveEvidenceAnchorCommand {
  projectId: ProjectId;
  id: EvidenceId;
  documentId: DocumentId;
  revisionId: RevisionId;
  fromUtf16: number;
  toUtf16: number;
  quoteSha256: string;
  status: EvidenceStatus;
  /** null creates; an integer updates only that observed version. */
  expectedVersion: number | null;
}

export interface EvidenceAnchorHistory {
  evidenceId: EvidenceId;
  revisionId: RevisionId;
  fromUtf16: number;
  toUtf16: number;
  status: EvidenceStatus;
  recordedAt: string;
}

export interface MentionLink {
  projectId: ProjectId;
  evidenceId: EvidenceId;
  nodeId: KnowledgeNodeId;
  status: MentionStatus;
  source: string;
  confidence: number | null;
  extractorVersion: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Server-side only; never part of a command, so ChangeSet operations cannot carry it.
 * `preserveHistory` lets archive import and Knowledge merge carry over an existing confirmed link
 * whose node was retired or whose document was deleted afterwards.
 */
export interface KnowledgeLinkWriteOptions {
  preserveHistory?: boolean;
}

export interface SaveMentionLinkCommand {
  projectId: ProjectId;
  evidenceId: EvidenceId;
  nodeId: KnowledgeNodeId;
  status: MentionStatus;
  source: string;
  confidence: number | null;
  extractorVersion: string | null;
}

export interface Assertion {
  id: AssertionId;
  projectId: ProjectId;
  proposition: JsonObject;
  modality: string;
  perspective: string;
  narrativeTime: JsonObject;
  confidence: number | null;
  status: AssertionStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface SaveAssertionCommand {
  projectId: ProjectId;
  id: AssertionId;
  proposition: JsonObject;
  modality: string;
  perspective: string;
  narrativeTime: JsonObject;
  confidence: number | null;
  status: AssertionStatus;
  /** null creates; an integer updates only that observed version. */
  expectedVersion: number | null;
}

export const EVIDENCE_ROLES = ['supports', 'contradicts', 'quotes', 'context'] as const;
export type EvidenceRole = (typeof EVIDENCE_ROLES)[number];

export interface AssertionEvidence {
  projectId: ProjectId;
  assertionId: AssertionId;
  evidenceId: EvidenceId;
  role: EvidenceRole;
  createdAt: string;
}

export interface LinkAssertionEvidenceCommand {
  projectId: ProjectId;
  assertionId: AssertionId;
  evidenceId: EvidenceId;
  role: EvidenceRole;
}

export type ChangeSetStatus = 'proposed' | 'approved' | 'applied' | 'rejected';

export type ChangeSetResource =
  | 'document'
  | 'module_record'
  | 'knowledge_node'
  | 'knowledge_alias'
  | 'knowledge_relation'
  | 'evidence_anchor'
  | 'mention_link'
  | 'assertion'
  | 'assertion_evidence';

export interface ChangeSetReadSetEntry {
  resource: ChangeSetResource;
  id: string;
  /** null asserts absence; unversioned link records use 1 to assert presence. */
  expectedVersion: number | null;
  /** Used with document resources to bind the exact observed body. */
  expectedRevisionId?: RevisionId | null;
}

/** The declared set of identities written by the ChangeSet operations. */
export interface ChangeSetWriteSetEntry {
  resource: ChangeSetResource;
  id: string;
}

export interface ChangeSetProvenance {
  source: string;
  actorId: ActorId | null;
  details: JsonObject;
}

export const HIERARCHY_REORDER_SOURCE = 'native-hierarchy-reorder';
export const HIERARCHY_UPDATE_SOURCE = 'native-hierarchy-update';
export const HIERARCHY_DELETE_SOURCE = 'native-hierarchy-delete';
export const HIERARCHY_CREATE_SOURCE = 'native-hierarchy-create';
export const NOTE_CHANGESET_SOURCE = 'native-note-change';
export const CORE_DOCUMENT_PATHS = 'core.document-paths';
export const PUBLISHING_CHANGESET_SOURCE = 'publishing.native';
export const STORY_CHANGESET_SOURCE = 'native-story-change';
export const STORY_ARTIFACTS = 'core.artifacts';
/** A ChangeSet registered by an optional module other than Story. */
export const MODULE_CHANGESET_SOURCE = 'native-module-change';
/** One versioned vocabulary record saved or removed for the author. */
export const SCRATCH_CHANGESET_SOURCE = 'native-scratch-capture';
export const VOCABULARY_CHANGESET_SOURCE = 'native-vocabulary-change';

interface HierarchyParentReference {
  readonly documentId: DocumentId;
  readonly lookupId: string;
}

/** Fixed parent identities and the author-facing ID for an approved hierarchy create. */
export type HierarchyDocumentCreate =
  | { kind: 'volume'; logicalId: string }
  | { kind: 'chapter'; logicalId: string; volume: HierarchyParentReference }
  | { kind: 'scene'; logicalId: string; volume: HierarchyParentReference; chapter: HierarchyParentReference };

export function hierarchyDocumentPaths(scope: HierarchyDocumentCreate): HierarchyPathMapping {
  if (scope.kind === 'volume') return { metadataPath: `plot/volumes/${scope.logicalId}/volume.yaml` };
  const volumePath = `plot/volumes/${scope.volume.lookupId}`;
  if (scope.kind === 'chapter') return { metadataPath: `${volumePath}/chapters/${scope.logicalId}/chapter.yaml` };
  const { lookupId: chapter } = scope.chapter;
  return {
    metadataPath: `${volumePath}/chapters/${chapter}/scenes/${scope.logicalId}.yaml`,
    manuscriptPath: `manuscript/${scope.volume.lookupId}/${chapter}/${scope.logicalId}.md`,
  };
}

export interface HierarchyPathMapping {
  metadataPath: string;
  manuscriptPath?: string;
}

/** Where a hierarchy document without a path record is projected. Documents of other kinds have no metadata file. */
export function unrecordedHierarchyPaths(
  document: Document,
  parentId: DocumentId | undefined,
  grandparentId: DocumentId | undefined,
): HierarchyPathMapping | undefined {
  if (document.kind === 'volume') return { metadataPath: `plot/volumes/${document.id}/volume.yaml` };
  if (document.kind === 'chapter') return { metadataPath: `plot/volumes/${parentId ?? 'root'}/chapters/${document.id}/chapter.yaml` };
  if (document.kind !== 'scene') return undefined;
  return {
    metadataPath: `plot/volumes/${grandparentId ?? 'root'}/chapters/${parentId ?? 'root'}/scenes/${document.id}.yaml`,
    manuscriptPath: `documents/${document.id}.md`,
  };
}

export interface SaveHierarchyPathMappingCommand extends HierarchyPathMapping {
  projectId: ProjectId;
  documentId: DocumentId;
  metadata: JsonObject;
}

/** One Story-owned source file. `content: null` removes it; hierarchy metadata is not stored here. */
export interface SaveStoryArtifactCommand {
  projectId: ProjectId;
  path: string;
  content: string | null;
  expectedVersion: number | null;
}

/** One UTF-8 state file owned by an optional module. `content: null` removes it. */
export interface SaveModuleArtifactCommand extends SaveStoryArtifactCommand {
  moduleId: string;
}

/** One new Scratch note or attachment below `meta/scratch/`. Attachments stay base64 in the same record format. */
export interface SaveScratchFileCommand {
  projectId: ProjectId;
  path: string;
  content: string;
  encoding: 'utf8' | 'base64';
  expectedVersion: number | null;
}

/** Story attributes of one hierarchy document. Its title, parent, order and revision stay on the document. */
export interface SaveStoryHierarchyMetadataCommand extends SaveHierarchyPathMappingCommand {
  expectedVersion: number | null;
}

/** Existing unchanged paths remain readable/editable; only newly claimed paths require reservation checks. */
export function claimedHierarchyPaths(paths: HierarchyPathMapping, previous?: JsonObject): string[] {
  return [
    paths.metadataPath !== previous?.metadataPath ? paths.metadataPath : undefined,
    paths.manuscriptPath !== previous?.manuscriptPath ? paths.manuscriptPath : undefined,
  ].filter((path): path is string => path !== undefined);
}

/** Retained mappings reserve both kinds of path, independently of their document's active state. */
export async function assertHierarchyPathReservations(
  mappings: readonly ModuleRecord[],
  paths: readonly string[],
  isActive: (documentId: DocumentId) => boolean | Promise<boolean>,
  documentId?: DocumentId,
): Promise<void> {
  for (const mapping of mappings) {
    if (mapping.key === documentId) continue;
    const path = paths.find(path => mapping.value.metadataPath === path || mapping.value.manuscriptPath === path);
    if (!path) continue;
    const active = await isActive(mapping.key as DocumentId);
    throw new PersistenceError(
      'conflict',
      active ? 'The hierarchy path already exists' : 'The hierarchy path is reserved by retained document history',
      { resource: active ? 'hierarchy_path_exists' : 'hierarchy_path_reserved', id: path },
    );
  }
}

export function storyMetadata(mapping: JsonObject | undefined): JsonObject {
  const metadata = mapping?.metadata;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
}

export function storyDocumentId(document: Document, metadata: JsonObject): string {
  return typeof metadata.id === 'string' ? metadata.id : document.id;
}

/** Author-owned review history, used by direct owner and typed ChangeSet writes. */
export const FACT_REVIEW_MODULE = 'core.fact-reviews';
export type FactReview = { evidenceId: string; basis: string; decision: 'revise' | 'checked' | 'keep' };
export interface SaveFactReviewsCommand {
  projectId: ProjectId;
  assertionId: AssertionId;
  reviews: readonly FactReview[];
  expectedVersion: number | null;
}

export type ChangeSetOperation =
  | { type: 'document.update'; command: UpdateDocumentCommand }
  | { type: 'document.delete'; command: DeleteDocumentCommand }
  | { type: 'module.record.save'; command: SaveModuleRecordCommand }
  | { type: 'story.artifact.save'; command: SaveStoryArtifactCommand }
  | { type: 'module.artifact.save'; command: SaveModuleArtifactCommand }
  | { type: 'story.hierarchy.save'; command: SaveStoryHierarchyMetadataCommand }
  | { type: 'scratch.file.save'; command: SaveScratchFileCommand }
  | { type: 'document.create'; command: CreateDocumentCommand; hierarchy?: HierarchyDocumentCreate }
  | { type: 'document.save'; command: SaveDocumentCommand }
  | { type: 'document.restore'; command: RestoreDocumentRevisionCommand }
  | { type: 'knowledge.node.save'; command: SaveKnowledgeNodeCommand }
  | { type: 'knowledge.alias.save'; command: SaveKnowledgeAliasCommand }
  | { type: 'knowledge.relation.save'; command: SaveKnowledgeRelationCommand }
  | { type: 'evidence.anchor.save'; command: SaveEvidenceAnchorCommand }
  | { type: 'evidence.mention.save'; command: SaveMentionLinkCommand }
  | { type: 'evidence.assertion.save'; command: SaveAssertionCommand }
  | { type: 'evidence.assertion.link'; command: LinkAssertionEvidenceCommand }
  | { type: 'evidence.fact-review.save'; command: SaveFactReviewsCommand }
  | { type: 'knowledge.merge'; command: KnowledgeMergeChangeCommand };

/** Server-derived immutable proposal payload for one atomic Knowledge merge. */
export interface KnowledgeMergeChangeCommand {
  projectId: ProjectId;
  sourceId: KnowledgeNodeId;
  targetId: KnowledgeNodeId;
  projectVersion: number;
  previewDigest: string;
  actorId: ActorId;
  origin: 'author' | 'external-agent';
  auditId: string;
  generatedAliasId: KnowledgeAliasId;
  plan: JsonObject;
}

export type CoauthorAudit = { mode: 'coauthor'; clientId: string; subject: string; grantRevision: number; appliedProjectVersion: number };

export interface ProposeKnowledgeMergeCommand {
  projectId: ProjectId;
  sourceId: KnowledgeNodeId;
  targetId: KnowledgeNodeId;
  projectVersion: number;
  previewDigest: string;
  actorId: ActorId;
  origin: 'author' | 'external-agent';
  idempotencyKey: IdempotencyKey;
  coauthorAudit?: CoauthorAudit;
}

export interface KnowledgeMergeResult {
  target: KnowledgeNode;
  source: KnowledgeNode;
  auditId: string;
}

export interface ChangeSet {
  id: ChangeSetId;
  projectId: ProjectId;
  authorId: ActorId;
  status: ChangeSetStatus;
  operations: readonly ChangeSetOperation[];
  readSet: readonly ChangeSetReadSetEntry[];
  writeSet: readonly ChangeSetWriteSetEntry[];
  provenance: ChangeSetProvenance;
  version: number;
  idempotencyKey: IdempotencyKey;
  createdAt: string;
  approvedAt: string | null;
  approvedBy: ActorId | null;
  appliedAt: string | null;
  rejectedAt: string | null;
  rejectedBy: ActorId | null;
}

export interface CreateChangeSetCommand {
  id?: ChangeSetId;
  projectId: ProjectId;
  authorId: ActorId;
  idempotencyKey: IdempotencyKey;
  operations: readonly ChangeSetOperation[];
  /** Preconditions are rechecked while applying the approved ChangeSet. */
  readSet: readonly ChangeSetReadSetEntry[];
  /** Must exactly match the resource identities targeted by operations. */
  writeSet: readonly ChangeSetWriteSetEntry[];
  provenance: ChangeSetProvenance;
}

export interface ChangeSetResult {
  changeSet: ChangeSet;
  replayed: boolean;
}

export type ChangeSetOperationResult =
  | DocumentWriteResult
  | Document
  | ModuleRecord
  | KnowledgeNode
  | KnowledgeAlias
  | KnowledgeRelation
  | EvidenceAnchor
  | MentionLink
  | Assertion
  | AssertionEvidence
  | KnowledgeMergeResult;

export interface ChangeSetApplicationResult {
  changeSet: ChangeSet;
  results: readonly ChangeSetOperationResult[];
  beforeProjectVersion?: number;
  afterProjectVersion?: number;
  replayed: boolean;
}

export interface KnowledgeGraphBatchLimits {
  aliasesPerNode: number;
  relationsPerNode: number;
}

export interface KnowledgeProjectionBatchLimits extends KnowledgeGraphBatchLimits {
  mentionsPerNode: number;
  assertionsPerAnchor: number;
}

export interface KnowledgeGraphBatch {
  aliases: readonly { nodeId: KnowledgeNodeId; alias: KnowledgeAlias }[];
  relations: readonly { nodeId: KnowledgeNodeId; relation: KnowledgeRelation }[];
}

export interface KnowledgeProjectionBatch extends KnowledgeGraphBatch {
  mentions: readonly MentionLink[];
  anchors: readonly EvidenceAnchor[];
  revisions: readonly DocumentRevision[];
  assertionEvidence: readonly { evidenceId: EvidenceId; link: AssertionEvidence }[];
  assertions: readonly Assertion[];
}

export interface EvidenceLinkPage {
  evidenceId: EvidenceId;
  mentions: readonly MentionLink[];
  assertions: readonly AssertionEvidence[];
}

export interface OpenWorkExportRows {
  project: Project;
  documents: Document & { deletedAt: string | null };
  revisions: DocumentRevision;
  nodes: KnowledgeNode;
  aliases: KnowledgeAlias;
  relations: KnowledgeRelation;
  anchors: EvidenceAnchor;
  mentions: MentionLink;
  assertions: Assertion;
  assertionEvidence: AssertionEvidence & { assertionId: AssertionId };
  moduleRecords: ModuleRecord;
  omittedAuthority: { count: number };
}

export interface ProjectAuditTarget {
  resource: string;
  id: string;
}

export interface ProjectAuditEntry {
  id: string;
  source: 'edit-operation' | 'native-change-set' | 'owner-operation' | 'core-proposal';
  operation: string;
  actorKind: 'owner' | 'external-agent' | 'unknown';
  /** The actor is an additional user, who is neither of the kinds above. */
  actorMember?: true;
  /** Recorded proposal origin, separate from the actor applying the change. */
  proposer?: { actorId: string; clientId?: string };
  actorId: string | null;
  clientId: string | null;
  occurredAt: string | null;
  targets: readonly ProjectAuditTarget[];
  beforeVersion: number | null;
  afterVersion: number | null;
  documentId: string | null;
  baseRevisionId: string | null;
  revisionId: string | null;
  changeSetId: string | null;
  proposalId: string | null;
}

export type ProjectAuditCursor = readonly [sortAt: string, id: string];

export interface ProjectAuditPage {
  entries: readonly ProjectAuditEntry[];
  nextCursor: string | null;
}

export interface RecordProjectAuditCommand {
  projectId: ProjectId;
  actorId: string;
  operation: string;
  targets: readonly ProjectAuditTarget[];
  beforeVersion: number | null;
  afterVersion: number;
}

/** Immutable ordering key for the two existing review authorities. */
export interface ReviewReference {
  kind: 'core-proposal' | 'native-change-set';
  id: string;
  createdAt: string;
}

export interface PersistenceReader {
  listReviewReferences(
    projectId: ProjectId,
    moduleId: string,
    limit: number,
    privateVisible: boolean,
    after?: ReviewReference,
  ): Promise<readonly ReviewReference[]>;
  listProjectAudit(projectId: ProjectId, limit: number, cursor?: ProjectAuditCursor): Promise<ProjectAuditPage>;
  /** Iterate one export section in stable order. Each sibling group follows listDocuments order. */
  scanOpenWorkExport?<K extends keyof OpenWorkExportRows>(
    projectId: ProjectId,
    section: K,
    maximumRowBytes: number,
  ): AsyncIterable<OpenWorkExportRows[K]>;
  getModuleRecord(projectId: ProjectId, moduleId: string, key: string): Promise<ModuleRecord | undefined>;
  /** Records for the given keys in one read; absent keys are left out and order is unspecified. */
  getModuleRecords(projectId: ProjectId, moduleId: string, keys: readonly string[]): Promise<readonly ModuleRecord[]>;
  listModuleRecords(projectId: ProjectId, moduleId?: string): Promise<readonly ModuleRecord[]>;
  /** Portable exchange excludes internal authority payloads at the SQL boundary.
   * `authorityModuleReadLimit` caps the distinct omitted module ids that are returned.
   */
  listPortableModuleRecords(
    projectId: ProjectId,
    authorityModuleReadLimit: number,
  ): Promise<{ records: AsyncIterable<ModuleRecord>; omittedAuthorityModules: readonly string[] }>;
  getProject(projectId: ProjectId): Promise<Project | undefined>;
  /** Recent-project keyset page; `limit` includes the optional lookahead row. `ids` restricts the set before paging. */
  listProjectPage?(limit: number, after?: ProjectPageCursor, ids?: readonly ProjectId[]): Promise<readonly Project[]>;
  getDocument(projectId: ProjectId, documentId: DocumentId): Promise<Document | undefined>;
  listDocuments(projectId: ProjectId, parentId?: DocumentId | null, limit?: number): Promise<readonly Document[]>;
  getRevision(
    projectId: ProjectId,
    documentId: DocumentId,
    revisionId: RevisionId,
    throughHead?: RevisionId,
  ): Promise<DocumentRevision | undefined>;
  /** Resolve exact document/revision pairs in input order within the project scope. */
  getDocumentHeadRevisions(projectId: ProjectId, heads: readonly DocumentRevisionKey[]): Promise<readonly DocumentHeadRevisionLookup[]>;
  /** Total Markdown bytes of the exact requested pairs, or null if any is missing; does not return bodies. */
  getDocumentHeadMarkdownBytes(projectId: ProjectId, heads: readonly DocumentRevisionKey[]): Promise<number | null>;
  /** Resolve the hashes of exact pairs in input order without requesting revision bodies. */
  getDocumentHeadRevisionHashes(projectId: ProjectId, heads: readonly DocumentRevisionKey[]): Promise<readonly DocumentHeadRevisionHash[]>;
  /** Like `getDocumentHeadRevisionHashes`, with the body of each revision that contains `text` code point for code point. */
  getDocumentHeadRevisionsContaining(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
    text: string,
  ): Promise<readonly DocumentHeadRevisionText[]>;
  /** A document's history, newest first, without the bodies. */
  listRevisions(projectId: ProjectId, documentId: DocumentId, limit: number, before?: string): Promise<DocumentRevisionSummaryPage>;
  /** Full revisions of the ancestry of one head, in the order and with the cursor of `listRevisions`. */
  listRevisionsThroughHead(
    projectId: ProjectId,
    documentId: DocumentId,
    limit: number,
    throughHead: RevisionId,
    before?: string,
  ): Promise<DocumentRevisionPage>;
  /** Globally bounded metadata from the ancestry of the supplied immutable heads, in input-document order for timestamp ties. */
  listProjectRevisionHistory(
    projectId: ProjectId,
    heads: readonly DocumentRevisionKey[],
    limit: number,
  ): Promise<readonly Pick<DocumentRevision, 'id' | 'documentId' | 'createdAt'>[]>;
  getKnowledgeNode(projectId: ProjectId, nodeId: KnowledgeNodeId): Promise<KnowledgeNode | undefined>;
  listKnowledgeNodes(projectId: ProjectId, limit?: number): Promise<readonly KnowledgeNode[]>;
  /** Bounded stable Knowledge browse; aliases are searched only within this project and node. */
  searchKnowledgeNodes?(projectId: ProjectId, search: KnowledgeNodeSearch): Promise<readonly KnowledgeNode[]>;
  /** Export-only complete canonical scope, including retired nodes. */
  listAllKnowledgeNodes(projectId: ProjectId, limit?: number): Promise<readonly KnowledgeNode[]>;
  /** Export-only project assertion inventory, including unlinked assertions. */
  listAssertions(projectId: ProjectId, limit?: number): Promise<readonly Assertion[]>;
  /**
   * Knowledge merge candidate read: Assertions whose proposition or narrativeTime holds the node id at any depth
   * (including array elements) or whose perspective equals it, in id order after `afterId`. Callers re-check each row
   * with their own reference rule and treat a full page as incomplete.
   */
  listAssertionsReferencingNode(
    projectId: ProjectId,
    nodeId: KnowledgeNodeId,
    limit: number,
    afterId?: string,
  ): Promise<readonly Assertion[]>;
  listKnowledgeAliases(projectId: ProjectId, nodeId: KnowledgeNodeId, limit?: number): Promise<readonly KnowledgeAlias[]>;
  listKnowledgeRelations(projectId: ProjectId, nodeId: KnowledgeNodeId, limit?: number): Promise<readonly KnowledgeRelation[]>;
  /** Graph rows for selected nodes, bounded per node and grouped into small batches. */
  scanKnowledgeGraphBatches(
    projectId: ProjectId,
    nodeIds: readonly KnowledgeNodeId[],
    limits: KnowledgeGraphBatchLimits,
  ): AsyncIterable<KnowledgeGraphBatch>;
  /** Bounded set read for the immutable Knowledge/Evidence snapshot projection. */
  readKnowledgeProjectionBatch(
    projectId: ProjectId,
    nodeIds: readonly KnowledgeNodeId[],
    limits: KnowledgeProjectionBatchLimits,
  ): Promise<KnowledgeProjectionBatch>;
  getEvidenceAnchor(projectId: ProjectId, evidenceId: EvidenceId): Promise<EvidenceAnchor | undefined>;
  /** All document identities with retained anchors, including logically deleted documents. */
  listEvidenceDocumentIds(projectId: ProjectId, limit?: number): Promise<readonly DocumentId[]>;
  listDocumentEvidence(
    projectId: ProjectId,
    documentId: DocumentId,
    revisionId?: RevisionId,
    limit?: number,
  ): Promise<readonly EvidenceAnchor[]>;
  listEvidenceHistory(projectId: ProjectId, evidenceId: EvidenceId, limit?: number): Promise<readonly EvidenceAnchorHistory[]>;
  getMentionLink(projectId: ProjectId, evidenceId: EvidenceId, nodeId: KnowledgeNodeId): Promise<MentionLink | undefined>;
  listMentionLinks(projectId: ProjectId, evidenceId: EvidenceId, limit?: number): Promise<readonly MentionLink[]>;
  /** Bounded pages for distinct evidence IDs, in input order and including empty pages. */
  scanEvidenceLinkPages(
    projectId: ProjectId,
    evidenceIds: readonly EvidenceId[],
    limits: { mentionsPerAnchor: number; assertionsPerAnchor: number },
  ): AsyncIterable<EvidenceLinkPage>;
  listNodeMentions(projectId: ProjectId, nodeId: KnowledgeNodeId, limit?: number): Promise<readonly MentionLink[]>;
  getAssertion(projectId: ProjectId, assertionId: AssertionId): Promise<Assertion | undefined>;
  listAssertionEvidence(projectId: ProjectId, assertionId: AssertionId, limit?: number): Promise<readonly AssertionEvidence[]>;
  listEvidenceAssertions(projectId: ProjectId, evidenceId: EvidenceId, limit?: number): Promise<readonly AssertionEvidence[]>;
  getChangeSet(projectId: ProjectId, changeSetId: ChangeSetId): Promise<ChangeSet | undefined>;
  getChangeSetByIdempotencyKey(projectId: ProjectId, key: IdempotencyKey): Promise<ChangeSet | undefined>;
  listChangeSets(
    projectId: ProjectId,
    limit?: number,
    options?: { excludeSources?: readonly string[]; offset?: number },
  ): Promise<readonly ChangeSet[]>;
  getChangeSetReceipt(projectId: ProjectId, changeSetId: ChangeSetId): Promise<ChangeSetApplicationResult | undefined>;
}

export interface PersistenceTransaction extends PersistenceReader {
  recordProjectAudit(command: RecordProjectAuditCommand): Promise<void>;
  /** Lock and fence a project revision before applying a snapshot-bound mutation. */
  assertProjectVersion(projectId: ProjectId, expectedVersion?: number): Promise<void>;
  /** Derive a key after the PostgreSQL-ordered last sibling, or signal that sibling compaction is required. */
  appendOrderKey(previousKey: string | null): Promise<string | undefined>;
  /** Return candidates for Core's exact approval and replay checks under the project writer lock. */
  listProposalApplicationCandidates(projectId: ProjectId, moduleId: string, operationId: string): Promise<readonly ModuleRecord[]>;
  /** Write pending content versions inside the transaction before creating a durable receipt. */
  finalizeProjectVersions(projectId?: ProjectId): Promise<void>;
  updateProject(command: UpdateProjectCommand): Promise<Project>;
  updateDocument(command: UpdateDocumentCommand): Promise<UpdatedDocument>;
  deleteDocument(command: DeleteDocumentCommand): Promise<Document>;
  saveModuleRecord(command: SaveModuleRecordCommand): Promise<ModuleRecord>;
  saveHierarchyPathMapping(command: SaveHierarchyPathMappingCommand): Promise<ModuleRecord>;
  createProject(command: CreateProjectCommand): Promise<Project>;
  createDocument(command: CreateDocumentCommand): Promise<DocumentWriteResult>;
  saveDocument(command: SaveDocumentCommand): Promise<DocumentWriteResult>;
  restoreDocumentRevision(command: RestoreDocumentRevisionCommand): Promise<DocumentWriteResult>;
  saveKnowledgeNode(command: SaveKnowledgeNodeCommand): Promise<KnowledgeNode>;
  saveKnowledgeAlias(command: SaveKnowledgeAliasCommand, options?: KnowledgeLinkWriteOptions): Promise<KnowledgeAlias>;
  saveKnowledgeRelation(command: SaveKnowledgeRelationCommand): Promise<KnowledgeRelation>;
  saveEvidenceAnchor(command: SaveEvidenceAnchorCommand): Promise<EvidenceAnchor>;
  saveMentionLink(command: SaveMentionLinkCommand, options?: KnowledgeLinkWriteOptions): Promise<MentionLink>;
  saveAssertion(command: SaveAssertionCommand): Promise<Assertion>;
  linkAssertionEvidence(command: LinkAssertionEvidenceCommand, mode?: 'upsert' | 'add'): Promise<AssertionEvidence>;
  createChangeSet(command: CreateChangeSetCommand): Promise<ChangeSetResult>;
  /** Derive and persist one complete merge proposal under the project lock. */
  proposeKnowledgeMerge(command: ProposeKnowledgeMergeCommand): Promise<ChangeSetResult>;
  approveChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
    approvedBy: ActorId;
  }): Promise<ChangeSet>;
  rejectChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
    rejectedBy: ActorId;
  }): Promise<ChangeSet>;
  applyChangeSet(command: {
    projectId: ProjectId;
    changeSetId: ChangeSetId;
    expectedVersion: number;
    /** Recorded for audit when it differs from the approver. */
    appliedBy?: string;
  }): Promise<ChangeSetApplicationResult>;
}

export interface Persistence {
  /** Read callbacks run on one consistent database snapshot. */
  read<T>(work: (reader: PersistenceReader) => Promise<T>, options?: { signal: AbortSignal; statementTimeoutMs: number }): Promise<T>;
  /** All writes in the callback commit together or roll back together. */
  transaction<T>(work: (transaction: PersistenceTransaction) => Promise<T>, options?: { ownerActorId: string }): Promise<T>;
  /** Resolve only when the backing database accepts a lightweight query. */
  checkHealth?(): Promise<void>;
  close(): Promise<void>;
}

export type PersistenceErrorCode =
  | 'unavailable'
  | 'export_limit'
  | 'not_found'
  | 'conflict'
  | 'idempotency_conflict'
  | 'invalid_change_set_state'
  | 'validation';

export interface PersistenceErrorDetails {
  resource?: string;
  id?: string;
  expected?: string | number | null;
  actual?: string | number | null;
}

export class PersistenceError extends Error {
  readonly name = 'PersistenceError';

  constructor(
    readonly code: PersistenceErrorCode,
    message: string,
    readonly details?: PersistenceErrorDetails,
  ) {
    super(message);
  }
}
