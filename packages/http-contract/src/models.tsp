import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace Codexia.Http;

/** The single declaration of this request header name: the operation header and the CORS declaration both reference it. */
const RECENT_ACTIVITY_ORDER_HEADER = "X-Codexia-Recent-Activity-Order";

/** The single declaration of the Backup Console write admission header; server hook and Desktop client read it from the generated contract. */
const BACKUP_CSRF_HEADER = "X-Codexia-Csrf";
alias BackupCsrfValue = "1";

alias JsonObject = Record<unknown>;
alias OwnerSessionCookie = ApiKeyAuth<ApiKeyLocation.cookie, "__Host-codexia.session_token">;

// Native persistence uses PostgreSQL UUID identities. Portable archives
// require the lowercase canonical representation emitted by the exporter.
@format("uuid")
scalar PersistenceId extends string;
@pattern("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
scalar ArchiveId extends string;
@minValue(1)
scalar PositiveVersion extends int32;
@minValue(0) @maxValue(1)
scalar UnitConfidence extends float64;
@minLength(1) @maxLength(200) @pattern(".*\\S.*")
scalar PersistenceIdempotencyKey extends string;
@minLength(1) @maxLength(128) @pattern(".*\\S.*")
scalar PersistenceClientId extends string;

model ApiError {
  error: string;
  code: string;
  details?: JsonObject | null;
  ...Record<never>;
}

alias JsonBodyRejected =
  { @statusCode _: 413; @body body: ApiError; } |
  { @statusCode _: 415; @body body: ApiError; };

model Project {
  id: string;
  title: string;
  settings: JsonObject;
  version: int32;
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
  ...Record<never>;
}

model ProjectPageResponse {
  projects: Project[];
  nextCursor: string | null;
  ...Record<never>;
}

model PersistenceStatusResponse {
  available: boolean;
  provider: "postgres" | null;
  ...Record<never>;
}

model PublicShareScope {
  kind: "project" | "volume" | "chapter" | "scene";
  id: string;
  ...Record<never>;
}

model PublicShareSnapshot {
  projectId: string;
  projectVersion: int32;
  ...Record<never>;
}

model PublicShareSceneSummary {
  id: string;
  title: string;
  ...Record<never>;
}

model PublicShareTreeChapter {
  chapter: PublicShareSceneSummary;
  scenes: PublicShareSceneSummary[];
  ...Record<never>;
}

model PublicShareTreeVolume {
  volume: PublicShareSceneSummary;
  chapters: PublicShareTreeChapter[];
  ...Record<never>;
}

model PublicShareIndexBody {
  snapshot: PublicShareSnapshot;
  label: string;
  scope: PublicShareScope;
  expiresAt: utcDateTime;
  sceneCount: int32;
  rootScenes: PublicShareSceneSummary[];
  tree: PublicShareTreeVolume[];
  ...Record<never>;
}

model PublicShareSceneBody {
  snapshot: PublicShareSnapshot;
  id: string;
  title: string;
  body: string;
  ...Record<never>;
}

model PublicShareIndexResponse {
  @header("Cache-Control") cacheControl: "no-store";
  @header("X-Robots-Tag") robotsTag: "noindex, nofollow";
  @header("Referrer-Policy") referrerPolicy: "no-referrer";
  @header("X-Content-Type-Options") contentTypeOptions: "nosniff";
  @body body: PublicShareIndexBody;
}

model PublicShareSceneResponse {
  @header("Cache-Control") cacheControl: "no-store";
  @header("X-Robots-Tag") robotsTag: "noindex, nofollow";
  @header("Referrer-Policy") referrerPolicy: "no-referrer";
  @header("X-Content-Type-Options") contentTypeOptions: "nosniff";
  @body body: PublicShareSceneBody;
}

model OwnerSessionRequest {
  ...Record<never>;
}

model OwnerSessionResponse {
  @header("Cache-Control") cacheControl: "no-store";
  @body body: OwnerSessionBody;
}

model OwnerSessionBody {
  authenticated: true;
  ...Record<never>;
}

model AuthMethodsBody {
  passkey: true;
  /** The owner-activated OIDC provider accepts sign-in. */
  oidc: boolean;
  ...Record<never>;
}

model AuthMethodsResponse {
  @header contentType: "application/json";
  @body body: AuthMethodsBody;
}

model OAuthConsentContextBody {
  client: { name: string; ...Record<never>; };
  requestedScopes: string[];
  redirectUri: string;
  ...Record<never>;
}

alias MemberPermission = "read" | "write" | "propose" | "approve" | "publish" | "manage";

/** Present for an additional user only; the owner is unrestricted. */
model ApiSessionOwner {
  role: "owner";
  ...Record<never>;
}

model ApiSessionMember {
  role: "member";
  createProjects: boolean;
  projects: ApiSessionMemberProject[];
  ...Record<never>;
}

/** Which authority the server confirmed for this user. A client that has not read it holds neither. */
@oneOf
union ApiSessionPrincipal {
  owner: ApiSessionOwner,
  member: ApiSessionMember,
}

model ApiSessionMemberProject {
  projectId: string;
  permissions: MemberPermission[];
}

model ApiSessionBody {
  userId: string;
  authenticated: true;
  authorScope: string;
  principal: ApiSessionPrincipal;
  ...Record<never>;
}

model PublicJobBody {
  id: string;
  type: string;
  status: "queued" | "running" | "done" | "error";
  progress: JobProgress | null;
  result: unknown;
  error: string | null;
  errorCode?: string;
  retryable?: boolean;
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
  finishedAt: utcDateTime | null;
  ...Record<never>;
}

@minValue(0.0) @maxValue(1.0)
scalar JobProgress extends float64;

model InboxItemBody {
  id: string;
  kind: "job-complete";
  jobId: string;
  jobType: string;
  title: string;
  body: string;
  status: "done" | "error";
  read: boolean;
  userId: string | null;
  projectKey: string;
  createdAt: utcDateTime;
  ...Record<never>;
}

model InboxListBody {
  items: InboxItemBody[];
  unreadCount: int32;
  ...Record<never>;
}

model InboxReadAllBody {
  marked: int32;
  ...Record<never>;
}

model InboxReadItemBody {
  item: InboxItemBody;
  ...Record<never>;
}

model RecentActivityItemBody {
  sceneId: string;
  sentenceOffset: int32 | null;
  baseRevisionId?: string;
  pageIndex: int32 | null;
  deviceType: "desktop" | "mobile";
  updatedAt: utcDateTime;
  ...Record<never>;
}

model RecentActivityBody {
  items: RecentActivityItemBody[];
  ...Record<never>;
}

model DesktopModuleResponseItem {
  id: "story" | "diagnostics" | "nlp" | "semantic" | "speaker" | "assistant" | "publishing" | "mcp" | "search";
  availability: "not-included" | "disabled" | "enabled-idle" | "active";
  version?: string;
  activeJobs: int32;
  ...Record<never>;
}

model DesktopContributionResponseItem {
  contractVersion: 1;
  kind: "panel" | "editor-adornment" | "context-action";
  contexts: ("workspace" | "editor" | "reading")[];
  multipleInstances: boolean;
  id: string;
  module: "story" | "diagnostics" | "nlp" | "semantic" | "speaker" | "assistant" | "publishing" | "mcp" | "search";
  title: string;
  category: "research" | "story" | "proofreading" | "speaker" | "publishing" | "assistant";
  summary: string;
  action: string;
  ...Record<never>;
}

model DesktopJobList is Array<PublicJobBody>;
model CommitRecord {
  hash: string;
  date: string;
  message: string;
  ...Record<never>;
}

model CommitRecordList is Array<CommitRecord>;
model DesktopModuleList is Array<DesktopModuleResponseItem>;
model DesktopContributionList is Array<DesktopContributionResponseItem>;

model ProjectObservationBody {
  snapshot?: { projectId?: string; projectVersion?: int32; ...Record<unknown>; };
  observedAt?: utcDateTime;
  state?: "fresh" | "failed" | "unknown";
  ...Record<unknown>;
}

model ProjectReadBody {
  project?: Project;
  observation?: ProjectObservationBody;
  ...Record<unknown>;
}

model ProjectTreeSceneBody {
  id?: string;
  title?: string;
  ...Record<unknown>;
}

model ProjectTreeChapterBody {
  id?: string;
  title?: string;
  scenes?: ProjectTreeSceneBody[];
  ...Record<unknown>;
}

model ProjectTreeVolumeBody {
  id?: string;
  title?: string;
  chapters?: ProjectTreeChapterBody[];
  ...Record<unknown>;
}

model ProjectTreeBody {
  title?: string;
  volumes?: ProjectTreeVolumeBody[];
  ...Record<unknown>;
}

model ProjectTreeResponse {
  snapshot?: JsonObject;
  tree?: ProjectTreeBody;
  ...Record<unknown>;
}

model ProjectSceneBody {
  id?: string;
  title?: string;
  revision?: string;
  ...Record<unknown>;
}

model ManuscriptContentBody {
  path: string;
  content: string;
  revision: string;
  fromUtf16: safeint;
  toUtf16: safeint;
  totalUtf16: safeint;
  nextFromUtf16: safeint | null;
}

model ProjectSceneResponse {
  snapshot?: JsonObject;
  scene?: ProjectSceneBody;
  document?: { ...ManuscriptContentBody; documentId: string; baseRevisionId: string; };
  metadata?: { path?: string; content?: string; revision?: string; ...Record<unknown>; };
  ...Record<unknown>;
}

model ProjectSnapshotResponse {
  snapshot: SnapshotIdBody;
  document: { path: string; @pattern("^[0-9a-f]{64}$") revision: string; ...Record<unknown>; } | null;
  ...Record<unknown>;
}

model ProjectStatusBody {
  projectId?: string;
  projectVersion?: int32;
  state?: "durable";
  ...Record<unknown>;
}

model KnowledgeNodeBody {
  id?: string; projectId?: string; type?: string; name?: string; attributes?: JsonObject;
  status?: "proposed" | "confirmed" | "retired"; version?: int32;
  deletedAt?: utcDateTime | null; createdAt?: utcDateTime; updatedAt?: utcDateTime;
  ...Record<unknown>;
}

model KnowledgeAliasBody {
  id?: string; projectId?: string; nodeId?: string; surface?: string; normalized?: string;
  scope?: string | null; status?: "proposed" | "confirmed" | "ambiguous" | "retired";
  createdAt?: utcDateTime; updatedAt?: utcDateTime;
  ...Record<unknown>;
}

model KnowledgeRelationBody {
  id?: string; projectId?: string; sourceId?: string; targetId?: string; type?: string;
  attributes?: JsonObject; validity?: JsonObject;
  status?: "proposed" | "confirmed" | "rejected" | "retired"; version?: int32;
  createdAt?: utcDateTime; updatedAt?: utcDateTime;
  ...Record<unknown>;
}

// Versioned browse page; every request, filtered or not, returns this shape.
model DesktopPersistenceNodeListBody {
  nodes: KnowledgeNodeBody[];
  nextCursor: string | null;
  projectVersion: int32;
  ...Record<unknown>;
}

model PersistenceNodeBody {
  node?: KnowledgeNodeBody;
  aliases?: KnowledgeAliasBody[];
  relations?: KnowledgeRelationBody[];
  ...Record<unknown>;
}

model EvidenceAnchorBody {
  id?: string; projectId?: string; documentId?: string; revisionId?: string;
  fromUtf16?: int32; toUtf16?: int32; quoteSha256?: string;
  status?: "proposed" | "confirmed" | "needs_review" | "orphaned"; version?: int32;
  createdAt?: utcDateTime; updatedAt?: utcDateTime;
  ...Record<unknown>;
}

model EvidenceQuoteSourceBody {
  revisionId?: string; fromUtf16?: int32; toUtf16?: int32; quoteSha256?: string;
  status?: "proposed" | "confirmed" | "needs_review" | "orphaned"; historical?: boolean;
  ...Record<unknown>;
}

model EvidenceMentionBody {
  link?: PersistenceMentionLink;
  node?: KnowledgeNodeBody | null;
  ...Record<unknown>;
}

model EvidenceAssertionLinkBody {
  link?: JsonObject;
  assertion?: JsonObject | null;
  ...Record<unknown>;
}

model EvidenceAnchorDetailBody {
  anchor?: EvidenceAnchorBody;
  quote?: string;
  quoteSource?: EvidenceQuoteSourceBody | null;
  mentions?: EvidenceMentionBody[];
  assertions?: EvidenceAssertionLinkBody[];
  history?: JsonObject[];
  ...Record<unknown>;
}

model DocumentEvidenceListBody {
  revisionId?: string | null;
  anchors?: EvidenceAnchorDetailBody[];
  ...Record<unknown>;
}

model NodeEvidenceListBody {
  evidence?: EvidenceAnchorDetailBody[];
  ...Record<unknown>;
}

model PersistenceAssertionBody {
  id?: string; projectId?: string; proposition?: JsonObject; modality?: string; perspective?: string;
  narrativeTime?: JsonObject; confidence?: float64 | null;
  status?: "proposed" | "confirmed" | "rejected" | "retired"; version?: int32;
  createdAt?: utcDateTime; updatedAt?: utcDateTime;
  ...Record<unknown>;
}

model AssertionResponseBody {
  assertion?: PersistenceAssertionBody;
  evidence?: JsonObject[];
  ...Record<unknown>;
}

model AssertionEvidenceListBody {
  evidence?: JsonObject[];
  ...Record<unknown>;
}

model PersistenceChangeSetDesktopReadEntry {
  resource: "document" | "module_record" | "knowledge_node" | "knowledge_alias" | "knowledge_relation" | "evidence_anchor" | "mention_link" | "assertion" | "assertion_evidence";
  id: string;
  expectedVersion: int32 | null;
  expectedRevisionId?: string | null;
}

model PersistenceChangeSetDesktopWriteEntry {
  resource: "document" | "module_record" | "knowledge_node" | "knowledge_alias" | "knowledge_relation" | "evidence_anchor" | "mention_link" | "assertion" | "assertion_evidence";
  id: string;
}

model PersistenceChangeSetDesktopProvenance {
  source: string;
  actorId: string | null;
  details: JsonObject;
}

model PersistenceChangeSetDesktopHierarchyParent {
  documentId: string;
  lookupId: string;
}

model PersistenceChangeSetDesktopHierarchy {
  kind: "volume" | "chapter" | "scene";
  logicalId: string;
  volume?: PersistenceChangeSetDesktopHierarchyParent;
  chapter?: PersistenceChangeSetDesktopHierarchyParent;
}

model PersistenceChangeSetDesktopDocumentCreate {
  type: "document.create";
  command: {
    projectId: string;
    documentId?: string;
    parentId?: string | null;
    kind: string;
    title: string;
    orderKey: string;
    appendToEnd?: boolean;
    markdown: string;
    authorId?: string;
    idempotencyKey: string;
  };
  hierarchy?: PersistenceChangeSetDesktopHierarchy;
}

model PersistenceChangeSetDesktopDocumentUpdate {
  type: "document.update";
  command: {
    projectId: string;
    documentId: string;
    @minValue(1) expectedVersion: int32;
    parentId?: string | null;
    title?: string;
    orderKey?: string;
  };
}

model PersistenceChangeSetDesktopDocumentDelete {
  type: "document.delete";
  command: { projectId: string; documentId: string; @minValue(1) expectedVersion: int32; };
}

model PersistenceChangeSetDesktopDocumentSave {
  type: "document.save";
  command: {
    projectId: string;
    documentId: string;
    baseRevisionId: string;
    changes: DocumentChange[];
    @pattern("^[0-9a-f]{64}$") resultingSha256: string;
    authorId?: string;
    clientId?: string;
    idempotencyKey: string;
  };
}

model PersistenceChangeSetDesktopDocumentRestore {
  type: "document.restore";
  command: {
    projectId: string;
    documentId: string;
    baseRevisionId: string;
    sourceRevisionId: string;
    authorId?: string;
    idempotencyKey: string;
  };
}

model PersistenceChangeSetDesktopModuleRecordSave {
  type: "module.record.save";
  command: { projectId: string; moduleId: string; key: string; value: JsonObject; expectedVersion: int32 | null; };
}

model PersistenceChangeSetDesktopStoryArtifactSave {
  type: "story.artifact.save";
  command: { projectId: string; path: string; content: string | null; expectedVersion: int32 | null; };
}

model PersistenceChangeSetDesktopModuleArtifactSave {
  type: "module.artifact.save";
  command: { projectId: string; moduleId: string; path: string; content: string | null; expectedVersion: int32 | null; };
}

model PersistenceChangeSetDesktopScratchFileSave {
  type: "scratch.file.save";
  command: { projectId: string; path: string; content: string; encoding: "utf8" | "base64"; expectedVersion: int32 | null; };
}

model PersistenceChangeSetDesktopStoryHierarchySave {
  type: "story.hierarchy.save";
  command: {
    projectId: string; documentId: string; metadataPath: string; manuscriptPath?: string;
    metadata: JsonObject; expectedVersion: int32 | null;
  };
}

model PersistenceChangeSetDesktopKnowledgeNodeSave {
  type: "knowledge.node.save";
  command: {
    projectId: string; id: string; type: string; name: string; attributes: JsonObject;
    status: "proposed" | "confirmed" | "retired"; expectedVersion: int32 | null;
  };
}

model PersistenceChangeSetDesktopKnowledgeAliasSave {
  type: "knowledge.alias.save";
  command: {
    projectId: string; id: string; nodeId: string; surface: string; normalized: string; scope: string | null;
    status: "proposed" | "confirmed" | "ambiguous" | "retired";
  };
}

model PersistenceChangeSetDesktopKnowledgeRelationSave {
  type: "knowledge.relation.save";
  command: {
    projectId: string; id: string; sourceId: string; targetId: string; type: string;
    attributes: JsonObject; validity: JsonObject;
    status: "proposed" | "confirmed" | "rejected" | "retired"; expectedVersion: int32 | null;
  };
}

model PersistenceChangeSetDesktopEvidenceAnchorSave {
  type: "evidence.anchor.save";
  command: {
    projectId: string; id: string; documentId: string; revisionId: string;
    @minValue(0) fromUtf16: int32; @minValue(0) toUtf16: int32;
    @pattern("^[0-9a-f]{64}$") quoteSha256: string;
    status: "proposed" | "confirmed" | "needs_review" | "orphaned";
    expectedVersion: int32 | null;
  };
}

model PersistenceChangeSetDesktopEvidenceMentionSave {
  type: "evidence.mention.save";
  command: {
    projectId: string; evidenceId: string; nodeId: string; source: string;
    confidence: float64 | null; extractorVersion: string | null;
    status: "proposed" | "confirmed" | "ambiguous" | "rejected";
  };
}

model PersistenceChangeSetDesktopEvidenceAssertionSave {
  type: "evidence.assertion.save";
  command: {
    projectId: string; id: string; proposition: JsonObject; modality: string; perspective: string;
    narrativeTime: JsonObject; confidence: float64 | null;
    status: "proposed" | "confirmed" | "rejected" | "retired"; expectedVersion: int32 | null;
  };
}

model PersistenceChangeSetDesktopEvidenceAssertionLink {
  type: "evidence.assertion.link";
  command: {
    projectId: string; assertionId: string; evidenceId: string;
    role: "supports" | "contradicts" | "quotes" | "context";
  };
}

model PersistenceChangeSetDesktopFactReviewSave {
  type: "evidence.fact-review.save";
  command: { projectId: string; assertionId: string; reviews: PersistenceFactReview[]; expectedVersion: int32 | null; };
}

model PersistenceChangeSetDesktopKnowledgeMerge {
  type: "knowledge.merge";
  command: {
    projectId: string; sourceId: string; targetId: string; @minValue(1) projectVersion: int32;
    @pattern("^[0-9a-f]{64}$") previewDigest: string; actorId?: string;
    origin: "author" | "external-agent"; auditId: string; generatedAliasId: string; plan: JsonObject;
  };
}

union PersistenceChangeSetDesktopOperation {
  documentCreate: PersistenceChangeSetDesktopDocumentCreate,
  documentUpdate: PersistenceChangeSetDesktopDocumentUpdate,
  documentDelete: PersistenceChangeSetDesktopDocumentDelete,
  documentSave: PersistenceChangeSetDesktopDocumentSave,
  documentRestore: PersistenceChangeSetDesktopDocumentRestore,
  moduleRecordSave: PersistenceChangeSetDesktopModuleRecordSave,
  storyArtifactSave: PersistenceChangeSetDesktopStoryArtifactSave,
  storyHierarchySave: PersistenceChangeSetDesktopStoryHierarchySave,
  scratchFileSave: PersistenceChangeSetDesktopScratchFileSave,
  moduleArtifactSave: PersistenceChangeSetDesktopModuleArtifactSave,
  knowledgeNodeSave: PersistenceChangeSetDesktopKnowledgeNodeSave,
  knowledgeAliasSave: PersistenceChangeSetDesktopKnowledgeAliasSave,
  knowledgeRelationSave: PersistenceChangeSetDesktopKnowledgeRelationSave,
  evidenceAnchorSave: PersistenceChangeSetDesktopEvidenceAnchorSave,
  evidenceMentionSave: PersistenceChangeSetDesktopEvidenceMentionSave,
  evidenceAssertionSave: PersistenceChangeSetDesktopEvidenceAssertionSave,
  evidenceAssertionLink: PersistenceChangeSetDesktopEvidenceAssertionLink,
  evidenceFactReviewSave: PersistenceChangeSetDesktopFactReviewSave,
  knowledgeMerge: PersistenceChangeSetDesktopKnowledgeMerge,
}

model PersistenceChangeSetDesktopBody {
  id: string;
  projectId: string;
  authorId?: string;
  status: "proposed" | "approved" | "applied" | "rejected";
  operations: PersistenceChangeSetDesktopOperation[];
  readSet: PersistenceChangeSetDesktopReadEntry[];
  writeSet: PersistenceChangeSetDesktopWriteEntry[];
  provenance: PersistenceChangeSetDesktopProvenance;
  @minValue(1) version: int32;
  idempotencyKey: string;
  createdAt: utcDateTime;
  approvedAt: utcDateTime | null;
  approvedBy?: string | null;
  appliedAt: utcDateTime | null;
  rejectedAt: utcDateTime | null;
  rejectedBy?: string | null;
}

model PersistenceChangeSetDesktopListBody {
  changeSets: PersistenceChangeSetDesktopBody[];
}

model PersistenceChangeSetDesktopResponseBody {
  changeSet: PersistenceChangeSetDesktopBody;
  receipt?: PersistenceChangeSetDesktopApplicationBody | null;
}

model PersistenceChangeSetDesktopApprovalBody {
  changeSet: PersistenceChangeSetDesktopBody;
}

model PersistenceChangeSetDesktopApplicationBody {
  changeSet: PersistenceChangeSetDesktopBody;
  results: JsonObject[];
  replayed: boolean;
  beforeProjectVersion?: PositiveVersion;
  afterProjectVersion?: PositiveVersion;
}

model DesktopCoreReviewFeedItem {
  kind: "core-proposal";
  id: string;
  projectId: string;
  createdAt: utcDateTime;
  state: "proposed" | "partially_approved" | "approved" | "applied";
  approvalModel: "per-operation";
  applicationModel: "per-operation";
  status: CoreProposalStatusBody;
  receipts: ProposalApplyReceiptBody[];
  stale: boolean;
}

model DesktopNativeReviewFeedItem {
  kind: "native-change-set";
  id: string;
  projectId: string;
  createdAt: utcDateTime;
  state: "proposed" | "approved" | "applied" | "rejected";
  approvalModel: "whole-change-set";
  applicationModel: "transaction";
  changeSet: PersistenceChangeSetDesktopBody;
  receipt: PersistenceChangeSetDesktopApplicationBody | null;
}

union DesktopReviewFeedItem {
  coreProposal: DesktopCoreReviewFeedItem,
  nativeChangeSet: DesktopNativeReviewFeedItem,
}

// A cursor is base64url JSON of the last record's kind, ID and UTC microsecond timestamp.
@minLength(1) @maxLength(512) @pattern("^[A-Za-z0-9_-]+$")
scalar ReviewFeedCursor extends string;

model DesktopReviewFeedBody {
  items: DesktopReviewFeedItem[];
  nextCursor?: ReviewFeedCursor;
}

model PersistenceChangeSetResultBody {
  changeSet: PersistenceChangeSetDesktopBody;
  replayed: boolean;
}

model KnowledgeMergePreviewBody {
  projectVersion?: int32;
  source?: KnowledgeNodeBody;
  target?: KnowledgeNodeBody;
  sourceAliases?: KnowledgeAliasBody[];
  targetAliases?: KnowledgeAliasBody[];
  sourceRelations?: KnowledgeRelationBody[];
  targetRelations?: KnowledgeRelationBody[];
  sourceMentions?: JsonObject[];
  targetMentions?: JsonObject[];
  assertions?: PersistenceAssertionBody[];
  conflicts?: string[];
  previewDigest?: string;
  ...Record<unknown>;
}

model KnowledgeMergeResultBody {
  target?: KnowledgeNodeBody;
  source?: KnowledgeNodeBody;
  auditId?: string;
  ...Record<unknown>;
}

model SnapshotIdBody {
  projectId: string;
  @minValue(1)
  projectVersion: int32;
  ...Record<unknown>;
}

model CoreChangeProposalBody {
  id: string;
  snapshot: SnapshotIdBody;
  operations: JsonObject[];
  source: "author" | "module" | "mcp";
  evidence?: CoreProposalEvidenceBody[];
  ...Record<unknown>;
}

model CoreProposalFileRevisionBody {
  path: string;
  revision: string | null;
  ...Record<unknown>;
}

model CoreProposalEvidenceBody {
  id: string;
  snapshot: SnapshotIdBody;
  module: "story" | "diagnostics" | "nlp" | "semantic" | "speaker" | "assistant" | "publishing" | "mcp" | "search";
  kind: string;
  paths: CoreProposalFileRevisionBody[];
  details: unknown;
  ...Record<unknown>;
}

model CoreProposalStatusBody {
  proposal: CoreChangeProposalBody;
  payloadComplete?: boolean;
  originalDigest?: string;
  createdBy?: { subject: string; clientId?: string; };
  operationIds?: string[];
  state: "proposed" | "partially_approved" | "approved" | "applied";
  approvedOperationIds: string[];
  approvedByOperationId?: Record<string>;
  coauthor?: { clientId: string; subject: string; grantRevision: int32; beforeProjectVersion: int32; afterProjectVersion: int32; };
  applications: ProposalApplyReceiptBody[];
  appliedOperationIds: string[];
  stale: boolean;
  ...Record<unknown>;
}

model ProposalListBody {
  proposals: CoreProposalStatusBody[];
  ...Record<unknown>;
}

model ProjectReviewQueueBody {
  snapshot?: JsonObject;
  proposals?: CoreProposalStatusBody[];
  ...Record<unknown>;
}

model ProjectActionDescriptorBody {
  id?: string;
  module?: string;
  effect?: "read" | "compute" | "propose";
  job?: boolean;
  ...Record<unknown>;
}

model ProjectActionsBody {
  actions?: ProjectActionDescriptorBody[];
  ...Record<unknown>;
}

model ManuscriptSnapshotMetaBody {
  id?: string; sceneId?: string; manuscriptId?: string; createdAt?: int64;
  charCount?: int32; source?: "postgres"; label?: string;
  trigger?: "manual" | "submit" | "idle";
  ...Record<unknown>;
}

model ManuscriptSnapshotListBody {
  snapshot?: JsonObject;
  snapshots?: ManuscriptSnapshotMetaBody[];
  documentId: string;
  headRevisionId: string | null;
  nextBefore: string | null;
  ...Record<unknown>;
}

model ManuscriptSnapshotReadBody {
  snapshot?: JsonObject;
  manuscriptSnapshot?: {
    id?: string; sceneId?: string; manuscriptId?: string; createdAt?: int64; charCount?: int32;
    source?: "postgres"; label?: string; trigger?: "manual" | "submit" | "idle";
    documentId: string;
    document?: ManuscriptContentBody;
    ...Record<unknown>;
  };
  ...Record<unknown>;
}

model SearchResultBody {
  id?: string; type?: "scene" | "chapter" | "volume" | "manuscript";
  name?: string; snippet?: string; filePath?: string; score?: float64;
  field?: "body" | "name"; offset?: int32; length?: int32;
  ...Record<unknown>;
}

model ProjectSearchBody {
  snapshot?: JsonObject;
  projectVersion?: PositiveVersion;
  query?: string;
  results?: SearchResultBody[];
  ...Record<unknown>;
}

model SceneWritingStatsBody {
  sceneId?: string; charCount?: int32; pages400?: float64; status?: string;
  ...Record<unknown>;
}

model ChapterWritingStatsBody {
  chapterId?: string; charCount?: int32; pages400?: float64; scenes?: SceneWritingStatsBody[];
  ...Record<unknown>;
}

model VolumeWritingStatsBody {
  volumeId?: string; charCount?: int32; pages400?: float64; chapters?: ChapterWritingStatsBody[];
  ...Record<unknown>;
}

model WritingStatsBody {
  totalCharCount?: int32; totalPages400?: float64; volumes?: VolumeWritingStatsBody[];
  sceneById?: Record<SceneWritingStatsBody>;
  ...Record<unknown>;
}

model WritingStatsResponseBody {
  snapshot?: JsonObject;
  stats?: WritingStatsBody;
  ...Record<unknown>;
}

model ProposalApplyReceiptBody {
  operationId: string;
  generation: int32;
  @minValue(1)
  projectVersion: int32;
  revisions: CoreProposalFileRevisionBody[];
  ...Record<unknown>;
  appliedAt?: string;
  appliedBy?: string;
  operationDigest?: string;
  beforeProjectVersion?: PositiveVersion;
}

model ScratchAttachmentBody {
  filename?: string; path?: string; mimeType?: string;
  ...Record<unknown>;
}

model ScratchCreateBody {
  id?: string; path?: string; createdAt?: utcDateTime;
  source?: "voice" | "camera" | "text"; sceneId?: string | null;
  attachments?: ScratchAttachmentBody[];
  changeSet?: { id: string; projectId: string; };
  ...Record<unknown>;
}

// Desktop Web requests the synchronous result variant only. Async 202 job
// responses remain an explicit operation result, but are rejected by its
// generated client schema and handled through the job APIs.
model DesktopActionSuccessBody {
  ok: true;
  snapshot: SnapshotIdBody;
  data: unknown;
  changeSets?: { id: string; projectId: string; }[];
  ...Record<unknown>;
}

model DesktopActionFailureBody {
  ok: false;
  snapshot: SnapshotIdBody;
  error: { code: string; message: string; retryable: boolean; ...Record<unknown>; };
  ...Record<unknown>;
}

union DesktopActionResultBody {
  success: DesktopActionSuccessBody;
  failure: DesktopActionFailureBody;
}

const PROJECT_TITLE_MAX_LENGTH = 256;
const DOCUMENT_TITLE_MAX_LENGTH = 256;

model CoreProjectCreateRequest {
  @pattern(".*\\S.*")
  @minLength(1)
  @maxLength(PROJECT_TITLE_MAX_LENGTH)
  title: string;
  ...Record<never>;
}

model PersistenceProjectCreateRequest {
  id?: PersistenceId;
  @pattern(".*\\S.*")
  @minLength(1)
  @maxLength(PROJECT_TITLE_MAX_LENGTH)
  title: string;
  settings?: JsonObject;
  ...Record<never>;
}

model PersistenceProjectUpdateRequest {
  @minValue(1)
  expectedVersion: int32;
  @pattern(".*\\S.*")
  @minLength(1)
  @maxLength(PROJECT_TITLE_MAX_LENGTH)
  title?: string;
  settings?: JsonObject;
  ...Record<never>;
}

model PersistenceDocumentCreateRequest {
  documentId?: PersistenceId;
  parentId?: PersistenceId | null;
  @minLength(1) @maxLength(64) @pattern(".*\\S.*")
  kind: string;
  @minLength(1) @maxLength(DOCUMENT_TITLE_MAX_LENGTH) @pattern(".*\\S.*")
  title: string;
  @maxLength(512)
  orderKey?: string;
  appendToEnd?: boolean;
  markdown: string;
  ...Record<never>;
}

@extension("dependentRequired", #{ position: #["projectVersion"] })
model PersistenceDocumentMetadataRequest {
  @minValue(1)
  expectedVersion: int32;
  parentId?: PersistenceId | null;
  @minLength(1) @maxLength(DOCUMENT_TITLE_MAX_LENGTH) @pattern(".*\\S.*")
  title?: string;
  @minLength(1) @maxLength(256) @pattern(".*\\S.*")
  orderKey?: string;
  @minValue(1)
  position?: int32;
  @doc("Project version the caller observed. Required when position is given; a move without position does not need it. A supplied version that is stale is rejected as a conflict.")
  @minValue(1)
  projectVersion?: int32;
  ...Record<never>;
}

model PersistenceDocumentDeleteRequest {
  @minValue(1)
  expectedVersion: int32;
  ...Record<never>;
}

model PersistenceDocumentRestoreRequest {
  baseRevisionId: PersistenceId;
  sourceRevisionId: PersistenceId;
  ...Record<never>;
}

model PersistenceAnchorCreateRequest {
  id?: PersistenceId;
  revisionId: PersistenceId;
  @minValue(0)
  fromUtf16: int32;
  @minValue(0)
  toUtf16: int32;
  status?: "proposed" | "confirmed";
  nodeId?: PersistenceId;
  ...Record<never>;
}

model PersistenceAnchorUpdateRequest {
  revisionId: PersistenceId;
  @minValue(0)
  fromUtf16: int32;
  @minValue(0)
  toUtf16: int32;
  status: "proposed" | "confirmed";
  @minValue(1)
  expectedVersion: int32;
  ...Record<never>;
}

model PersistenceAnchorAssertionRequest {
  id: PersistenceId;
  nodeId: PersistenceId;
  @minLength(1) @maxLength(4000) @pattern(".*\\S.*")
  statement: string;
  modality: "fact" | "belief" | "disclosure" | "hypothesis";
  @minLength(1) @maxLength(128) @pattern(".*\\S.*")
  perspective: string;
  revisionId: PersistenceId;
  @minValue(1)
  expectedAnchorVersion: int32;
  ...Record<never>;
}

model PersistenceMentionCreateRequest {
  nodeId: PersistenceId;
  status?: "proposed" | "confirmed" | "ambiguous" | "rejected";
  ...Record<never>;
}

model PersistenceKnowledgeNodeUpdateRequest {
  @minLength(1) @maxLength(64) @pattern(".*\\S.*")
  type: string;
  @minLength(1) @maxLength(512) @pattern(".*\\S.*")
  name: string;
  attributes: JsonObject;
  status: "proposed" | "confirmed" | "retired";
  expectedVersion?: PositiveVersion | null;
  ...Record<never>;
}

model PersistenceKnowledgeAliasCreateRequest {
  id?: PersistenceId;
  @minLength(1) @maxLength(512) @pattern(".*\\S.*")
  surface: string;
  @minLength(1) @maxLength(512) @pattern(".*\\S.*")
  normalized: string;
  scope?: string | null;
  status?: "proposed" | "confirmed" | "ambiguous" | "retired";
  ...Record<never>;
}

model PersistenceKnowledgeRelationCreateRequest {
  id?: PersistenceId;
  targetId: PersistenceId;
  @minLength(1) @maxLength(128) @pattern(".*\\S.*")
  type: string;
  attributes?: JsonObject;
  validity?: JsonObject;
  status?: "proposed" | "confirmed" | "rejected" | "retired";
  expectedVersion?: PositiveVersion | null;
  ...Record<never>;
}

model PersistenceAssertionUpdateRequest {
  proposition: JsonObject;
  @minLength(1) @maxLength(128) @pattern(".*\\S.*")
  modality: string;
  @minLength(1) @maxLength(128) @pattern(".*\\S.*")
  perspective: string;
  narrativeTime?: JsonObject;
  confidence?: UnitConfidence | null;
  status: "proposed" | "confirmed" | "rejected" | "retired";
  expectedVersion: PositiveVersion | null;
  /** Review decisions made on this unsaved change, recorded only when the assertion is saved. */
  @maxItems(500)
  reviews?: PersistenceFactReview[];
  // History version the author saw when deciding `reviews`. Not a doc comment: the Swift projection accepts bare nullable unions only.
  reviewsVersion?: PositiveVersion | null;
  ...Record<never>;
}

model PersistenceFactReview {
  evidenceId: PersistenceId;
  /** Opaque identity of the reviewed value and passage. */
  @minLength(1) @maxLength(1024)
  basis: string;
  decision: "revise" | "checked" | "keep";
  ...Record<never>;
}

model PersistenceFactReviewCreateRequest {
  review: PersistenceFactReview;
  expectedVersion: PositiveVersion | null;
  ...Record<never>;
}

model PersistenceFactReviewHistory {
  /** Newest first. */
  reviews: PersistenceFactReview[];
  version: PositiveVersion | null;
  ...Record<never>;
}

model PersistenceAssertionEvidenceCreateRequest {
  /** Reject a different role on an existing link instead of replacing it. */
  addOnly?: boolean;
  evidenceId: PersistenceId;
  role: "supports" | "contradicts" | "quotes" | "context";
  ...Record<never>;
}

model PersistenceAssertionEnvelope {
  assertion: JsonObject;
  ...Record<never>;
}

model PersistenceKnowledgeNodeEnvelope {
  node: JsonObject;
  ...Record<never>;
}

model PersistenceKnowledgeAliasEnvelope {
  @encodedName("application/json", "alias") aliasValue: JsonObject;
  ...Record<never>;
}

model PersistenceKnowledgeRelationEnvelope {
  relation: JsonObject;
  ...Record<never>;
}

model PersistenceEvidenceEnvelope {
  evidence: JsonObject;
  ...Record<never>;
}

model PersistenceMentionLink {
  projectId: string;
  evidenceId: string;
  nodeId: string;
  status: "proposed" | "confirmed" | "ambiguous" | "rejected";
  source: string;
  confidence: float64 | null;
  extractorVersion: string | null;
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
  ...Record<never>;
}

@doc("A module ID, a colon and a record key.")
@maxLength(1537)
scalar ArchiveOmittedRecord extends string;

model WorkArchiveExportProject {
  @minLength(1) @maxLength(512)
  title: string;
  settings: JsonObject;
  ...Record<never>;
}

model WorkArchiveExportDocument {
  id: ArchiveId;
  parentId: ArchiveId | null;
  @minLength(1) @maxLength(512)
  kind: string;
  @minLength(1) @maxLength(512)
  title: string;
  @maxLength(512)
  orderKey: string;
  markdown: string;
  revisionId: ArchiveId;
  ...Record<never>;
}

model WorkArchiveExportKnowledgeNode {
  id: ArchiveId;
  @minLength(1) @maxLength(512)
  type: string;
  @minLength(1) @maxLength(512)
  name: string;
  attributes: JsonObject;
  status: "proposed" | "confirmed" | "retired";
  ...Record<never>;
}

model WorkArchiveExportKnowledgeAlias {
  id: ArchiveId;
  nodeId: ArchiveId;
  @minLength(1) @maxLength(512)
  surface: string;
  @minLength(1) @maxLength(512)
  normalized: string;
  scope: string | null;
  status: "proposed" | "confirmed" | "ambiguous" | "retired";
  ...Record<never>;
}

model WorkArchiveExportKnowledgeRelation {
  id: ArchiveId;
  sourceId: ArchiveId;
  targetId: ArchiveId;
  @minLength(1) @maxLength(512)
  type: string;
  attributes: JsonObject;
  validity: JsonObject;
  status: "proposed" | "confirmed" | "rejected" | "retired";
  ...Record<never>;
}

model WorkArchiveExportKnowledge {
  @maxItems(999)
  nodes: WorkArchiveExportKnowledgeNode[];
  @maxItems(10000)
  aliases: WorkArchiveExportKnowledgeAlias[];
  @maxItems(10000)
  relations: WorkArchiveExportKnowledgeRelation[];
  ...Record<never>;
}

model WorkArchiveExportAnchor {
  id: ArchiveId;
  documentId: ArchiveId;
  revisionId: ArchiveId;
  @minValue(0) fromUtf16: int32;
  @minValue(0) toUtf16: int32;
  @pattern("^[0-9a-f]{64}$")
  quoteSha256: string;
  status: "proposed" | "confirmed" | "needs_review" | "orphaned";
  ...Record<never>;
}

model WorkArchiveExportMention {
  evidenceId: ArchiveId;
  nodeId: ArchiveId;
  status: "proposed" | "confirmed" | "ambiguous" | "rejected";
  @minLength(1) @maxLength(512)
  source: string;
  confidence: UnitConfidence | null;
  extractorVersion: string | null;
  ...Record<never>;
}

model WorkArchiveExportAssertion {
  id: ArchiveId;
  proposition: JsonObject;
  @minLength(1) @maxLength(512)
  modality: string;
  @minLength(1) @maxLength(512)
  perspective: string;
  narrativeTime: JsonObject;
  confidence: UnitConfidence | null;
  status: "proposed" | "confirmed" | "rejected" | "retired";
  ...Record<never>;
}

model WorkArchiveExportAssertionEvidence {
  assertionId: ArchiveId;
  evidenceId: ArchiveId;
  role: "supports" | "contradicts" | "quotes" | "context";
  ...Record<never>;
}

model WorkArchiveExportUnresolvedEvidence {
  @maxItems(20000)
  anchors: WorkArchiveExportAnchor[];
  @maxItems(40000)
  mentions: WorkArchiveExportMention[];
  @maxItems(40000)
  assertionEvidence: WorkArchiveExportAssertionEvidence[];
  ...Record<never>;
}

model WorkArchiveExportEvidence {
  @maxItems(10000)
  anchors: WorkArchiveExportAnchor[];
  @maxItems(40000)
  mentions: WorkArchiveExportMention[];
  @maxItems(999)
  assertions: WorkArchiveExportAssertion[];
  @maxItems(40000)
  assertionEvidence: WorkArchiveExportAssertionEvidence[];
  unresolved: WorkArchiveExportUnresolvedEvidence;
  ...Record<never>;
}

model WorkArchiveExportModuleRecord {
  @minLength(1) @maxLength(512)
  moduleId: string;
  @doc("An artifact is keyed by its project path.")
  @minLength(1) @maxLength(1024)
  key: string;
  value: JsonObject;
  ...Record<never>;
}

model WorkArchiveExport {
  format: "codexia-work/v1";
  project: WorkArchiveExportProject;
  @maxItems(999)
  documents: WorkArchiveExportDocument[];
  knowledge: WorkArchiveExportKnowledge;
  evidence: WorkArchiveExportEvidence;
  @maxItems(10000)
  moduleRecords: WorkArchiveExportModuleRecord[];
  @maxItems(10000)
  omittedRecords: ArchiveOmittedRecord[];
  ...Record<never>;
}

// Import and export share the same portable v1 wire shape.
model WorkArchive is WorkArchiveExport;

model WorkImportResult {
  project: Project;
  replayed: boolean;
  unresolvedAnchors: int32;
  omittedRecords: int32;
  ...Record<never>;
}

model ProjectResponse {
  project: Project;
  ...Record<never>;
}

@minLength(1) @maxLength(512) @pattern(".*\\S.*")
scalar NativeOperationText extends string;

model NativeKnowledgeNodeSaveRequest {
  type: "knowledge.node.save";
  command: {
    projectId: PersistenceId; id: PersistenceId; type: NativeOperationText; name: NativeOperationText;
    attributes: JsonObject; status: "proposed" | "confirmed" | "retired"; expectedVersion: PositiveVersion | null;
    ...Record<never>;
  };
  ...Record<never>;
}

model NativeKnowledgeAliasSaveRequest {
  type: "knowledge.alias.save";
  command: {
    projectId: PersistenceId; id: PersistenceId; nodeId: PersistenceId; surface: NativeOperationText;
    normalized: NativeOperationText; scope: NativeOperationText | null; status: "proposed" | "confirmed" | "ambiguous" | "retired";
    ...Record<never>;
  };
  ...Record<never>;
}

model NativeKnowledgeRelationSaveRequest {
  type: "knowledge.relation.save";
  command: {
    projectId: PersistenceId; id: PersistenceId; sourceId: PersistenceId; targetId: PersistenceId;
    type: NativeOperationText; attributes: JsonObject; validity: JsonObject;
    status: "proposed" | "confirmed" | "rejected" | "retired"; expectedVersion: PositiveVersion | null;
    ...Record<never>;
  };
  ...Record<never>;
}

model NativeEvidenceAnchorSaveRequest {
  type: "evidence.anchor.save";
  command: {
    projectId: PersistenceId; id: PersistenceId; documentId: PersistenceId; revisionId: PersistenceId;
    @minValue(0) fromUtf16: int32; @minValue(1) toUtf16: int32; @pattern("^[0-9a-f]{64}$") quoteSha256: string;
    status: "proposed" | "confirmed" | "needs_review" | "orphaned"; expectedVersion: PositiveVersion | null;
    ...Record<never>;
  };
  ...Record<never>;
}

model NativeEvidenceMentionSaveRequest {
  type: "evidence.mention.save";
  command: {
    projectId: PersistenceId; evidenceId: PersistenceId; nodeId: PersistenceId;
    source: NativeOperationText; confidence: UnitConfidence | null; extractorVersion: NativeOperationText | null;
    status: "proposed" | "confirmed" | "ambiguous" | "rejected";
    ...Record<never>;
  };
  ...Record<never>;
}

model NativeEvidenceAssertionSaveRequest {
  type: "evidence.assertion.save";
  command: {
    projectId: PersistenceId; id: PersistenceId; proposition: JsonObject; modality: NativeOperationText;
    perspective: NativeOperationText; narrativeTime: JsonObject; confidence: UnitConfidence | null;
    status: "proposed" | "confirmed" | "rejected" | "retired"; expectedVersion: PositiveVersion | null;
    ...Record<never>;
  };
  ...Record<never>;
}

model NativeEvidenceAssertionLinkRequest {
  type: "evidence.assertion.link";
  command: {
    projectId: PersistenceId; assertionId: PersistenceId; evidenceId: PersistenceId;
    role: "supports" | "contradicts" | "quotes" | "context";
    ...Record<never>;
  };
  ...Record<never>;
}

model NativeEvidenceFactReviewSaveRequest {
  type: "evidence.fact-review.save";
  command: {
    projectId: PersistenceId; assertionId: PersistenceId; @minItems(1) @maxItems(500) reviews: PersistenceFactReview[];
    expectedVersion: PositiveVersion | null;
    ...Record<never>;
  };
  ...Record<never>;
}

union NativeChangeSetOperationRequest {
  nativeKnowledgeNodeSave: NativeKnowledgeNodeSaveRequest,
  nativeKnowledgeAliasSave: NativeKnowledgeAliasSaveRequest,
  nativeKnowledgeRelationSave: NativeKnowledgeRelationSaveRequest,
  nativeEvidenceAnchorSave: NativeEvidenceAnchorSaveRequest,
  nativeEvidenceMentionSave: NativeEvidenceMentionSaveRequest,
  nativeEvidenceAssertionSave: NativeEvidenceAssertionSaveRequest,
  nativeEvidenceAssertionLink: NativeEvidenceAssertionLinkRequest,
  nativeEvidenceFactReviewSave: NativeEvidenceFactReviewSaveRequest,
}

model ProposeChangeSetRequest {
  @minValue(1)
  projectVersion: int32;
  @minItems(1)
  @maxItems(50)
  @doc("Every command targets the path project; native write identities are unique, and operations are limited to 256,000 UTF-8 JSON bytes.")
  operations: NativeChangeSetOperationRequest[];
  ...Record<never>;
}

model ChangeSetActionRequest {
  @minValue(1)
  expectedVersion: int32;
  ...Record<never>;
}

model KnowledgeMergePreviewRequest {
  targetId: PersistenceId;
  ...Record<never>;
}

model KnowledgeMergeRequest {
  targetId: PersistenceId;
  confirm: true;
  @minValue(0)
  projectVersion: int32;
  @minLength(64)
  @maxLength(64)
  @pattern("^[0-9a-f]{64}$")
  previewDigest: string;
  ...Record<never>;
}

model NoAuth {
  type: "noAuth";
}

model HealthResponse {
  status: "ok";
  ...Record<never>;
}

model ReadinessResponse {
  ok: boolean;
  pendingRequests?: int32;
  persistenceReady?: boolean;
  started?: boolean;
  ...Record<never>;
}

model ReadinessSuccess {
  @header("Cache-Control") cacheControl: "no-store";
  @body body: ReadinessResponse;
}

model ReadinessUnavailable {
  @statusCode statusCode: 503;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: ReadinessResponse;
}

// HEAD responses retain applicable representation headers but never a body.
model HeadJsonResponse {
  @header contentType: "application/json";
}

model VersionResponse {
  name: "codexia";
  version: string;
  contractVersion: int32;
  apiEpoch?: int32;
  profile: "core" | "full";
  auth: string[];
  runtime: JsonObject;
  modules: JsonObject[];
  ...Record<never>;
}

model EventStream {
  @header contentType: "text/event-stream";
  @header("Cache-Control") cacheControl?: string;
  @body body: string;
}

model McpEventStream {
  @header contentType: "text/event-stream";
  @header("MCP-Protocol-Version") protocolVersion?: string;
  @header("WWW-Authenticate") wwwAuthenticate?: string;
  @body body: string;
}

model McpJsonResponse {
  @header contentType: "application/json";
  @header("MCP-Protocol-Version") protocolVersion?: string;
  @header("WWW-Authenticate") wwwAuthenticate?: string;
  @body body: JsonObject;
}

model McpParseError {
  jsonrpc: "2.0";
  id: null;
  error: { code: -32700; message: string; };
  ...Record<never>;
}

model McpAdmissionBadRequest {
  @statusCode statusCode: 400;
  @body body: ApiError;
}

model McpAdmissionForbidden {
  @statusCode statusCode: 403;
  @body body: ApiError;
}

model McpAdmissionNotFound {
  @statusCode statusCode: 404;
  @body body: ApiError;
}

model McpAdmissionUnavailable {
  @statusCode statusCode: 503;
  @body body: ApiError;
}

model McpMethodDeniedError {
  jsonrpc: "2.0";
  id: null;
  error: { code: -32000; message: string; };
  ...Record<never>;
}

model McpMethodDenied {
  @statusCode statusCode: 405;
  @header("Allow") allow: "POST";
  @body body: McpMethodDeniedError;
}

model McpAcceptedResponse {
  @statusCode statusCode: 202;
  @header("MCP-Protocol-Version") protocolVersion?: string;
  @body body?: JsonObject;
}

model SaveDocumentRequest {
  baseRevisionId: PersistenceId;
  changes: DocumentChange[];
  @pattern("^[0-9a-f]{64}$")
  resultingSha256: string;
  clientId?: PersistenceClientId;
  ...Record<never>;
}

model DocumentChange {
  @minValue(0)
  fromUtf16: int32;
  @minValue(0)
  toUtf16: int32;
  insert: string;
  ...Record<never>;
}

model SaveDocumentResponse {
  document: PersistenceDocument;
  revision: PersistenceDocumentRevision;
  projectVersion?: PositiveVersion;
  replayed: boolean;
  ...Record<never>;
}

model SaveConflictResponse {
  code: "PERSISTENCE_CONFLICT";
  error: string;
  details?: JsonObject | null;
  current: { document: PersistenceDocument; revision: PersistenceDocumentRevision | null; ...Record<unknown> } | null;
  ...Record<never>;
}

model SaveIdempotencyConflictResponse {
  code: "IDEMPOTENCY_CONFLICT";
  error: string;
  details?: JsonObject | null;
  ...Record<never>;
}

@oneOf
union SaveDocumentConflictResponse {
  staleBase: SaveConflictResponse,
  idempotencyKey: SaveIdempotencyConflictResponse,
}

model PersistenceDocument {
  id: string;
  projectId: string;
  parentId: string | null;
  kind: string;
  title: string;
  orderKey: string;
  headRevisionId: string | null;
  @minValue(0)
  version: int32;
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
  ...Record<unknown>;
}

model PersistenceDocumentRevision {
  id: string;
  projectId: string;
  documentId: string;
  parentRevisionId: string | null;
  markdown: string;
  @pattern("^[0-9a-f]{64}$")
  sha256: string;
  authorId: string;
  createdAt: utcDateTime;
  ...Record<unknown>;
}

model PersistenceDocumentListResponse {
  documents: PersistenceDocument[];
  projectVersion: PositiveVersion;
  ...Record<unknown>;
}

model PersistenceDocumentGetResponse {
  document: PersistenceDocument;
  revision: PersistenceDocumentRevision | null;
  projectVersion: PositiveVersion;
  ...Record<unknown>;
}

model PersistenceDocumentEnvelope {
  document: PersistenceDocument;
  ...Record<unknown>;
}

model PersistenceDocumentVersion {
  id: PersistenceId;
  version: int32;
}

model PersistenceDocumentMetadataResponse {
  document: PersistenceDocument;
  /** Other documents whose version this update advanced by renumbering siblings. */
  renumbered?: PersistenceDocumentVersion[];
  ...Record<unknown>;
}

model PersistenceEvidenceAnchor {
  id: string;
  projectId: string;
  documentId: string;
  revisionId: string;
  @minValue(0)
  fromUtf16: int32;
  @minValue(0)
  toUtf16: int32;
  @pattern("^[0-9a-f]{64}$")
  quoteSha256: string;
  status: "proposed" | "confirmed" | "needs_review" | "orphaned";
  @minValue(1)
  version: int32;
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
  ...Record<unknown>;
}

model PersistenceAnchorCreatedResponse {
  anchor: PersistenceEvidenceAnchor;
  quote: string;
  nodeId: string | null;
  authorId: string;
  ...Record<never>;
}

model PersistenceDocumentRevisionSummary {
  id: string;
  projectId: string;
  documentId: string;
  parentRevisionId: string | null;
  preview: string;
  @pattern("^[0-9a-f]{64}$")
  sha256: string;
  authorId: string;
  createdAt: utcDateTime;
  ...Record<unknown>;
}

model DocumentRevisionPageResponse {
  revisions: PersistenceDocumentRevisionSummary[];
  nextBefore: string | null;
  ...Record<unknown>;
}

model BackupMaintenanceWindow {
  @pattern("^[A-Za-z0-9_-]{1,64}$") id: string;
  @minLength(1) @maxLength(128) timeZone: string;
  @minItems(1) @maxItems(7) daysOfWeek: int32[];
  @pattern("^(?:[01][0-9]|2[0-3]):[0-5][0-9]$") start: string;
  @minValue(1) @maxValue(360) durationMinutes: int32;
  ...Record<never>;
}

model BackupDestinationView {
  provider: "s3-compatible" | "sftp" | "google-drive";
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string;
  addressing: "path-style" | "virtual-hosted-style" | null;
  host?: string;
  port?: int32;
  username?: string;
  @pattern("^SHA256:[A-Za-z0-9+/]{43}$") hostKeyFingerprint?: string;
  @doc("Public line of the dedicated key generated by Codexia.")
  publicKey?: string;
  @pattern("^SHA256:[A-Za-z0-9+/]{43}$") publicKeyFingerprint?: string;
  folderName?: string;
  folderId?: string;
  credentialMode: "operator-role" | "sealed-access-key" | "sealed-sftp-key" | "google-device";
  credentialConfigured: boolean;
  offVmPolicy: "required" | "secondary";
  resticPasswordStoredExternally: boolean;
  retentionRequest?: JsonObject;
  maintenanceWindow?: BackupMaintenanceWindow;
  schedule: "disabled" | "maintenance-window";
  revision: int32;
  ...Record<never>;
}

model BackupConfigView {
  provider: "s3-compatible" | "sftp" | "google-drive" | null;
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string | null;
  credentialConfigured: boolean;
  scheduleWindowAvailable: boolean;
  googleDriveAvailable: boolean;
  ownerManagedDestinations?: boolean;
  revision: int32;
  draft?: BackupDestinationView | null;
  active?: BackupDestinationView | null;
  ...Record<never>;
}

model BackupConfigResponse {
  @statusCode _: 200;
  @header("ETag") etag: string;
  @body body: BackupConfigView;
}

@pattern("^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$")
scalar BackupRegion extends string;

@pattern("^(?!.*\\.\\.)(?!\\d+(?:\\.\\d+){3}$)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")
scalar BackupBucket extends string;

// RFC 9562 versions 1-8 and variant bits; the single definition of Backup resource IDs (activate body, path, cursor).
@pattern("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")
scalar BackupResourceId extends string;

@maxLength(900) @pattern("^(?!.*\\.\\.)(?!(?:.*/)?\\.(?:/|$))(?!(?:.*/)?\\.codexia-probes(?:/|$))[A-Za-z0-9._-]{1,128}(?:/[A-Za-z0-9._-]{1,128})*$")
scalar BackupPrefix extends string;

@maxLength(300) @pattern("^https://[a-z0-9][a-z0-9.-]*\\.[a-z0-9]+$")
scalar BackupEndpointOrigin extends string;

model BackupRetentionRequest {
  @minValue(1) @maxValue(3650) days?: int32;
  @minValue(1) @maxValue(10000) generations?: int32;
  ...Record<never>;
}

model CompatibleS3BackupConfigDraft {
  confirmed?: true;
  maintenanceWindow?: BackupMaintenanceWindow;
  provider: "s3-compatible";
  endpoint: BackupEndpointOrigin;
  region?: BackupRegion;
  bucket: BackupBucket;
  prefix: BackupPrefix;
  credentialMode: "operator-role" | "sealed-access-key";
  addressing?: "path-style";
  schedule?: "disabled" | "maintenance-window";
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; never return, persist in browser storage, or include in logs")
  @minLength(1) @maxLength(128) @pattern("^[\\x21-\\x7e]+$")
  accessKeyId?: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; never return, persist in browser storage, or include in logs")
  @minLength(1) @maxLength(256) @pattern("^[\\x21-\\x7e]+$")
  secretAccessKey?: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; never return, persist in browser storage, or include in logs")
  @minLength(1) @maxLength(4096) @pattern("^[\\x21-\\x7e]+$")
  sessionToken?: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; store outside this VM for independent restore; never return, persist in browser storage, or include in logs")
  @minLength(32) @maxLength(512) @pattern("^[\\x21-\\x7e]+$")
  resticPassword: string;
  @doc("User confirmation that the recovery password was copied to an independent store before saving. This is not evidence of a successful restore.")
  resticPasswordStoredExternally: true;
  offVmPolicy: "required" | "secondary";
  retentionRequest?: BackupRetentionRequest;
  ...Record<never>;
}

@maxLength(253) @pattern("^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$")
scalar BackupSftpHost extends string;

@pattern("^[A-Za-z0-9._-]{1,64}$")
scalar BackupSftpUsername extends string;

model SftpBackupConfigDraft {
  confirmed?: true;
  maintenanceWindow?: BackupMaintenanceWindow;
  @doc("OpenSSH host public key with a wire-format key type matching its leading algorithm; the server stores the key and returns only its SHA256 fingerprint.")
  @maxLength(16384) @pattern("^ssh-(?:ed25519|rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/]{32,}={0,2}$")
  hostKey?: string;
  @doc("Required acknowledgement that the displayed/pasted SSH host key fingerprint was checked through an independent trusted channel.")
  hostKeyConfirmed?: true;
  provider: "sftp";
  host: BackupSftpHost;
  @minValue(1) @maxValue(65535)
  port: int32;
  username: BackupSftpUsername;
  prefix: BackupPrefix;
  credentialMode: "sealed-sftp-key";
  schedule?: "disabled" | "maintenance-window";
  @doc("Existing dedicated private key supplied by the Owner. Exactly one of sftpPrivateKey and sftpKeySetup is accepted.")
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; never return, persist in browser storage, or include in logs")
  @minLength(1) @maxLength(16384)
  sftpPrivateKey?: string;
  sftpKeySetup?: BackupSftpKeySetup;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; never return, persist in browser storage, or include in logs")
  @maxLength(1024)
  sftpKeyPassphrase?: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; store outside this VM for independent restore; never return, persist in browser storage, or include in logs")
  @minLength(32) @maxLength(512) @pattern("^[\\x21-\\x7e]+$")
  resticPassword: string;
  @doc("User confirmation that the recovery password was copied to an independent store before saving. This is not evidence of a successful restore.")
  resticPasswordStoredExternally: true;
  offVmPolicy: "required" | "secondary";
  retentionRequest?: BackupRetentionRequest;
  ...Record<never>;
}

@doc("Generate a dedicated Ed25519 key. With an initial credential the server registers its public key and verifies it over a new connection before saving; without one the Owner registers the returned public key.")
model BackupSftpKeySetup {
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "one-time credential; used only during this request and never stored or logged")
  @minLength(1) @maxLength(1024)
  initialPassword?: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "one-time credential; used only during this request and never stored or logged")
  @minLength(1) @maxLength(16384)
  initialPrivateKey?: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "one-time credential; used only during this request and never stored or logged")
  @maxLength(1024)
  initialPrivateKeyPassphrase?: string;
  ...Record<never>;
}

model BackupSftpHostKeyRequest {
  host: BackupSftpHost;
  @minValue(1) @maxValue(65535)
  port: int32;
  ...Record<never>;
}

model BackupSftpHostKeyView {
  @doc("Host public key presented by the server. It is not trusted until the Owner compares the fingerprint through an independent channel.")
  hostKey: string;
  @pattern("^SHA256:[A-Za-z0-9+/]{43}$") hostKeyFingerprint: string;
  ...Record<never>;
}

model GoogleDriveBackupConfigDraft {
  confirmed?: true;
  maintenanceWindow?: BackupMaintenanceWindow;
  provider: "google-drive";
  prefix: BackupPrefix;
  credentialMode: "google-device";
  schedule?: "disabled" | "maintenance-window";
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "one-time Owner-bound authorization handle; never store or log")
  @minLength(36) @maxLength(36)
  @pattern("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")
  googleFlowId: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; store outside this VM for independent restore; never return, persist in browser storage, or include in logs")
  @minLength(32) @maxLength(512) @pattern("^[\\x21-\\x7e]+$")
  resticPassword: string;
  @doc("User confirmation that the recovery password was copied to an independent store before saving. This is not evidence of a successful restore.")
  resticPasswordStoredExternally: true;
  offVmPolicy: "required" | "secondary";
  retentionRequest?: BackupRetentionRequest;
  ...Record<never>;
}

@oneOf
union BackupConfigDraftRequest {
  CompatibleS3: CompatibleS3BackupConfigDraft,
  Sftp: SftpBackupConfigDraft,
  GoogleDrive: GoogleDriveBackupConfigDraft,
}

model BackupGoogleDeviceRequest {
  @minValue(0) @maxValue(2147483646)
  revision: int32;
  ...Record<never>;
}

model BackupGoogleDeviceStartRequest {
  @minValue(0) @maxValue(2147483646)
  revision: int32;
  @minLength(8) @maxLength(512) @pattern("^[\\x21-\\x7e]+$")
  clientId?: string;
  @extension("writeOnly", true)
  @extension("x-codexia-sensitive", "write-only; never return, persist in browser storage, or include in logs")
  @minLength(8) @maxLength(512) @pattern("^[\\x21-\\x7e]+$")
  clientSecret?: string;
  ...Record<never>;
}

model BackupGoogleDeviceResponse {
  flowId: BackupResourceId;
  verificationUrl: "https://www.google.com/device";
  @pattern("^[A-Za-z0-9-]{4,32}$")
  userCode: string;
  expiresAt: utcDateTime;
  @minValue(1) @maxValue(60)
  intervalSeconds: int32;
  ...Record<never>;
}

model BackupGoogleDevicePollResponse {
  state: "pending" | "authorized" | "denied" | "failed" | "expired";
  @minValue(1) @maxValue(60)
  retryAfterSeconds?: int32;
  ...Record<never>;
}

model BackupOperationReceipt {
  operationId: string;
  state: "queued";
  createdAt: utcDateTime;
  requestId?: string;
  status?: "QUEUED" | "RUNNING" | "PASSED" | "FAILED" | "BLOCKED" | "APPLIED";
  phase?: "probe" | "activate" | "disable";
  observedAt?: utcDateTime;
  reasonCode?: string | null;
  ...Record<never>;
}

model BackupProbeReceipt {
  probeId: string;
  state: "queued";
  createdAt: utcDateTime;
  requestId?: string;
  status?: "QUEUED" | "RUNNING" | "PASSED" | "FAILED" | "BLOCKED" | "APPLIED";
  phase?: "probe" | "activate" | "disable";
  observedAt?: utcDateTime;
  reasonCode?: string | null;
  ...Record<never>;
}

model BackupRunReceipt {
  runId: string;
  state: "queued";
  createdAt: utcDateTime;
  requestId?: string;
  status?: "QUEUED" | "RUNNING" | "UNKNOWN" | "FAILED" | "BLOCKED" | "REMOTE_VERIFIED";
  phase?: string;
  reasonCode?: string | null;
  observedAt?: utcDateTime;
  ...Record<never>;
}

model BackupOperationView {
  operationId: string;
  requestId: string;
  revision: int32;
  status: "QUEUED" | "RUNNING" | "PASSED" | "FAILED" | "BLOCKED" | "APPLIED";
  phase: "probe" | "activate" | "disable";
  reasonCode: string | null;
  observedAt: utcDateTime;
  ...Record<unknown>;
}

model BackupProbeView extends BackupOperationView {
  probeId: string;
  evidence: JsonObject | null;
}

model BackupRunView {
  runId: string;
  requestId: string;
  revision: int32 | null;
  maintenanceWindowId: string | null;
  status: "QUEUED" | "RUNNING" | "UNKNOWN" | "FAILED" | "BLOCKED" | "REMOTE_VERIFIED";
  phase: string;
  reasonCode: string | null;
  sourceSha: string | null;
  imageDigest: string | null;
  candidateSourceSha: string | null;
  candidateImageDigest: string | null;
  manifestSha256: string | null;
  offVmConfirmation: JsonObject | null;
  observedAt: utcDateTime;
  createdAt: utcDateTime;
  ...Record<unknown>;
}

model BackupRunPage {
  runs: BackupRunView[];
  nextCursor: string | null;
  ...Record<unknown>;
}

model BackupVerificationReference {
  runId: string;
  sourceSha: string | null;
  manifestSha256: string | null;
  observedAt: utcDateTime;
  ...Record<unknown>;
}

model BackupRestoreDrillReference extends BackupVerificationReference {
  receiptSha256: string;
}

model BackupRestoreDrillEvidence extends BackupRestoreDrillReference {
  status: "DRILL_PASSED" | "partial";
}

model BackupStatusView {
  activeRevision: int32 | null;
  enabled: boolean;
  status: "DISABLED" | "ACTIVE";
  degraded: boolean;
  appliedAt: utcDateTime | null;
  lastVerifiedOffVmBackup: BackupRunView | "unknown";
  restoreDrill: BackupRestoreDrillReference | "unknown";
  staging: string;
  operation?: BackupOperationView;
  run?: BackupRunView;
  ...Record<unknown>;
}

model BackupRecoveryView {
  status: "DRILL_PASSED" | "partial" | "stale" | "unknown";
  restoreDrill: BackupRestoreDrillEvidence | "unknown";
  lastVerifiedOffVmBackup: BackupVerificationReference | "unknown";
  missingConditions: string[];
  ...Record<unknown>;
}

@minValue(1) @maxValue(2147483647)
scalar BackupRevision extends int32;

@minLength(16) @maxLength(128) @pattern("^[A-Za-z0-9_-]{16,128}$")
scalar BackupRequestId extends string;

@minLength(1) @maxLength(64) @pattern("^[A-Za-z0-9_-]{1,64}$")
scalar BackupMaintenanceWindowId extends string;

model BackupProbeRequest {
  revision: BackupRevision;
  ...Record<never>;
}

model BackupActivateRequest {
  revision: BackupRevision;
  probeId: BackupResourceId;
  confirmed: true;
  ...Record<never>;
}

model BackupDisableRequest {
  revision: BackupRevision;
  confirmed: true;
  ...Record<never>;
}

model BackupRunRequest {
  maintenanceWindowId: BackupMaintenanceWindowId;
  confirmed: true;
  ...Record<never>;
}

model ProjectAuditTargetBody {
  resource: string;
  id: string;
}
model ProjectAuditEntryBody {
  id: string;
  source: "edit-operation" | "native-change-set" | "owner-operation" | "core-proposal";
  operation: string;
  actorKind: "owner" | "external-agent" | "unknown";
  /** The actor is an additional user, who is neither of the kinds above. */
  actorMember?: true;
  proposer?: { actorId: string; clientId?: string; };
  actorId: string | null;
  clientId: string | null;
  occurredAt: string | null;
  targets: ProjectAuditTargetBody[];
  beforeVersion: int32 | null;
  afterVersion: int32 | null;
  documentId: string | null;
  baseRevisionId: string | null;
  revisionId: string | null;
  changeSetId: string | null;
  proposalId: string | null;
}
// A cursor is base64url JSON of a UTC microsecond timestamp and an opaque audit row ID.
// The longest ID is the legacy Core receipt's two 128-character IDs, int32 generation and fixed prefixes;
// including JSON delimiters it stays below 512 base64url characters and within the HTTP request-target budget.
@minLength(1) @maxLength(512) @pattern("^[A-Za-z0-9_-]+$")
scalar ProjectAuditCursor extends string;

model ProjectAuditPageBody {
  entries: ProjectAuditEntryBody[];
  nextCursor: ProjectAuditCursor | null;
}

// Google Drive Markdown sync (#2508).

model DriveSyncConnectionResponse {
  state: "disconnected" | "active" | "reauth_required";
  clientConfigured: boolean;
  @doc("Whether Drive was observed to reject an update carrying a stale validator. Recorded only; it does not decide overwriting.")
  conditionalUpdate?: "unknown" | "enforced" | "unenforced";
  @doc("Whether this deployment may replace existing Drive files: off until the update protocol is accepted against real Google.")
  overwriteEnabled: boolean;
  notifications: boolean;
  lastSuccessAt?: string;
  lastError?: string;
  @doc("Google asked to wait until this time; nothing is requested from it before then.")
  retryAt?: string;
}

model DriveSyncAuthorizationRequest {
  @minLength(8) @maxLength(512) clientId?: string;
  @minLength(8) @maxLength(512) clientSecret?: string;
}

model DriveSyncAuthorizationResponse {
  flowId: PersistenceId;
  verificationUrl: string;
  userCode: string;
  expiresAt: string;
  intervalSeconds: int32;
}

model DriveSyncAuthorizationPollResponse {
  state: "pending" | "authorized" | "denied" | "failed" | "expired";
  retryAfterSeconds?: int32;
}

alias DriveSyncFileState =
  | "synced"
  | "pending_upload"
  | "awaiting_approval"
  | "conflict"
  | "upload_blocked"
  | "remote_renamed"
  | "check_pending"
  | "detached"
  | "remote_deleted"
  | "remote_moved"
  | "unsupported"
  | "permission_lost"
  | "failed"
  | "send_unknown"
  | "unexplained";

model DriveSyncCounts {
  total: int32;
  synced: int32;
  pendingUpload: int32;
  awaitingApproval: int32;
  conflict: int32;
  attention: int32;
}

model DriveSyncWorkSummary {
  projectId: PersistenceId;
  title: string;
  paused: boolean;
  counts: DriveSyncCounts;
  lastSuccessAt?: string;
}

model DriveSyncWorkListResponse {
  works: DriveSyncWorkSummary[];
}

model DriveSyncFileView {
  documentId: PersistenceId;
  title: string;
  name: string;
  fileUrl: string;
  state: DriveSyncFileState;
  revisionId?: PersistenceId;
  remoteName?: string;
  @doc("The Owner rejected external content that is still in Drive.")
  externalRejected?: boolean;
  candidateId?: PersistenceId;
  @doc("How the waiting external content is reviewed. It does not follow `state`, which may report a stop instead.")
  candidateKind?: "change" | "conflict";
  error?: string;
  syncedAt?: string;
}

@pattern("^[A-Za-z0-9_-]{1,256}$")
scalar DriveFileId extends string;

model DriveSyncIncomingFile {
  fileId: DriveFileId;
  name: string;
  fileUrl: string;
  detectedAt: string;
}

model DriveSyncChapter {
  documentId: PersistenceId;
  title: string;
}

model DriveSyncFileResolveRequest {
  action: "recreate" | "detach" | "delete_document" | "rename_document" | "keep_title" | "acknowledge" | "overwrite_external";
  expectedRevisionId: PersistenceId;
}

model DriveSyncIncomingResolveRequest {
  action: "import" | "ignore";
  parentDocumentId?: PersistenceId;
}

model DriveSyncEventView {
  documentId?: PersistenceId;
  source: "codexia" | "drive";
  result: string;
  revisionId?: PersistenceId;
  actorId: string;
  occurredAt: string;
}

model DriveSyncLink {
  folderName: string;
  folderUrl: string;
  autoApply: boolean;
  paused: boolean;
  version: PositiveVersion;
  lastSuccessAt?: string;
  counts: DriveSyncCounts;
  files: DriveSyncFileView[];
  incoming: DriveSyncIncomingFile[];
  chapters: DriveSyncChapter[];
  events: DriveSyncEventView[];
}

model DriveSyncWorkResponse {
  projectId: PersistenceId;
  connection: DriveSyncConnectionResponse;
  link?: DriveSyncLink;
}

model DriveSyncLinkRequest {
  @doc("Commit non-conflicting external changes without approval.")
  autoApply: boolean;
}

model DriveSyncSettingsRequest {
  expectedVersion: PositiveVersion;
  autoApply?: boolean;
  paused?: boolean;
}

model DriveSyncRevisionText {
  revisionId: PersistenceId;
  markdown: string;
}

@doc("`base` is the last Revision both sides shared, absent when there was none; `current` is the confirmed Codexia text.")
model DriveSyncCandidateResponse {
  candidateId: PersistenceId;
  documentId: PersistenceId;
  title: string;
  kind: "change" | "conflict";
  status: "pending" | "applied" | "rejected" | "superseded";
  base?: DriveSyncRevisionText;
  current: DriveSyncRevisionText;
  external: string;
  @doc("Conflict-free three-way merge, when one exists. A conflict is still confirmed by the Owner.")
  merged?: string;
  detectedAt: string;
}

model DriveSyncApplyRequest {
  expectedRevisionId: PersistenceId;
  markdown: string;
}
