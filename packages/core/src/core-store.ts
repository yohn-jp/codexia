import type {
  ApplyReceipt,
  Approval,
  ChangeOperation,
  ChangeProposal,
  MutationCoordinator,
  NativeChangeSetReference,
  OwnModuleRecord,
  OwnModuleRecordProposal,
  ProjectObservation,
  ProposalCreator,
  ProposalStatus,
  SnapshotId,
  SnapshotReader,
} from '@codexia/contracts';
import type {
  ChangeSetResult,
  JsonObject,
  Persistence,
  Project,
  ProjectId,
  ProjectPageCursor,
  ProposalReviewQueueOptions,
} from '@codexia/persistence-contracts';
import { type AuthorReviewItem, ModuleProposals } from './module-proposals.js';
import {
  type CoauthorGrant,
  type CreateHierarchyInput,
  type HierarchyTarget,
  NativeChangeSets,
  type NoteChangeInput,
  type ProposeHierarchyOptions,
  type ProposeHierarchyReorderOptions,
  type ProposeManuscriptRestoreInput,
  type ProposeManuscriptRestoreOptions,
  type ProposeManuscriptSaveInput,
  type ReorderHierarchyInput,
  type UpdateHierarchyInput,
} from './native-changesets.js';
import {
  type Commit,
  CoreReadModel,
  type LiteralSearchResult,
  type ManuscriptHistoryPage,
  type ManuscriptRange,
  type ManuscriptSnapshot,
  type Tree,
  type WritingStats,
} from './read-model.js';
import { SnapshotLifecycle } from './snapshot-lifecycle.js';
import {
  listVocabulary,
  proposeVocabularyChange,
  type VocabularyChange,
  type VocabularyOptions,
  type VocabularyPage,
} from './vocabulary.js';

export interface CoreStoreOptions {
  persistence: Persistence;
}

/** PostgreSQL is the sole durable manuscript, metadata and approved-operation authority. */
export class CoreStore implements MutationCoordinator {
  readonly persistence: Persistence;
  private readonly snapshots: SnapshotLifecycle;
  private readonly reads: CoreReadModel;
  private readonly proposals: ModuleProposals;
  private readonly nativeChanges: NativeChangeSets;

  constructor(options: CoreStoreOptions) {
    this.persistence = options.persistence;
    this.snapshots = new SnapshotLifecycle(this.persistence);
    this.reads = new CoreReadModel(this.persistence, this.snapshots);
    this.proposals = new ModuleProposals(this.persistence, this.reads);
    this.nativeChanges = new NativeChangeSets(this.persistence, this.snapshots);
  }

  async listProjectsPage(
    limit = 100,
    after?: ProjectPageCursor,
    ids?: readonly string[],
  ): Promise<{ projects: Project[]; nextCursor: ProjectPageCursor | null }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('Project page size must be between 1 and 200');
    const rows = await this.persistence.read(reader => {
      if (!reader.listProjectPage) throw new Error('Project pagination is unavailable from this persistence adapter');
      return reader.listProjectPage(limit + 1, after, ids as readonly ProjectId[] | undefined);
    });
    const hasMore = rows.length > limit;
    const projects = [...rows.slice(0, limit)];
    const last = projects.at(-1);
    return { projects, nextCursor: hasMore && last ? { updatedAt: last.updatedAt, id: last.id } : null };
  }
  async createProject(input: { title: string; settings?: JsonObject; memberUserId?: string }, actorId?: string): Promise<Project> {
    return this.persistence.transaction(tx => tx.createProject(input), actorId ? { ownerActorId: actorId } : undefined);
  }

  async prepareSnapshotReuse(project: string): Promise<void> {
    return this.snapshots.prepareSnapshotReuse(project);
  }

  async reader(projectId: string, pinned?: SnapshotId): Promise<SnapshotReader> {
    return this.reads.reader(projectId, pinned);
  }

  async readPublishingSnapshotRecord(projectId: string, snapshot: SnapshotId, key: string): Promise<OwnModuleRecord | undefined> {
    return this.reads.readPublishingSnapshotRecord(projectId, snapshot, key);
  }

  async proposePublishingSnapshotRecord(
    projectId: string,
    snapshot: SnapshotId,
    input: OwnModuleRecordProposal,
    actorId: string,
  ): Promise<NativeChangeSetReference> {
    return this.nativeChanges.proposePublishingSnapshotRecord(projectId, snapshot, input, actorId);
  }

  async observe(projectId: string): Promise<ProjectObservation> {
    return this.reads.observe(projectId);
  }

  async readTreeSnapshot(projectId: string, pinned?: SnapshotId): Promise<{ snapshot: SnapshotId; tree: Tree }> {
    return this.reads.readTreeSnapshot(projectId, pinned);
  }

  async readDocumentsSnapshot(projectId: string, pinned?: SnapshotId) {
    return this.reads.readDocumentsSnapshot(projectId, pinned);
  }

  async tree(projectId: string): Promise<Tree> {
    return (await this.readTreeSnapshot(projectId)).tree;
  }

  async readSceneSnapshot(projectId: string, sceneId: string, pinned?: SnapshotId, range?: ManuscriptRange) {
    return this.reads.readSceneSnapshot(projectId, sceneId, pinned, range);
  }

  async resolveSnapshotDocument(projectId: string, path: string, pinned?: SnapshotId) {
    return this.reads.resolveSnapshotDocument(projectId, path, pinned);
  }
  async resolveSnapshotDocumentPath(projectId: string, documentId: string, pinned?: SnapshotId) {
    return this.reads.resolveSnapshotDocumentPath(projectId, documentId, pinned);
  }

  async searchSnapshot(
    projectId: string,
    query: string,
    limit = 20,
    pinned?: SnapshotId,
    target?: 'manuscript',
  ): Promise<{ snapshot: SnapshotId; results: LiteralSearchResult[] }> {
    return this.reads.searchSnapshot(projectId, query, limit, pinned, target);
  }

  async writingStatsSnapshot(projectId: string, pinned?: SnapshotId): Promise<{ snapshot: SnapshotId; stats: WritingStats }> {
    return this.reads.writingStatsSnapshot(projectId, pinned);
  }

  async listProposalsSnapshot(projectId: string): Promise<{ snapshot: SnapshotId; proposals: ProposalStatus[] }> {
    return this.proposals.listProposalsSnapshot(projectId);
  }

  async listProposals(projectId: string): Promise<ProposalStatus[]> {
    return (await this.listProposalsSnapshot(projectId)).proposals;
  }

  async reviewQueue(
    projectIds: readonly string[] | null,
    options?: ProposalReviewQueueOptions,
  ): Promise<{ unresolvedCount: number; items: Array<{ projectId: string; proposal: ProposalStatus }> }> {
    return this.proposals.reviewQueue(projectIds, options);
  }

  async listAuthorReviews(projectId: string, limit = 50, excludeSources?: readonly string[]): Promise<AuthorReviewItem[]> {
    return this.proposals.listAuthorReviews(projectId, limit, excludeSources);
  }

  reviewPage(...args: Parameters<ModuleProposals['reviewPage']>): ReturnType<ModuleProposals['reviewPage']> {
    return this.proposals.reviewPage(...args);
  }
  reviewDetails(...args: Parameters<ModuleProposals['reviewDetails']>): ReturnType<ModuleProposals['reviewDetails']> {
    return this.proposals.reviewDetails(...args);
  }

  async getProposal(projectId: string, proposalId: string): Promise<ProposalStatus | null> {
    return this.proposals.getProposal(projectId, proposalId);
  }

  findModuleChange(...args: Parameters<NativeChangeSets['findModuleChange']>): ReturnType<NativeChangeSets['findModuleChange']> {
    return this.nativeChanges.findModuleChange(...args);
  }

  proposeModuleChange(...args: Parameters<NativeChangeSets['proposeModuleChange']>): ReturnType<NativeChangeSets['proposeModuleChange']> {
    return this.nativeChanges.proposeModuleChange(...args);
  }

  async propose(projectId: string, proposal: ChangeProposal, coauthor?: CoauthorGrant, creator?: ProposalCreator): Promise<ChangeProposal> {
    return this.proposals.propose(projectId, proposal, coauthor, creator);
  }

  async approve(projectId: string, approval: Approval): Promise<void> {
    return this.proposals.approve(projectId, approval);
  }

  async apply(
    projectId: string,
    operation: ChangeOperation,
    appliedBy?: string,
    canReadApplication?: (status: ProposalStatus, receipt: ApplyReceipt) => boolean,
  ): Promise<ApplyReceipt> {
    return this.proposals.apply(projectId, operation, appliedBy, canReadApplication);
  }

  async proposeHierarchyCreate(project: string, input: CreateHierarchyInput, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    return this.nativeChanges.proposeHierarchyCreate(project, input, options);
  }

  async proposeHierarchyDelete(project: string, input: HierarchyTarget, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    return this.nativeChanges.proposeHierarchyDelete(project, input, options);
  }

  async proposeHierarchyReorder(
    project: string,
    input: ReorderHierarchyInput,
    options: ProposeHierarchyReorderOptions,
  ): Promise<ChangeSetResult> {
    return this.nativeChanges.proposeHierarchyReorder(project, input, options);
  }

  async proposeHierarchyUpdate(project: string, input: UpdateHierarchyInput, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    return this.nativeChanges.proposeHierarchyUpdate(project, input, options);
  }

  async proposeNoteChange(project: string, input: NoteChangeInput, options: ProposeHierarchyOptions): Promise<ChangeSetResult> {
    return this.nativeChanges.proposeNoteChange(project, input, options);
  }

  async proposeManuscriptRestore(
    project: string,
    input: ProposeManuscriptRestoreInput,
    options: ProposeManuscriptRestoreOptions,
  ): Promise<ChangeSetResult> {
    return this.nativeChanges.proposeManuscriptRestore(project, input, options);
  }

  async proposeManuscriptSave(
    project: string,
    input: ProposeManuscriptSaveInput,
    options: ProposeManuscriptRestoreOptions,
  ): Promise<ChangeSetResult> {
    return this.nativeChanges.proposeManuscriptSave(project, input, options);
  }

  async proposeVocabularyChange(project: string, change: VocabularyChange, options: VocabularyOptions): Promise<ChangeSetResult> {
    return proposeVocabularyChange(this.persistence, project, change, options);
  }

  async listVocabulary(project: string, page: VocabularyPage) {
    return listVocabulary(this.persistence, project, page);
  }

  async listManuscriptSnapshots(
    projectId: string,
    manuscriptId: string,
    sceneId?: string,
    pinned?: SnapshotId,
    options?: { limit?: number; before?: string },
  ): Promise<ManuscriptHistoryPage> {
    return this.reads.listManuscriptSnapshots(projectId, manuscriptId, sceneId, pinned, options);
  }

  async readManuscriptSnapshot(
    projectId: string,
    snapshotId: string,
    manuscriptId: string,
    sceneId?: string,
    pinned?: SnapshotId,
    range?: ManuscriptRange,
  ): Promise<{ snapshot: SnapshotId; manuscriptSnapshot: ManuscriptSnapshot }> {
    return this.reads.readManuscriptSnapshot(projectId, snapshotId, manuscriptId, sceneId, pinned, range);
  }

  async status(projectId: string) {
    const observation = await this.observe(projectId);
    return { ...observation.snapshot, state: 'durable' as const };
  }

  async history(project: string, pinned?: SnapshotId): Promise<Commit[]> {
    return this.reads.history(project, pinned);
  }
}
