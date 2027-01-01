import { z } from 'zod';
/** Public, transport-neutral campaign contract v1. No platform or domain dependencies. */
import { exceedsProposalByteLimit, MAX_PROPOSAL_BYTES, normalizedOperation, normalizedProposal } from './proposal-normalization.js';
import { PUBLISHING_EPISODES_KEY } from './publishing-episodes.js';
import { PUBLISHING_SHARE_GRANTS_KEY } from './publishing-share-grants.js';

export const CONTRACT_VERSION = 1 as const;
/** An additional user's client applies directly only while the user holds all of these on the work. */
export const COAUTHOR_PERMISSIONS = ['write', 'approve'] as const;
export const MAX_JOB_INPUT_BYTES = 8 * 1024 * 1024;
export const MAX_JOB_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_PROPOSAL_EVIDENCE_BYTES = 1024 * 1024;
/** Maximum size in bytes of a complete open-work export ZIP. */
export const OPEN_WORK_EXPORT_BYTES = 128 * 1024 * 1024;
/** Business bounds of one native Knowledge ChangeSet proposal, shared by the service and the MCP input. */
export const NATIVE_CHANGE_SET_LIMITS = Object.freeze({ operations: 50, operationsJsonBytes: 256_000 });
/** Non-blank native operation text, in Unicode code points; the HTTP contract declares the same scalar. */
export const NATIVE_OPERATION_TEXT = Object.freeze({ minLength: 1, maxLength: 512, pattern: '.*\\S.*' });
/** Longest `search.query` text, shared by the search module and the MCP input. */
export const MODULE_SEARCH_QUERY_MAX_LENGTH = 512;
/** Longest Assistant context question, shared by the action, its panels and the MCP input. */
export const ASSISTANT_QUESTION_MAX_LENGTH = 4_000;
/** Longest document title an author or agent may set, in Unicode code points; the HTTP contract declares the same limit. */
export const DOCUMENT_TITLE_MAX_LENGTH = 256;
/** Longest saved scenario label, shared by the story action, its panel and the MCP input. */
export const SCENARIO_LABEL_MAX_LENGTH = 256;
/** Active documents one work may hold; a read of one more detects an overflow. The HTTP archive declares the same limit. */
export const MAX_ACTIVE_DOCUMENTS_PER_PROJECT = 999;
/** Longest literal search text, shared by the store, the `core.search` action and the Desktop form. The HTTP limit is declared in TypeSpec. */
export const LITERAL_SEARCH_QUERY_MAX_LENGTH = 512;
/** Business text length in Unicode code points, the unit TypeSpec and Zod count; `String.length` counts UTF-16 units. */
export function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) length++;
  return length;
}
/** The author-facing reason `value` exceeds a business text limit, or '' while it fits. */
export function codePointLimitMessage(value: string, maximum: number): string {
  return codePointLength(value) > maximum ? `${maximum}文字以内で入力してください。` : '';
}
/** Ordering for persisted JSON.stringify-based digests: sort object names, retain JS numeric-key and array serialization. */
export function canonicalJsonText(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map(key => [key, normalize(record[key])]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}
export const BUILTIN_MODULE_IDS = Object.freeze([
  'story',
  'diagnostics',
  'nlp',
  'semantic',
  'speaker',
  'assistant',
  'publishing',
  'mcp',
  'search',
] as const);
export type ModuleId = (typeof BUILTIN_MODULE_IDS)[number];
export {
  buildMcpProtectedResourceMetadata,
  CODEXIA_OWNER_SCOPE,
  createMcpProtectedResourceMetadataResponse,
  MCP_CLIENT_SCOPES,
  MCP_OAUTH_SCOPE_BY_EFFECT,
  MCP_OAUTH_SCOPES,
  type McpProtectedResourceMetadata,
  type McpProtectedResourceOptions,
  mcpResourceUrl,
  OFFLINE_ACCESS_SCOPE,
  protectedResourceMetadataUrl,
} from './oauth-metadata.js';
export { exceedsProposalByteLimit, MAX_PROPOSAL_BYTES, normalizedOperation, normalizedProposal };
/** PostgreSQL project revision; never a Git object identity. */
export interface SnapshotId {
  projectId: string;
  projectVersion: number;
}
export interface FileRevision {
  path: string;
  revision: string | null;
}
export const PRIVATE_PUBLISHING_PATHS = Object.freeze([
  'meta/scriptorium/modules/publishing/episodes.yaml',
  'meta/scriptorium/modules/publishing/share-grants.jsonl',
]);
export function isPrivatePublishingPath(path: string): boolean {
  return PRIVATE_PUBLISHING_PATHS.includes(path);
}
/** Identifies module data retained for preservation outside live authoring. */
export function isModulePreservationArchivePath(path: string): boolean {
  return /^meta\/scriptorium\/modules\/[^/]+\/legacy(?:\/|$)/u.test(path);
}
/** Binds a directory membership and every listed file revision, including absent members. */
export interface ScopeRevision {
  prefix: string;
  revision: string;
}
/** The non-empty text bound of the codexia-work/v1 exchange (wire contract). */
export const portableWorkText = z.string().min(1).max(512);

/** Check the current document forest using the portable exchange's required parent links. */
export function portableDocumentHierarchyError(documents: ReadonlyMap<string, { parentId: string | null }>): string | undefined {
  const validatedAncestors = new Set<string>();
  for (const [id, document] of documents) {
    if (validatedAncestors.has(id)) continue;
    const visited = new Set<string>([id]);
    let parent = document.parentId;
    while (parent !== null && !validatedAncestors.has(parent)) {
      if (visited.has(parent)) return 'Document hierarchy contains a cycle';
      visited.add(parent);
      const target = documents.get(parent);
      if (!target) return 'Document parent reference is missing';
      parent = target.parentId;
    }
    for (const ancestor of visited) validatedAncestors.add(ancestor);
  }
  return undefined;
}

/** The longest order key a portable work archive carries. */
export const ORDER_KEY_MAX_LENGTH = 512;

/** The fixed-width key of a 1-based sibling position, whose text order is the position order. */
export function orderKeyAt(position: number): string {
  return String(position).padStart(10, '0');
}

/**
 * Replacement order keys for a portable work. Stored keys can exceed the archive bound; such sibling groups are ranked,
 * keeping the listed (canonical) order. Documents that keep their key are absent from the result.
 */
export function portableOrderKeys(
  documents: readonly { readonly id: string; readonly parentId: string | null; readonly orderKey: string }[],
): ReadonlyMap<string, string> {
  const groups = new Map<string | null, (typeof documents)[number][]>();
  for (const document of documents) groups.set(document.parentId, [...(groups.get(document.parentId) ?? []), document]);
  const ranked = new Map<string, string>();
  for (const siblings of groups.values()) {
    if (siblings.every(document => document.orderKey.length <= ORDER_KEY_MAX_LENGTH)) continue;
    for (const [index, document] of siblings.entries()) ranked.set(document.id, orderKeyAt(index + 1));
  }
  return ranked;
}

/** Return a decimal order key after every existing text-ordered key without rewriting them. */
export function nextOrderKey(orderKeys: readonly string[]): string {
  const last = [...orderKeys].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).at(-1);
  if (last === undefined) return orderKeyAt(1);
  if (!/^\d+$/.test(last)) return `${last}0`;
  const incremented = (BigInt(last) + 1n).toString().padStart(last.length, '0');
  // An unpadded boundary such as 9 -> 10 would sort backwards as text. Extending
  // the greatest existing key stays after it, and remains a decimal Story order.
  return incremented > last ? incremented : `${last}0`;
}
/** The single Story hierarchy vocabulary; the manuscript_documents kind CHECK is the independent database-level guard. */
export const HIERARCHY_KINDS = ['volume', 'chapter', 'scene'] as const;
export type HierarchyKind = (typeof HIERARCHY_KINDS)[number];
export function isHierarchyKind(value: unknown): value is HierarchyKind {
  return typeof value === 'string' && (HIERARCHY_KINDS as readonly string[]).includes(value);
}
/** Binds the canonical PostgreSQL membership of one hierarchy sibling set. */
export interface DocumentSetRevision {
  kind: HierarchyKind;
  parentId: string | null;
  documentIds: string[];
}
/** Contents are full UTF-8 or base64; null is an explicit deletion. */
export interface FileChange extends FileRevision {
  content: string | null;
  encoding?: 'utf8' | 'base64';
  /** Exact PostgreSQL manuscript edits; omitted by legacy full-document proposals. */
  textChanges?: readonly { fromUtf16: number; toUtf16: number; insert: string }[];
}
export const CHANGE_OPERATION_EFFECTS = ['manuscript', 'structure', 'metadata', 'project-settings', 'settings', 'migration'] as const;
export type EffectClass = (typeof CHANGE_OPERATION_EFFECTS)[number];
export const COAUTHOR_EFFECTS = ['manuscript', 'structure', 'metadata', 'project-settings'] as const satisfies readonly EffectClass[];
export const DELEGATION_MODES = ['deny', 'propose', 'apply'] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];
export const projectDelegationSchema = z
  .strictObject({
    compute: z.boolean(),
    effects: z.record(z.enum(CHANGE_OPERATION_EFFECTS), z.enum(DELEGATION_MODES)),
  })
  .refine(({ effects }) =>
    CHANGE_OPERATION_EFFECTS.every(effect => effects[effect] !== 'apply' || (COAUTHOR_EFFECTS as readonly EffectClass[]).includes(effect)),
  );
export type ProjectDelegation = z.infer<typeof projectDelegationSchema>;
export const projectDelegationsSchema = z
  .record(z.uuid(), projectDelegationSchema)
  .refine(value => Object.keys(value).length >= 1 && Object.keys(value).length <= 200);
export type ProjectDelegations = z.infer<typeof projectDelegationsSchema>;
export function delegationPreset(mode: 'read' | 'propose' | 'apply'): ProjectDelegation {
  return {
    compute: true,
    effects: Object.fromEntries(
      CHANGE_OPERATION_EFFECTS.map(effect => [
        effect,
        mode === 'read' ? 'deny' : mode === 'apply' && (COAUTHOR_EFFECTS as readonly EffectClass[]).includes(effect) ? 'apply' : 'propose',
      ]),
    ) as ProjectDelegation['effects'],
  };
}
export function sameDelegation(a: ProjectDelegation, b: ProjectDelegation): boolean {
  return a.compute === b.compute && CHANGE_OPERATION_EFFECTS.every(effect => a.effects[effect] === b.effects[effect]);
}
export function sameDelegations(a: ProjectDelegations, b: ProjectDelegations): boolean {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([id, value]) => b[id] !== undefined && sameDelegation(value, b[id]))
  );
}
export function delegationDecision(delegation: ProjectDelegation | undefined, effects: readonly EffectClass[]): DelegationMode {
  if (
    !delegation ||
    !effects.length ||
    effects.some(effect => !CHANGE_OPERATION_EFFECTS.includes(effect) || delegation.effects[effect] === 'deny')
  )
    return 'deny';
  return effects.every(effect => delegation.effects[effect] === 'apply') ? 'apply' : 'propose';
}
export interface ChangeOperation {
  id: string;
  generation: number;
  projectId: string;
  baseProjectVersion: number;
  effect: EffectClass;
  reads: FileRevision[];
  readScopes?: ScopeRevision[];
  readDocumentSets?: DocumentSetRevision[];
  /** Exact Knowledge projection observed by this operation. */
  readKnowledgeRevision?: string;
  writes: FileChange[];
  message: string;
  evidenceIds?: string[];
}
export interface ApplyReceipt {
  operationId: string;
  generation: number;
  projectVersion: number;
  revisions: FileRevision[];
  appliedAt?: string;
  appliedBy?: string;
  operationDigest?: string;
  beforeProjectVersion?: number;
}
export interface ProjectObservation {
  snapshot: SnapshotId;
  observedAt: string;
  state: 'fresh' | 'failed' | 'unknown';
}
/** Presentation fields from the project record at the enclosing snapshot. */
export interface SnapshotProjectPresentation {
  /** Reader-facing title after applying the project's display settings. */
  readonly title: string;
  readonly subtitle?: string;
}
export interface KnowledgeProjectionRef {
  readonly kind: 'knowledge-projection';
  readonly snapshot: Readonly<SnapshotId>;
  readonly revision: string;
}
export interface KnowledgeProjectionEvidence {
  readonly anchor: Readonly<{ id: string; documentId: string; revisionId: string; status: string }>;
  readonly mention: Readonly<{ status: string }>;
  readonly current: boolean;
  readonly storySceneId: string | null;
  /** Verified quote at the anchor's immutable revision, if it fits the projection budget. */
  readonly quote: string | null;
  readonly quoteOmission?: 'projection-budget';
  readonly assertions: readonly Readonly<{ assertion: Readonly<{ status: string }>; role: string }>[];
  readonly assertionLimitReached: boolean;
}
export interface KnowledgeProjectionEntry {
  readonly node: Readonly<{
    id: string;
    name: string;
    type: string;
    status: string;
    attributes: Readonly<Record<string, unknown>>;
    deletedAt: string | null;
  }>;
  readonly aliases: readonly Readonly<{ nodeId: string; surface: string; status: string; scope: string | null }>[];
  readonly relations: readonly Readonly<{ sourceId: string; targetId: string; status: string }>[];
  readonly evidence: readonly KnowledgeProjectionEvidence[];
  readonly evidenceLimitReached: boolean;
  readonly aliasLimitReached: boolean;
  readonly relationLimitReached: boolean;
}
export interface KnowledgeProjectionData {
  readonly documentMappings: readonly Readonly<{ documentId: string; storySceneId: string; mapping: 'explicit' | 'ambiguous' }>[];
  readonly entries: readonly KnowledgeProjectionEntry[];
  readonly nodeLimitReached: boolean;
}
export interface SnapshotKnowledgeProjection extends KnowledgeProjectionData {
  readonly source: KnowledgeProjectionRef;
}
export interface SnapshotFile {
  content: string;
  revision: string;
  /** Immutable PostgreSQL Revision for a canonical manuscript body. */
  revisionId?: string;
  /** Canonical PostgreSQL kind for projected metadata and body files, even when bytes omit it. */
  documentKind?: string;
  /** Snapshot-local PostgreSQL document sequence, consistent with sibling order. */
  documentOrder?: number;
}
export interface SnapshotReader {
  snapshot: SnapshotId;
  readonly knowledge?: SnapshotKnowledgeProjection;
  projectPresentation?: SnapshotProjectPresentation;
  /** Typed projection of canonical PostgreSQL Story documents for native readers. */
  nativeStoryDocuments?: readonly NativeStoryDocument[];
  read(path: string, encoding?: 'utf8' | 'base64'): Promise<SnapshotFile | null>;
  /** Read up to SNAPSHOT_READ_MANY_LIMIT files at this snapshot, in input order with null for absent paths. */
  readMany?(paths: readonly string[], encoding?: 'utf8' | 'base64'): Promise<readonly (SnapshotFile | null)[]>;
  list(prefix: string): Promise<string[]>;
  /** Optional metadata-backed path revisions; values must match read(path).revision. */
  listRevisions?(prefix: string): Promise<FileRevision[]>;
}
/** Immutable Story metadata projection bound to the enclosing SnapshotReader snapshot. */
export interface NativeStoryDocument {
  id: string;
  kind: string;
  title: string;
  orderKey: string;
  metadataPath: string;
  metadataRevision: string;
  /** Exact UTF-8 content of metadataPath at metadataRevision. */
  metadataContent: string;
  documentOrder: number;
  metadata: Record<string, unknown>;
}
/** Snapshot-scoped file reads for optional consumers such as local search indexes. */
export interface DocumentSource {
  version: 1;
  snapshot: SnapshotId;
  enumerate(prefix?: string): Promise<FileRevision[]>;
  readMany(paths: readonly string[]): Promise<Array<{ path: string; content: string; revision: string }>>;
  changes(previous: readonly FileRevision[], prefix?: string): Promise<{ upserted: FileRevision[]; removed: string[] }>;
}
export interface ProposalEvidence {
  id: string;
  snapshot: SnapshotId;
  module: ModuleId;
  kind: string;
  paths: FileRevision[];
  /** Bounded module-owned JSON, never credentials or executable code. */
  details: unknown;
}
export interface ChangeProposal {
  id: string;
  snapshot: SnapshotId;
  operations: ChangeOperation[];
  source: 'author' | 'module' | 'mcp';
  evidence?: ProposalEvidence[];
}
/** Author review state. Unaccepted payload remains in private/browser recovery. */
export interface ProposalCreator {
  subject: string;
  clientId?: string;
}

export interface ProposalStatus {
  proposal: ChangeProposal;
  /** False when only accepted operations remain, without provisional evidence. */
  payloadComplete?: boolean;
  /** Digest binding of the original complete normalized proposal, including provisional data. */
  originalDigest?: string;
  /** Original proposal operation IDs in order, including privately retained operations. */
  operationIds?: string[];
  state: 'proposed' | 'partially_approved' | 'approved' | 'applied';
  approvedOperationIds: string[];
  /** Durable author scope for each approved operation; retries cannot change the first approver. */
  approvedByOperationId?: Record<string, string>;
  /** Server-derived account and MCP client that registered the proposal; a retry must come from the same one. */
  createdBy?: ProposalCreator;
  /** Server-derived identity and exact project versions of an atomically applied MCP batch. */
  coauthor?: { clientId: string; subject: string; grantRevision: number; beforeProjectVersion: number; afterProjectVersion: number };
  applications: ApplyReceipt[];
  /** Atomically applied in PostgreSQL. */
  appliedOperationIds: string[];
  stale: boolean;
}
/**
 * Coauthor application evidence is private. The server-derived MCP actor marker also identifies a receipt whose
 * original coauthor identity is not proved by the enclosing proposal. It must not acquire public visibility by copying.
 */
export function isPrivateProposalApplication(status: ProposalStatus, receipt: ApplyReceipt): boolean {
  return status.coauthor !== undefined || receipt.appliedBy?.startsWith('mcp:') === true;
}
export interface Approval {
  proposalId: string;
  operationIds: string[];
  authorScope: string;
}
export interface JobRequest<T = unknown> {
  id: string;
  module: ModuleId;
  task: string;
  snapshot: SnapshotId;
  model: string;
  modelVersion: string;
  moduleVersion: string;
  deadline: number;
  input: T;
}
export interface JobResult<T = unknown> {
  id: string;
  snapshot: SnapshotId;
  model: string;
  modelVersion: string;
  moduleVersion: string;
  output: T;
}
export interface MachineError {
  code: string;
  message: string;
  retryable: boolean;
}
export type JobOutcome<T = unknown> =
  | { ok: true; result: JobResult<T> }
  | { ok: false; id: string; snapshot: SnapshotId; error: MachineError };
export interface ValueSchema<T = unknown> {
  parse(value: unknown): T;
  /** Present when the runtime validation is declared, so a JSON Schema can be derived from the same definition. */
  toJSONSchema?(): object;
}
export type ActionResult<T = unknown> =
  | { ok: true; snapshot: SnapshotId; data: T; changeSets?: NativeChangeSetReference[] }
  | { ok: false; snapshot: SnapshotId; error: MachineError };
/** Optional host-owned history for a source domain task; never grants author approval. */
export interface DomainJobDescriptor {
  type: string;
}
export interface ActionDescriptor {
  id: string;
  module: ModuleId | 'core';
  effect: 'read' | 'propose' | 'compute';
  job?: DomainJobDescriptor;
}
export type ModuleRecordJsonValue = null | string | number | boolean | ModuleRecordJsonValue[] | ModuleRecordJsonObject;
export type ModuleRecordJsonObject = { [key: string]: ModuleRecordJsonValue };
export interface OwnModuleRecord {
  value: ModuleRecordJsonObject;
  version: number;
}
export interface OwnModuleRecordProposal {
  key: string;
  value: ModuleRecordJsonObject;
  expectedVersion: number | null;
  idempotencyKey: string;
}
export interface NativeChangeSetReference {
  id: string;
  projectId: string;
}
export interface RegisteredModuleChangeSet {
  reference: NativeChangeSetReference;
  /** The evidence registered with it, by which the caller tells a retry from a reused identity. */
  evidence: readonly ProposalEvidence[];
}
/**
 * One typed write a module asks Core to register. Observed record versions are resolved by Core against the
 * action's snapshot; `effect` selects the delegation the write needs.
 */
export type ModuleChangeOperation = { effect: EffectClass } & (
  | { type: 'story.artifact.save'; path: string; content: string | null }
  /** One of the module's own state files under `meta/scriptorium/modules/<moduleId>/`. `content: null` removes it. */
  | { type: 'module.artifact.save'; path: string; content: string | null }
  /** The whole new text of an existing manuscript, addressed by its snapshot path. */
  | { type: 'manuscript.save'; path: string; content: string }
  /**
   * The whole metadata file of an existing hierarchy document. Identity, parent and manuscript stay as they are;
   * only Story may change the title and order.
   */
  | { type: 'story.metadata.save'; path: string; content: string }
  /**
   * A new volume, chapter or scene with its Story attributes. Parents are named by their author-facing ID and
   * may be created earlier in the same proposal.
   */
  | {
      type: 'document.create';
      kind: 'volume' | 'chapter' | 'scene';
      logicalId: string;
      title: string;
      volumeId?: string;
      chapterId?: string;
      markdown?: string;
      attributes?: Record<string, unknown>;
    }
  | {
      type: 'document.save';
      documentId: string;
      baseRevisionId: string;
      changes: readonly { fromUtf16: number; toUtf16: number; insert: string }[];
    }
  | { type: 'module.record.save'; key: string; value: Record<string, unknown>; expectedVersion: number | null }
);
/** Register a module proposal on a host that admits Native ChangeSets. */
export function registerChangeSet(
  context: Pick<ModuleActionContext, 'proposeChangeSet'>,
  input: ModuleChangeSetProposal,
  signal?: AbortSignal,
): Promise<NativeChangeSetReference> {
  if (!context.proposeChangeSet)
    throw Object.assign(new Error('This host cannot register change proposals'), { code: 'proposal_unavailable' });
  return context.proposeChangeSet(input, signal);
}
/**
 * Every effect delegation must cover: the declared one, plus what the operation type does whatever it declares.
 * A module can only widen the requirement, never narrow it.
 */
export function moduleOperationEffects(operations: readonly ModuleChangeOperation[]): { effect: EffectClass }[] {
  const effects = new Set<EffectClass>();
  for (const operation of operations) {
    effects.add(operation.effect);
    if (operation.type === 'manuscript.save' || operation.type === 'document.save') effects.add('manuscript');
    if (operation.type === 'story.artifact.save' || operation.type === 'story.metadata.save') effects.add('metadata');
    if (operation.type === 'document.create') {
      effects.add('structure');
      if (operation.markdown) effects.add('manuscript');
    }
  }
  return [...effects].map(effect => ({ effect }));
}
/** One indivisible module proposal: it is approved, rejected and applied as a whole. */
export interface ModuleChangeSetProposal {
  /** Retry identity; the same identity with a different payload is rejected. */
  proposalId?: string;
  operations: readonly ModuleChangeOperation[];
  evidence?: readonly ProposalEvidence[];
}
export {
  PUBLISHING_EPISODES_KEY,
  type PublishingEpisode,
  type PublishingEpisodeDocument,
  parsePublishingEpisodesRecord,
  parsePublishingEpisodeUpdate,
} from './publishing-episodes.js';
export {
  PUBLISHING_SHARE_GRANTS_KEY,
  type PublishingShareGrant,
  parsePublishingShareGrantIndex,
} from './publishing-share-grants.js';
export const PUBLISHING_RECORD_KEYS = [PUBLISHING_EPISODES_KEY, PUBLISHING_SHARE_GRANTS_KEY] as const;
export function isPublishingRecordKey(key: string): key is (typeof PUBLISHING_RECORD_KEYS)[number] {
  return PUBLISHING_RECORD_KEYS.some(candidate => candidate === key);
}
export interface ModuleActionContext {
  projectId: string;
  reader: SnapshotReader;
  /** Same authenticated project/snapshot; never exposes author mutation ports. */
  invoke(actionId: string, input: unknown, signal?: AbortSignal): Promise<ActionResult>;
  listActions(): Promise<ActionDescriptor[]>;
  /** JSON Schema of one listed action's input; undefined while its validation is not declared. */
  describeActionInput?(actionId: string): Promise<object | undefined>;
  /** The authorized MCP subscriber of this request; null when its token may not read. */
  eventPrincipal?(): Promise<string | null>;
  /** Revalidate the request before an MCP tool sends its completed result. */
  authorizeResult?(): Promise<void>;
  /** Root MCP request has multiple assignments but no selected project. */
  projectSelectionRequired?: boolean;
  mcpDelegations?: ProjectDelegations;
  /** Explicit read-only composition with another project of this owner. */
  linkedReader(projectId: string): Promise<SnapshotReader>;
  signal: AbortSignal;
  /** Actual fractional progress of this host-tracked domain invocation. */
  reportProgress?(progress: number): Promise<void>;
  /** The calling module's ChangeSet already registered under this identity. Propose actions only. */
  findChangeSet?(proposalId: string): Promise<RegisteredModuleChangeSet | undefined>;
  /** Register one Native ChangeSet for author review; delegated writers may apply it in the same transaction. */
  proposeChangeSet?(input: ModuleChangeSetProposal, signal?: AbortSignal): Promise<NativeChangeSetReference>;
  /** Read a record owned by this module at the enclosing snapshot. */
  readOwnModuleRecord?(key: string): Promise<OwnModuleRecord | undefined>;
  /** Propose an update to this module's own record under the existing author approval boundary. */
  proposeOwnModuleRecord?(input: OwnModuleRecordProposal): Promise<NativeChangeSetReference>;
  runJob<T = unknown>(request: JobRequest, signal?: AbortSignal): Promise<JobOutcome<T>>;
}
/** Module-declared action, worker task and contribution identifiers share one bounded, path-safe vocabulary. */
export function isModuleIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
}
export const MODULE_EFFECTS = ['read', 'propose', 'compute'] as const;
export type ModuleEffect = (typeof MODULE_EFFECTS)[number];
export const UI_CONTRIBUTION_KINDS = ['panel', 'editor-adornment', 'context-action'] as const;
export const UI_CONTRIBUTION_CONTEXTS = ['workspace', 'editor', 'reading'] as const;
/** What the author wants to do with a contribution; the host groups its list of panels by this. */
export const UI_CONTRIBUTION_CATEGORIES = ['research', 'story', 'proofreading', 'speaker', 'publishing', 'assistant'] as const;
export interface ModuleAction {
  id: string;
  effect: ModuleEffect;
  /** Author decision: the host denies and hides this action for `external-agent` callers (e.g. MCP). */
  authorOnly?: true;
  /** The action writes publishing settings: hidden from hosts that cannot attribute them to a publishing author. */
  publishingAuthorOnly?: true;
  /** Declared by the owning module; the host records the exact outer action result privately. */
  job?: DomainJobDescriptor;
  inputSchema: ValueSchema;
  outputSchema: ValueSchema;
  invoke(input: unknown, context: ModuleActionContext): Promise<ActionResult>;
}
export interface UiContribution {
  contractVersion: 1;
  kind: (typeof UI_CONTRIBUTION_KINDS)[number];
  contexts: Array<(typeof UI_CONTRIBUTION_CONTEXTS)[number]>;
  multipleInstances: boolean;
  id: string;
  module: ModuleId;
  title: string;
  category: (typeof UI_CONTRIBUTION_CATEGORIES)[number];
  /** One line saying what the author can do there. */
  summary: string;
  action: string;
}
export interface ModuleManifest {
  id: ModuleId;
  version: string;
  contractVersion: number;
  dependencies: ModuleId[];
  provides: string[];
  requires: string[];
  /** Availability-gated source features do not force the optional provider into a profile. */
  optionalRequires?: string[];
  serverEntry?: string;
  browserEntry?: string;
  workerEntry?: string;
  statePaths: string[];
  locality: 'local' | 'optional-external';
  /** Host-owned HTTP registration descriptors; handlers are checked against these when the module activates. */
  http?: HttpContributionDescriptor[];
}
export interface WorkerService {
  request<T = unknown>(request: JobRequest, signal: AbortSignal): Promise<JobOutcome<T>>;
  cancel(jobId: string): boolean;
  dispose(): Promise<void>;
}
export interface CapabilityDefinition<T = unknown> {
  id: string;
  version: string;
  /** Called only on first lease; registering a factory allocates no heavy resource. */
  create(context: ModuleContext): Promise<T>;
  dispose?(value: T): Promise<void>;
}
/** Host-owned PostgreSQL storage for Speaker's applied rule gates and display evaluations. */
export type SpeakerStateKind = 'evaluation' | 'rule-gate';
export interface SpeakerStatePort {
  /** `engineDigest` is the SHA-256 of the canonical engine identity; a missing row is not an error. */
  get(kind: SpeakerStateKind, snapshot: SnapshotId, engineDigest: string): Promise<{ identity: unknown; value: unknown } | undefined>;
  put(kind: SpeakerStateKind, snapshot: SnapshotId, engineDigest: string, identity: unknown, value: unknown): Promise<void>;
}
/** A stored MCP Events webhook subscription (the SDK's record). It holds the webhook secret. */
export interface McpEventSubscription {
  id: string;
  principal: string;
  name: string;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  previousSecret?: { secret: string; expiresAt: number };
  expiresAt: number;
  createdAt: number;
}
/** Host ports behind MCP Events: durable subscriptions, current authorization and ChangeSet state. */
export interface McpEventHost {
  subscriptions: {
    get(id: string): Promise<McpEventSubscription | undefined>;
    put(record: McpEventSubscription): Promise<void>;
    delete(id: string): Promise<boolean>;
    listByName(name: string): AsyncIterable<McpEventSubscription>;
  };
  /** The project this subscriber may read now; undefined once any permission is withdrawn. */
  projectFor(principal: string): Promise<string | undefined>;
  /** Current visible review summaries, using the same references and states as list_change_sets. */
  readChangeSets(projectId: string): Promise<readonly unknown[]>;
}
export interface ModuleContext {
  cacheDirectory: string;
  /** Present only when the host provides durable Speaker state. There is no file fallback. */
  speakerState?: SpeakerStatePort;
  /** Present only for the MCP module when the host can deliver events. */
  mcpEvents?: McpEventHost;
  signal: AbortSignal;
  acquireCapability<T>(id: string): Promise<{ value: T; release(): Promise<void> }>;
  /** Resolves this installed module's declared worker, with bounded supervised IPC. */
  createWorkerService(): Promise<WorkerService>;
}
export const LOCAL_INFERENCE_LIMITS = { inputBytes: 128 * 1024, outputBytes: 64 * 1024, timeoutMs: 120_000 } as const;
export type StationInferenceFrame = { type: 'infer'; id: string; system: string; prompt: string } | { type: 'cancel'; id: string };
export type DesktopInferenceFrame =
  | { type: 'ready' }
  | { type: 'progress'; id: string; characters: number }
  | { type: 'result'; id: string; text: string }
  | { type: 'error'; id: string };

/** Bound by the host to the authorized project and live Desktop connection. */
export type LocalInference = (
  input: { system: string; prompt: string },
  signal: AbortSignal,
  onProgress?: (characters: number) => void,
) => Promise<string>;

export interface HttpContribution {
  id: string;
  /** Relative path template under the host-owned project or stable-repository prefix. */
  path: string;
  methods: Array<'GET' | 'HEAD' | 'POST' | 'DELETE'>;
  access: 'owner' | 'public';
  effect: 'read' | 'compute' | 'propose';
  handle(request: Request, context: ModuleActionContext, localInference?: LocalInference): Promise<Response>;
}
export type HttpContributionDescriptor = Omit<HttpContribution, 'handle'>;
export interface ModuleDefinition {
  manifest: ModuleManifest;
  capabilities?: CapabilityDefinition[];
  http?: HttpContribution[];
  actions: ModuleAction[];
  ui: UiContribution[];
  dispose(): Promise<void>;
}
export type ModuleAvailability = 'not-included' | 'disabled' | 'enabled-idle' | 'active';
export interface ModuleStatus {
  id: ModuleId;
  availability: ModuleAvailability;
  version?: string;
  activeJobs: number;
}

export class ContractError extends Error {
  readonly code = 'invalid_contract';
  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}
export function assertProjectPath(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length > 1024 ||
    value.includes('\\') ||
    Array.from(value).some(character => character < ' ') ||
    value.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
  ) {
    throw new ContractError('Unsafe project path');
  }
}
export const SNAPSHOT_READ_MANY_LIMIT = 32;

function documentPrefix(prefix: string | undefined): string | undefined {
  if (prefix === undefined) return undefined;
  assertProjectPath(prefix);
  return prefix;
}

function assertDocumentRevision(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new ContractError('Snapshot document has an invalid revision');
  }
}

function assertDocumentPath(path: unknown, prefix?: string): asserts path is string {
  assertProjectPath(path);
  if (prefix !== undefined && path !== prefix && !path.startsWith(`${prefix}/`)) {
    throw new ContractError('Snapshot document is outside the requested scope');
  }
}

async function inBatches<T, R>(values: readonly T[], action: (value: T) => Promise<R>): Promise<R[]> {
  const output: R[] = [];
  for (let offset = 0; offset < values.length; offset += SNAPSHOT_READ_MANY_LIMIT) {
    output.push(...(await Promise.all(values.slice(offset, offset + SNAPSHOT_READ_MANY_LIMIT).map(action))));
  }
  return output;
}

/** Adds bounded bulk reads and revision deltas over the existing immutable reader. */
export function createDocumentSource(reader: SnapshotReader): DocumentSource {
  const snapshot = structuredClone(reader.snapshot);
  return {
    version: 1,
    snapshot,
    async enumerate(prefix) {
      const scope = documentPrefix(prefix);
      const listed = reader.listRevisions
        ? await reader.listRevisions(scope ?? '')
        : await inBatches(await reader.list(scope ?? ''), async path => {
            assertDocumentPath(path, scope);
            const file = await reader.read(path);
            if (!file) throw new ContractError('Snapshot document is unavailable');
            assertDocumentRevision(file.revision);
            return { path, revision: file.revision };
          });
      const seen = new Set<string>();
      for (const item of listed) {
        if (!item || typeof item !== 'object') throw new ContractError('Invalid snapshot document listing');
        assertDocumentPath(item.path, scope);
        if (item.revision !== null) assertDocumentRevision(item.revision);
        if (seen.has(item.path)) throw new ContractError('Snapshot document listing contains duplicate paths');
        seen.add(item.path);
      }
      return listed.map(item => ({ ...item })).sort((left, right) => left.path.localeCompare(right.path));
    },
    async readMany(paths) {
      const seen = new Set<string>();
      for (const path of paths) {
        assertDocumentPath(path);
        if (seen.has(path)) throw new ContractError('Snapshot document read contains duplicate paths');
        seen.add(path);
      }
      function documentFile(path: string, file: SnapshotFile | null | undefined) {
        if (!file) throw new ContractError('Snapshot document is unavailable');
        assertDocumentRevision(file.revision);
        return { path, content: file.content, revision: file.revision };
      }
      if (!reader.readMany) return inBatches(paths, async path => documentFile(path, await reader.read(path)));

      const result: Array<{ path: string; content: string; revision: string }> = [];
      for (let offset = 0; offset < paths.length; offset += SNAPSHOT_READ_MANY_LIMIT) {
        const batch = paths.slice(offset, offset + SNAPSHOT_READ_MANY_LIMIT);
        const files = await reader.readMany(batch);
        if (files.length !== batch.length) throw new ContractError('Invalid snapshot document batch');
        result.push(...batch.map((path, index) => documentFile(path, files[index])));
      }
      return result;
    },
    async changes(previous, prefix) {
      const scope = documentPrefix(prefix);
      const prior = new Map<string, string | null>();
      for (const item of previous) {
        if (!item || typeof item !== 'object') throw new ContractError('Invalid previous snapshot document');
        assertDocumentPath(item.path);
        if (scope !== undefined && item.path !== scope && !item.path.startsWith(`${scope}/`)) continue;
        if (item.revision !== null && typeof item.revision !== 'string') {
          throw new ContractError('Invalid previous snapshot document revision');
        }
        if (prior.has(item.path)) throw new ContractError('Previous snapshot document listing contains duplicate paths');
        prior.set(item.path, item.revision);
      }
      const current = await this.enumerate(scope);
      const currentPaths = new Set(current.map(item => item.path));
      return {
        upserted: current.filter(item => prior.get(item.path) !== item.revision),
        removed: [...prior.keys()].filter(path => !currentPaths.has(path)).sort((left, right) => left.localeCompare(right)),
      };
    },
  };
}
export function snapshotKey(snapshot: SnapshotId): string {
  return JSON.stringify([snapshot.projectId, snapshot.projectVersion]);
}
/** Content-neutral semantic read-set guard; callers choose the relevant project subtree. */
export async function snapshotScopeRevision(reader: SnapshotReader, prefix: string): Promise<string> {
  assertProjectPath(prefix);
  const files = reader.listRevisions ? await reader.listRevisions(prefix) : (await reader.list(prefix)).map(path => ({ path }));
  const seen = new Set<string>();
  const entries: Array<[string, string]> = [];
  for (const file of files) {
    if (!file || typeof file !== 'object') throw new ContractError('Invalid snapshot scope listing');
    const { path } = file;
    assertProjectPath(path);
    if ((path !== prefix && !path.startsWith(`${prefix}/`)) || seen.has(path)) {
      throw new ContractError('Invalid snapshot scope listing');
    }
    seen.add(path);
    const revision = 'revision' in file ? file.revision : (await reader.read(path))?.revision;
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
      throw new ContractError('Snapshot scope contains an unavailable file');
    }
    entries.push([path, revision]);
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(entries)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
function isValidChangeOperationMetadata(v: ChangeOperation): boolean {
  return (
    typeof v.id === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(v.id) &&
    Number.isSafeInteger(v.generation) &&
    v.generation >= 0 &&
    // The review feed declares generation as int32.
    v.generation <= 2_147_483_647 &&
    typeof v.message === 'string' &&
    Boolean(v.message.trim()) &&
    v.message.length <= 1024 &&
    Number.isSafeInteger(v.baseProjectVersion) &&
    v.baseProjectVersion >= 0 &&
    CHANGE_OPERATION_EFFECTS.includes(v.effect) &&
    typeof v.projectId === 'string' &&
    Boolean(v.projectId) &&
    v.projectId.length <= 512
  );
}

/** Shared upper bounds for file counts before and after materializing a ChangeOperation. */
export function exceedsChangeOperationFileLimits(readCount: number, writeCount: number): boolean {
  return readCount > 512 || writeCount > 256;
}

function isValidChangeOperationCollections({ reads, writes }: ChangeOperation): boolean {
  return (
    Array.isArray(reads) && Array.isArray(writes) && writes.length > 0 && !exceedsChangeOperationFileLimits(reads.length, writes.length)
  );
}

function assertChangeOperationEnvelope(value: unknown): void {
  const v = value as ChangeOperation | null;
  if (!v || typeof v !== 'object' || !isValidChangeOperationMetadata(v) || !isValidChangeOperationCollections(v)) {
    throw new ContractError('Invalid change operation');
  }
}

function assertReadScopes(operation: ChangeOperation): void {
  if (operation.readScopes !== undefined) {
    if (!Array.isArray(operation.readScopes) || operation.readScopes.length > 32) throw new ContractError('Invalid scope preconditions');
    const prefixes = new Set<string>();
    for (const scope of operation.readScopes) {
      if (!scope || typeof scope !== 'object') throw new ContractError('Invalid scope precondition');
      assertProjectPath(scope.prefix);
      if (prefixes.has(scope.prefix) || typeof scope.revision !== 'string' || !/^[a-f0-9]{64}$/.test(scope.revision)) {
        throw new ContractError('Invalid scope revision');
      }
      prefixes.add(scope.prefix);
    }
  }
}

function assertDocumentSetShape(set: DocumentSetRevision): void {
  if (
    !set ||
    typeof set !== 'object' ||
    !isHierarchyKind(set.kind) ||
    (set.kind === 'volume' ? set.parentId !== null : typeof set.parentId !== 'string' || !set.parentId) ||
    !Array.isArray(set.documentIds) ||
    set.documentIds.length > 1000 ||
    set.documentIds.some(id => typeof id !== 'string' || !id)
  ) {
    throw new ContractError('Invalid document-set precondition');
  }
}

function assertUniqueDocumentSetIds(documentIds: string[]): void {
  const ids = [...documentIds].sort();
  if (new Set(ids).size !== ids.length) throw new ContractError('Duplicate document in document-set precondition');
}

function assertReadDocumentSets(operation: ChangeOperation): void {
  if (operation.readDocumentSets !== undefined) {
    if (!Array.isArray(operation.readDocumentSets) || operation.readDocumentSets.length > 32)
      throw new ContractError('Invalid document-set preconditions');
    const sets = new Set<string>();
    for (const set of operation.readDocumentSets) {
      assertDocumentSetShape(set);
      assertUniqueDocumentSetIds(set.documentIds);
      const key = JSON.stringify([set.kind, set.parentId]);
      if (sets.has(key)) throw new ContractError('Duplicate document-set precondition');
      sets.add(key);
    }
  }
}

function assertReadPreconditions(operation: ChangeOperation): void {
  assertReadScopes(operation);
  if (
    operation.readKnowledgeRevision !== undefined &&
    (typeof operation.readKnowledgeRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(operation.readKnowledgeRevision))
  ) {
    throw new ContractError('Invalid Knowledge projection revision');
  }
  assertReadDocumentSets(operation);
}

function assertFilePreconditions(operation: ChangeOperation): void {
  for (const item of [...operation.reads, ...operation.writes]) {
    if (!item || typeof item !== 'object') throw new ContractError('Invalid file precondition');
    assertProjectPath(item.path);
    if (item.revision !== null && (typeof item.revision !== 'string' || !/^[a-f0-9]{64}$/.test(item.revision))) {
      throw new ContractError('Invalid file revision');
    }
  }
}

function assertTextChanges(effect: ChangeOperation['effect'], item: ChangeOperation['writes'][number]): void {
  if (
    effect !== 'manuscript' ||
    item.content === null ||
    item.encoding === 'base64' ||
    !Array.isArray(item.textChanges) ||
    item.textChanges.length < 1 ||
    item.textChanges.length > 256
  ) {
    throw new ContractError('Invalid manuscript text changes');
  }
  let previousEnd = 0;
  for (const change of item.textChanges) {
    if (
      !change ||
      typeof change !== 'object' ||
      !Number.isSafeInteger(change.fromUtf16) ||
      !Number.isSafeInteger(change.toUtf16) ||
      change.fromUtf16 < previousEnd ||
      change.toUtf16 < change.fromUtf16 ||
      typeof change.insert !== 'string'
    ) {
      throw new ContractError('Invalid manuscript text change range');
    }
    previousEnd = change.toUtf16;
  }
}

function assertWritePayloads(operation: ChangeOperation): void {
  const seen = new Set<string>();
  for (const item of operation.writes) {
    if (seen.has(item.path)) throw new ContractError('Duplicate write path');
    seen.add(item.path);
    if (item.content !== null && typeof item.content !== 'string') throw new ContractError('Invalid recoverable content');
    if (item.encoding !== undefined && item.encoding !== 'utf8' && item.encoding !== 'base64') throw new ContractError('Invalid encoding');
    if (item.textChanges !== undefined) assertTextChanges(operation.effect, item);
  }
}

/** Runtime boundary, also used for recovered browser payloads. Symlink checks remain Core-owned. */
export function assertChangeOperation(value: unknown): asserts value is ChangeOperation {
  const operation = value as ChangeOperation;
  assertChangeOperationEnvelope(value);
  assertReadPreconditions(operation);
  assertFilePreconditions(operation);
  assertWritePayloads(operation);
  // Measures the normalized shape, so it runs after the shape checks above.
  if (exceedsProposalByteLimit(normalizedOperation(operation))) throw new ContractError('Operation payload exceeds limit');
}

/** A point-in-time copy of the active editor, including its actual persisted base. */
export interface BrowserEditorDocument {
  sceneId: string;
  documentPath: string;
  documentRevision: string | null;
  /** Combined scene/manuscript revision from the editor's persisted view. */
  sceneRevision: string;
  text: string;
  snapshot: SnapshotId;
  /** Remote baseline, kept distinct from a locally checkpointed editor view. */
  baseSnapshot: SnapshotId;
  /** Exact scene metadata file revision in that remote baseline. */
  baseSceneRevision: string | null;
  /** True while `text` differs from the saved Revision that actions read. */
  unsaved?: boolean;
  /** The author's current non-empty selection in the editor, as it was when this was read. */
  selectedText?: string;
}

/** The open manuscript as it is on screen, including input not yet saved. Offsets are UTF-16 positions in `text`. */
export interface BrowserManuscript {
  sceneId: string;
  documentPath: string;
  text: string;
  selection: { start: number; end: number } | null;
}

/**
 * The complete set of presentation hooks a module may request for the HTML it creates.
 * A module applies each part to the named element only; the host decides the look and may return an empty class.
 * Layout: `stack` (form root), `section` (group; the host draws the divider between groups), `field` (label wrapping one
 * control), `compact` (narrow wrapper of a short control), `consent` (label row of one `check` or `radio`), `actions` (button row).
 * Text: `heading` (section heading, one level only), `help` (explanation), `endpoint` (connection target), `status` (live message),
 * `result` (preformatted output). Lists: `list` (list of results) and `item` (one result; the host draws the divider between items). Controls: `text`, `select`, `check`, `radio`, `primary`, `secondary`.
 * Presentation stays independent of action and HTTP contracts, and adding a part is a contract change.
 */
export type BrowserPanelFormPart =
  | 'stack'
  | 'section'
  | 'heading'
  | 'help'
  | 'field'
  | 'compact'
  | 'consent'
  | 'actions'
  | 'text'
  | 'select'
  | 'check'
  | 'radio'
  | 'primary'
  | 'secondary'
  | 'status'
  | 'endpoint'
  | 'result'
  | 'list'
  | 'item';

/** Browser modules mount real domain UI into shared slots without author approval authority. */
/** A subject of the work the host can show: a Knowledge node or a Story entity, by its canonical ID. */
export interface SubjectReference {
  readonly kind: 'knowledge' | 'story';
  readonly id: string;
}

/** A position in a saved manuscript, not in a snippet or normalized display text. */
export interface ManuscriptReferenceRange {
  revision: { kind: 'id' | 'hash'; value: string };
  start: number;
  end: number;
  quote: string;
}
export interface DocumentReferenceOptions {
  /** Canonical document ID from the source snapshot, not a filename guess. */
  documentId?: string;
  snapshot?: SnapshotId;
  /** Null means a positional source could not establish a range; omission requests the whole document. */
  range?: ManuscriptReferenceRange | null;
  /** Keep the originating temporary reference available while showing the manuscript. */
  keepReference?: boolean;
}

/** A one-shot UI intent; not an inference request or an authorization. */
export interface BrowserSelectionRevisionRequest {
  sceneId: string;
  documentRevision: string | null;
  selectedText: string;
}

export interface BrowserModuleContext {
  projectId: string;
  snapshot: SnapshotId;
  signal: AbortSignal;
  /** Aborted when a version-bound panel loses its read basis, without unmounting its inputs. */
  snapshotSignal?: AbortSignal;
  /** Optional shared presentation; the module owns its DOM and behavior regardless of host styling. */
  formClass?(part: BrowserPanelFormPart): string;
  /** Read on demand so typing does not remount contributions or capture an obsolete draft. */
  readCurrentEditor?(): BrowserEditorDocument | null;
  /** Re-read the active editor when the host commits an updated editor view, without remounting the panel. */
  subscribeCurrentEditor?(listener: () => void): () => void;
  /** Opens the existing revision task with the explicitly selected passage. */
  subscribeSelectionRevision?(listener: (request: BrowserSelectionRevisionRequest) => void): () => void;
  /** Null while no manuscript is on screen or an input conversion is unfinished. */
  readManuscript?(): BrowserManuscript | null;
  /** Selects a range of the open manuscript. False, with nothing moved, once that manuscript is no longer exactly `text`. */
  revealManuscript?(range: { documentPath: string; text: string; start: number; end: number }): boolean;
  invoke(actionId: string, input: unknown): Promise<ActionResult>;
  /** A native reference's loaded title, null if missing, or undefined for an authored path. Never performs I/O. */
  readDocumentTitle?(path: string): string | null | undefined;
  /** Host-validated navigation within the bound project/snapshot. */
  navigateDocument?(path: string, options?: DocumentReferenceOptions): Promise<void>;
  /** Uses the host's existing Knowledge list and search controls. */
  openKnowledgeSearch?(query: string): void;
  /** Shows a subject of the bound project in the host's reference surface. The manuscript stays open. */
  openSubject?(subject: SubjectReference): void;
  /** The Story entity the host asks this panel to open for editing. Replays the pending request on subscribe. */
  subscribeEntityRequest?(listener: (entityId: string) => void): () => void;
  /** The project's loaded documents in outline order, with labels that tell same-titled documents apart. Never performs I/O. */
  listDocuments?(): ReadonlyArray<{ id: string; label: string }>;
  /** Values that outlive a panel's mount, in memory only, for one project and author. Never persisted. */
  memory?: Map<string, unknown>;
  /** The bound snapshot's body path of a listed document, or null while it has no body. */
  resolveDocumentPath?(documentId: string): Promise<string | null>;
  /** Places the host's unreviewed-proposal marker for an artifact into an element the module owns. Returns the removal. */
  mountProposalMarker?(element: HTMLElement, target: { path: string; label: string }): () => void;
  refresh(): Promise<void>;
}
export interface BrowserModuleDefinition {
  mount(contributionId: string, element: HTMLElement, context: BrowserModuleContext): Promise<() => void>;
  /** Public read-only source views receive no author or private-work capability. */
  mountPublic?(
    viewId: string,
    element: HTMLElement,
    request: Request,
    source?: PublicShareReaderSource,
    host?: PublicViewHost,
  ): Promise<() => void>;
}

/** What the host lends a public view: shared presentation and the shared command contract, never a capability. */
export interface PublicViewHost {
  formClass(part: BrowserPanelFormPart): string;
  /** Binds one reader operation and returns the request its control calls. */
  command(operation: PublicViewCommand): () => void;
}

export interface PublicViewCommand {
  /** The screen-catalog control this operation belongs to. */
  id: string;
  args: Readonly<Record<string, string>>;
  label: string;
  blocked: string | null;
  request(): unknown;
}

/** Minimal rendering data supplied to the public share reader, independent of HTTP wire DTOs. */
export interface PublicShareReaderSource {
  loadIndex(): Promise<PublicShareReaderIndex>;
  loadScene(sceneId: string): Promise<PublicShareReaderScene>;
}
export interface PublicShareReaderSceneLink {
  id: string;
  title: string;
}
export interface PublicShareReaderIndex {
  label: string;
  expiresAt: string;
  rootScenes: PublicShareReaderSceneLink[];
  tree: Array<{
    volume: { title: string };
    chapters: Array<{ chapter: { title: string }; scenes: PublicShareReaderSceneLink[] }>;
  }>;
}
export interface PublicShareReaderScene {
  title: string;
  body: string;
}

/** Private owner state for continuing a work on another device; never manuscript content. */
export type RecentActivityDeviceType = 'desktop' | 'mobile';
export interface RecentActivityInput {
  sceneId: string;
  /** Source-compatible 1-based UI sentence position, or null when unknown. */
  sentenceOffset: number | null;
  /** Saved Revision of this sentence position. Omitted when the source text is unverified. */
  baseRevisionId?: string;
  /** Omission preserves this device's previous reading page; null clears it. */
  pageIndex?: number | null;
  deviceType: RecentActivityDeviceType;
}
export interface RecentActivityItem extends RecentActivityInput {
  updatedAt: string;
}
export interface RecentActivityResponse {
  items: RecentActivityItem[];
}
