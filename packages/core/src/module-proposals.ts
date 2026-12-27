import {
  type ApplyReceipt,
  type Approval,
  assertChangeOperation,
  type ChangeOperation,
  type ChangeProposal,
  isModulePreservationArchivePath,
  isPrivatePublishingPath,
  normalizedProposal,
  type ProposalStatus,
  type SnapshotId,
} from '@codexia/contracts';
import { isStoryMetadataPath, isStructuredNotes, parseStoryEntityMetadata } from '@codexia/contracts/story-notes';
import {
  type ChangeSet,
  type ChangeSetApplicationResult,
  type JsonObject,
  CORE_DOCUMENT_PATHS as PATHS,
  type Persistence,
  PersistenceError,
  type PersistenceReader,
  type PersistenceTransaction,
  type ProposalReviewQueueOptions,
} from '@codexia/persistence-contracts';
import {
  ApplyOperation,
  assertEvidenceRevisions,
  assertKnowledgeRevision,
  assertStaticallyApplicable,
  validateApplyPreconditions,
} from './apply-operation.js';
import { fail, pid, RETIRED_NLP_FEATURE_SETTINGS_PATH, RETIRED_PROJECT_SETTINGS_PATH } from './core-primitives.js';
import type { CoauthorGrant } from './native-changesets.js';
import { assertPersistedProposal, assertUserOperationPaths, operationDigest, proposalDigest } from './operation-records.js';
import type { CoreReadModel } from './read-model.js';
import { constructCurrentManifest } from './snapshot-construction.js';

const AUTHORITY = 'core.authority.proposals';
/** The delegated project-writing boundary is shared by registration and replay. */
export function canApplyCoauthorProposal(operations: readonly ChangeOperation[]): boolean {
  return operations.every(operation => ['manuscript', 'structure', 'metadata', 'project-settings'].includes(operation.effect));
}
function storyMetadataOf({ path, content, encoding }: ChangeOperation['writes'][number]): Record<string, unknown> | null {
  if (content === null || !isStoryMetadataPath(path)) return null;
  try {
    return parseStoryEntityMetadata(path, encoding === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content);
  } catch {
    // Opaque artifacts that aren't valid Story metadata keep their original byte contract.
    return null;
  }
}
/**
 * Whether an operation's preconditions cover everything it was prepared from, so it may be registered after the
 * project version has advanced. Creations, deletions, ordering and manuscript writes keep the version fence.
 */
function updatesExistingMetadata({ effect, writes }: ChangeOperation): boolean {
  return effect === 'metadata' && writes.every(write => write.revision !== null && write.content !== null);
}
/** Refusals that the operation alone decides, both for a new proposal and for one stored before them. */
function assertCurrentOperation(operation: ChangeOperation): void {
  for (const write of operation.writes) {
    const { path } = write;
    if (path === RETIRED_PROJECT_SETTINGS_PATH)
      fail(409, 'project_settings_reproposal_required', 'Submit the project settings update using the current project version');
    if (isPrivatePublishingPath(path))
      fail(409, 'publishing_reproposal_required', 'Propose this update from the Publishing panel using the current project state');
    if (path === RETIRED_NLP_FEATURE_SETTINGS_PATH)
      fail(409, 'retired_nlp_feature_settings', 'The retired NLP feature settings file is read-only');
    const metadata = storyMetadataOf(write);
    if (metadata?.notes !== undefined && !isStructuredNotes(metadata.notes)) {
      fail(422, 'invalid_story_notes', 'Story notes must use typed blocks in lead and sections');
    }
  }
  if (operation.writes.some(({ path }) => isModulePreservationArchivePath(path))) {
    fail(409, 'preservation_archive_read_only', 'Module preservation archives are read-only');
  }

  // These reorders lack a sibling-membership precondition.
  if (
    !operation.readDocumentSets?.length &&
    operation.effect === 'structure' &&
    operation.message === 'Reorder hierarchy' &&
    operation.writes.length > 0 &&
    operation.writes.every(
      ({ path }) =>
        /^plot\/volumes\/[^/]+\/volume\.yaml$/.test(path) ||
        /^plot\/volumes\/[^/]+\/chapters\/[^/]+\/chapter\.yaml$/.test(path) ||
        /^plot\/volumes\/[^/]+\/chapters\/[^/]+\/scenes\/[^/]+\.yaml$/.test(path),
    )
  ) {
    fail(409, 'hierarchy_reproposal_required', 'Submit a new hierarchy reorder using the current sibling order');
  }
}
/** Projects both durable proposal authorities while preserving distinct approval and receipt semantics. */
export type AuthorReviewItem =
  | {
      kind: 'core-proposal';
      id: string;
      projectId: string;
      createdAt: string;
      state: ProposalStatus['state'];
      approvalModel: 'per-operation';
      applicationModel: 'per-operation';
      status: ProposalStatus;
      receipts: ProposalStatus['applications'];
      stale: boolean;
    }
  | {
      kind: 'native-change-set';
      id: string;
      projectId: string;
      createdAt: string;
      state: ChangeSet['status'];
      approvalModel: 'whole-change-set';
      applicationModel: 'transaction';
      changeSet: ChangeSet;
      receipt: ChangeSetApplicationResult | null;
    };
export class ModuleProposals {
  constructor(
    private readonly persistence: Persistence,
    readModel: Pick<CoreReadModel, 'snapshotIndex' | 'logicalId'>,
  ) {
    this.applyOperation = new ApplyOperation(readModel);
  }

  private readonly applyOperation: ApplyOperation;
  private async proposalStatus(
    reader: PersistenceReader,
    projectId: string,
    proposalId: string,
  ): Promise<{ recordVersion: number; status: ProposalStatus } | null> {
    const record = await reader.getModuleRecord(pid(projectId), AUTHORITY, `proposal:${proposalId}`);
    return record ? { recordVersion: record.version, status: record.value as unknown as ProposalStatus } : null;
  }
  async listProposalsSnapshot(projectId: string): Promise<{ snapshot: SnapshotId; proposals: ProposalStatus[] }> {
    return this.persistence.read(async reader => {
      const project = await reader.getProject(pid(projectId));
      if (!project) fail(404, 'project_not_found', 'Project not found');
      const proposals = (await reader.listModuleRecords(pid(projectId), AUTHORITY))
        .filter(record => record.key.startsWith('proposal:'))
        .map(record => {
          const status = record.value as unknown as ProposalStatus;
          return { ...status, stale: status.proposal.snapshot.projectVersion !== project.version };
        });
      return { snapshot: { projectId, projectVersion: project.version }, proposals };
    });
  }
  async reviewQueue(
    projectIds: readonly string[] | null,
    options?: ProposalReviewQueueOptions,
  ): Promise<{ unresolvedCount: number; items: Array<{ projectId: string; proposal: ProposalStatus }> }> {
    return this.persistence.read(async reader => {
      const { unresolvedCount, records } = await reader.listProposalReviewQueue(
        projectIds === null ? null : projectIds.map(pid),
        AUTHORITY,
        1000,
        options,
      );
      return {
        unresolvedCount,
        items: records.map(({ record, projectVersion }) => {
          const status = record.value as unknown as ProposalStatus;
          return {
            projectId: record.projectId,
            proposal: { ...status, stale: status.proposal.snapshot.projectVersion !== projectVersion },
          };
        }),
      };
    });
  }
  /**
   * Read both durable review authorities into one author-facing feed. This is
   * a projection only: Core proposals keep per-operation approval/application,
   * while native ChangeSets keep their single transactional receipt.
   */
  async listAuthorReviews(projectId: string, limit = 50): Promise<AuthorReviewItem[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('Author review page size must be between 1 and 200');
    return this.persistence.read(async reader => {
      const project = await reader.getProject(pid(projectId));
      if (!project) fail(404, 'project_not_found', 'Project not found');
      const [proposalQueue, changeSets] = await Promise.all([
        reader.listProposalReviewQueue([pid(projectId)], AUTHORITY, limit),
        reader.listChangeSets(pid(projectId), limit),
      ]);
      const coreItems: AuthorReviewItem[] = proposalQueue.records
        .filter(({ record }) => record.key.startsWith('proposal:'))
        .map(({ record, projectVersion }) => {
          const status = record.value as unknown as ProposalStatus;
          return {
            kind: 'core-proposal',
            id: status.proposal.id,
            projectId,
            createdAt: record.createdAt,
            state: status.state,
            approvalModel: 'per-operation',
            applicationModel: 'per-operation',
            status,
            receipts: status.applications,
            stale: status.proposal.snapshot.projectVersion !== projectVersion,
          };
        });
      const nativeItems: AuthorReviewItem[] = await Promise.all(
        changeSets.map(async changeSet => ({
          kind: 'native-change-set',
          id: changeSet.id,
          projectId,
          createdAt: changeSet.createdAt,
          state: changeSet.status,
          approvalModel: 'whole-change-set',
          applicationModel: 'transaction',
          changeSet,
          receipt: changeSet.status === 'applied' ? ((await reader.getChangeSetReceipt(pid(projectId), changeSet.id)) ?? null) : null,
        })),
      );
      return [...coreItems, ...nativeItems].sort(
        (left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id),
      );
    });
  }
  async getProposal(projectId: string, proposalId: string): Promise<ProposalStatus | null> {
    return this.persistence.read(async reader => {
      // Resolve the project first so a malformed or unknown project ID is a missing proposal, not a storage error.
      const project = await reader.getProject(pid(projectId));
      if (!project) return null;
      const found = await this.proposalStatus(reader, projectId, proposalId);
      if (!found) return null;
      return { ...found.status, stale: found.status.proposal.snapshot.projectVersion !== project.version };
    });
  }
  /** The last proposal registration of each project that is still in progress. */
  private readonly registering = new Map<string, Promise<unknown>>();

  /**
   * One project's proposals register in turn. Validations running side by side share one thread, so each
   * would stay open across more saves, and their registrations would queue on the project lock ahead of them.
   */
  private inTurn<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.registering.get(projectId) ?? Promise.resolve()).then(work, work);
    this.registering.set(projectId, turn);
    const release = () => {
      if (this.registering.get(projectId) === turn) this.registering.delete(projectId);
    };
    turn.then(release, release);
    return turn;
  }

  async propose(projectId: string, input: ChangeProposal, coauthor?: CoauthorGrant): Promise<ChangeProposal> {
    try {
      assertPersistedProposal(input);
    } catch (error) {
      fail(400, 'invalid_proposal', error instanceof Error ? error.message : 'Invalid proposal');
    }
    // The size limit measures this form, so nothing outside it may be stored or returned.
    const proposal = normalizedProposal(input);
    if (proposal.snapshot.projectId !== projectId) {
      fail(409, 'proposal_scope_mismatch', 'Proposal belongs to another project');
    }

    if (coauthor && (proposal.source !== 'mcp' || !canApplyCoauthorProposal(proposal.operations)))
      fail(403, 'proposal_scope_mismatch', 'Coauthor grant permits only admitted project writing operations');
    return this.inTurn(projectId, () => this.register(projectId, proposal, coauthor));
  }

  private async register(projectId: string, proposal: ChangeProposal, coauthor?: CoauthorGrant): Promise<ChangeProposal> {
    // Validation reads the whole project, so it runs on a read snapshot and the author's saves do not wait
    // for it. A coauthor proposal applies in the same transaction and validates under the lock.
    const validatedVersion = coauthor
      ? undefined
      : await this.persistence.read(async reader =>
          (await this.proposalStatus(reader, projectId, proposal.id)) ? undefined : this.validateProposal(reader, projectId, proposal),
        );
    return this.persistence.transaction(async transaction => {
      coauthor?.assertActive();
      // Serialize the identity check with proposal registration so concurrent first submissions
      // can observe and replay the winner after waiting for this project's mutation lock.
      await transaction.assertProjectVersion(pid(projectId)).catch((error: unknown) => {
        if (error instanceof PersistenceError && error.code === 'not_found') fail(404, 'project_not_found', 'Project not found');
        throw error;
      });
      const registered = await this.proposalStatus(transaction, projectId, proposal.id);
      if (registered) {
        const prior = registered.status.coauthor;
        if (
          Boolean(prior) !== Boolean(coauthor) ||
          (coauthor && (prior?.subject !== coauthor.subject || prior?.clientId !== coauthor.clientId))
        ) {
          fail(409, 'proposal_identity_conflict', 'Proposal identity has a different actor or mode');
        }
        if (proposalDigest(registered.status.proposal) !== proposalDigest(proposal)) {
          fail(409, 'proposal_identity_conflict', 'Proposal identity has a different payload');
        }
        return registered.status.proposal;
      }

      // Nothing the validation reads changes without advancing the version, so an unchanged version
      // under the lock means the result still holds. Otherwise validate again against the current state.
      const project = await transaction.getProject(pid(projectId));
      if (!project) fail(404, 'project_not_found', 'Project not found');
      if (project.version !== validatedVersion) await this.validateProposal(transaction, projectId, proposal);

      const state: ProposalStatus = {
        proposal,
        state: 'proposed',
        approvedOperationIds: [],
        applications: [],
        appliedOperationIds: [],
        stale: false,
      };
      await transaction.saveModuleRecord({
        projectId: pid(projectId),
        moduleId: AUTHORITY,
        key: `proposal:${proposal.id}`,
        value: state as unknown as JsonObject,
        expectedVersion: null,
      });
      if (coauthor) {
        const actorId = `mcp:${coauthor.clientId}:${coauthor.subject}`;
        await this.approveIn(transaction, projectId, {
          proposalId: proposal.id,
          operationIds: proposal.operations.map(operation => operation.id),
          authorScope: actorId,
        });
        for (const operation of proposal.operations) await this.applyIn(transaction, projectId, operation, proposal.id);
        const applied = await this.proposalStatus(transaction, projectId, proposal.id);
        if (applied?.status.state !== 'applied') throw new Error('Coauthor batch did not apply every operation');
        const after = await transaction.getProject(pid(projectId));
        if (!after) throw new Error('Coauthor project disappeared during application');
        applied.status.coauthor = {
          clientId: coauthor.clientId,
          subject: coauthor.subject,
          grantRevision: coauthor.grantRevision,
          beforeProjectVersion: project.version,
          afterProjectVersion: after.version,
        };
        await transaction.saveModuleRecord({
          projectId: pid(projectId),
          moduleId: AUTHORITY,
          key: `proposal:${proposal.id}`,
          value: applied.status as unknown as JsonObject,
          expectedVersion: applied.recordVersion,
        });
        coauthor.assertActive();
      }
      return proposal;
    });
  }

  /** Refuses a proposal that cannot be registered against the reader's state, and returns the version it read. */
  private async validateProposal(reader: PersistenceReader, projectId: string, proposal: ChangeProposal): Promise<number> {
    const project = await reader.getProject(pid(projectId));
    if (!project) fail(404, 'project_not_found', 'Project not found');
    // Another document's save advances the project version, so it alone does not make a metadata update stale.
    const observed = proposal.snapshot.projectVersion;
    const advanced = observed !== project.version;
    if (advanced && !(observed < project.version && proposal.operations.every(updatesExistingMetadata))) {
      fail(409, 'project_version_conflict', 'Project version changed; observe the project again and regenerate the proposal');
    }
    const manifest = await constructCurrentManifest(reader, projectId, project);
    // Read once, and only for a proposal that creates hierarchy.
    let mappings: ReturnType<typeof reader.listModuleRecords> | undefined;
    const hierarchyMappings = () => {
      mappings ??= reader.listModuleRecords(pid(projectId), PATHS);
      return mappings;
    };
    for (const operation of proposal.operations) {
      assertCurrentOperation(operation);
      if (advanced) await validateApplyPreconditions(reader, projectId, manifest, proposal, operation);
      await assertStaticallyApplicable(reader, projectId, manifest, operation, hierarchyMappings);
      assertKnowledgeRevision(manifest, operation);
      assertEvidenceRevisions(manifest, proposal, operation);
    }
    return project.version;
  }

  async approve(projectId: string, approval: Approval): Promise<void> {
    return this.persistence.transaction(transaction => this.approveIn(transaction, projectId, approval));
  }

  private async approveIn(transaction: PersistenceTransaction, projectId: string, approval: Approval): Promise<void> {
    const uniqueOperationIds = new Set(approval.operationIds);
    if (!approval.authorScope?.trim() || !approval.operationIds.length || uniqueOperationIds.size !== approval.operationIds.length) {
      fail(400, 'invalid_approval', 'Author identity and unique operation identities are required');
    }

    const found = await this.proposalStatus(transaction, projectId, approval.proposalId);
    if (!found) fail(404, 'proposal_not_found', 'Proposal not found');

    const state = found.status;
    for (const operationId of approval.operationIds) {
      if (!state.proposal.operations.some(operation => operation.id === operationId)) {
        fail(400, 'invalid_approval', 'Operation is outside this proposal');
      }
    }

    // A repeated approval is an idempotent replay once every operation is applied.
    // Never regress the durable terminal status back to approved.
    if (state.state === 'applied') return;

    state.approvedOperationIds = [...new Set([...state.approvedOperationIds, ...approval.operationIds])];
    const approvers = new Map(Object.entries(state.approvedByOperationId ?? {}));
    for (const id of approval.operationIds) {
      if (!approvers.has(id)) approvers.set(id, approval.authorScope);
    }
    state.approvedByOperationId = Object.fromEntries(approvers);
    state.state = state.approvedOperationIds.length === state.proposal.operations.length ? 'approved' : 'partially_approved';
    await transaction.saveModuleRecord({
      projectId: pid(projectId),
      moduleId: AUTHORITY,
      key: `proposal:${approval.proposalId}`,
      value: { ...state, approvedBy: approval.authorScope } as unknown as JsonObject,
      expectedVersion: found.recordVersion,
    });
  }

  async apply(projectId: string, operation: ChangeOperation): Promise<ApplyReceipt> {
    return this.persistence.transaction(transaction => this.applyIn(transaction, projectId, operation));
  }

  private async applyIn(
    transaction: PersistenceTransaction,
    projectId: string,
    operation: ChangeOperation,
    coauthorProposalId?: string,
  ): Promise<ApplyReceipt> {
    try {
      assertChangeOperation(operation);
    } catch (error) {
      fail(400, 'invalid_operation', error instanceof Error ? error.message : 'Invalid change operation');
    }
    assertUserOperationPaths(operation);
    if (operation.projectId !== projectId) {
      fail(409, 'operation_scope_mismatch', 'Operation belongs to another project');
    }

    // Serialize every project mutation before reading approval or precondition state.
    await transaction.assertProjectVersion(pid(projectId)).catch((error: unknown) => {
      if (error instanceof PersistenceError && error.code === 'not_found') fail(404, 'project_not_found', 'Project not found');
      throw error;
    });
    const proposalRecords = await transaction.listProposalApplicationCandidates(pid(projectId), AUTHORITY, operation.id);
    const digest = operationDigest(operation);
    const matchingApprovals = proposalRecords
      .map(record => ({ record, status: record.value as unknown as ProposalStatus }))
      .filter(
        ({ status }) =>
          status.approvedOperationIds.includes(operation.id) &&
          status.proposal.operations.some(candidate => candidate.id === operation.id && operationDigest(candidate) === digest),
      );
    if (coauthorProposalId && matchingApprovals.some(({ status }) => status.proposal.id !== coauthorProposalId)) {
      fail(409, 'proposal_identity_conflict', 'The exact operation already belongs to another approved proposal');
    }
    const approved = coauthorProposalId
      ? matchingApprovals.filter(({ status }) => status.proposal.id === coauthorProposalId)
      : matchingApprovals;
    const first = approved[0];
    if (!first) {
      fail(403, 'operation_not_approved', 'The exact operation must be approved by an authenticated author');
    }

    const applicationFor = (status: ProposalStatus) =>
      status.applications.find(receipt => receipt.operationId === operation.id && receipt.generation === operation.generation);
    const recordApplication = async (receipt: ApplyReceipt) => {
      // All exact approved copies describe the same applied operation.
      for (const { record, status } of approved) {
        if (applicationFor(status)) continue;
        status.applications.push(receipt);
        status.appliedOperationIds.push(operation.id);
        if (status.appliedOperationIds.length === status.proposal.operations.length) status.state = 'applied';
        await transaction.saveModuleRecord({
          projectId: pid(projectId),
          moduleId: AUTHORITY,
          key: record.key,
          value: status as unknown as JsonObject,
          expectedVersion: record.version,
        });
      }
      return receipt;
    };
    const replay = approved.map(({ status }) => applicationFor(status)).find(receipt => receipt !== undefined);
    if (replay) return recordApplication(replay);

    assertCurrentOperation(operation);

    const state = first.status;
    const manifest = await constructCurrentManifest(transaction, projectId);
    await validateApplyPreconditions(transaction, projectId, manifest, state.proposal, operation);
    const authorId = state.approvedByOperationId?.[operation.id] ?? (state as ProposalStatus & { approvedBy?: string }).approvedBy;
    if (!authorId) fail(409, 'approval_actor_missing', 'Approved operation has no durable author identity');
    await this.applyOperation.applyWrites(transaction, manifest, operation, digest, authorId);
    await transaction.finalizeProjectVersions(pid(projectId));
    const after = await constructCurrentManifest(transaction, projectId);
    const receipt: ApplyReceipt = {
      operationId: operation.id,
      generation: operation.generation,
      projectVersion: after.project.version,
      appliedAt: new Date().toISOString(),
      appliedBy: authorId,
      operationDigest: digest,
      beforeProjectVersion: manifest.project.version,
      revisions: operation.writes.map(write => ({
        path: write.path,
        revision: after.files[write.path]?.revision ?? null,
      })),
    };

    return recordApplication(receipt);
  }
}
