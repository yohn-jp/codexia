import {
  type ApplyReceipt,
  type Approval,
  assertChangeOperation,
  type ChangeOperation,
  type ChangeProposal,
  isModulePreservationArchivePath,
  isPrivatePublishingPath,
  NLP_LEGACY_FEATURE_SETTINGS_PATH,
  type ProposalStatus,
  type SnapshotId,
  snapshotScopeRevision,
} from '@codexia/contracts';
import type {
  ChangeSet,
  ChangeSetApplicationResult,
  DocumentId,
  JsonObject,
  Persistence,
  PersistenceReader,
  ProposalReviewQueueOptions,
} from '@codexia/persistence-contracts';
import { ApplyOperation } from './apply-operation.js';
import { fail, pid, RETIRED_PROJECT_SETTINGS_PATH } from './core-primitives.js';
import { assertPersistedProposal, assertUserOperationPaths, operationDigest, proposalDigest } from './operation-records.js';
import type { CoreReadModel } from './read-model.js';
import type { Manifest, SnapshotLifecycle } from './snapshot-lifecycle.js';
import { makeSnapshotReader, snapshotFile } from './snapshot-reader.js';

const AUTHORITY = 'core.authority.proposals';
function assertCurrentOperationPaths(operation: ChangeOperation): void {
  for (const { path } of operation.writes) {
    if (path === RETIRED_PROJECT_SETTINGS_PATH)
      fail(409, 'project_settings_reproposal_required', 'Submit the project settings update using the current project version');
    if (isPrivatePublishingPath(path))
      fail(409, 'publishing_reproposal_required', 'Propose this update from the Publishing panel using the current project state');
    if (path === NLP_LEGACY_FEATURE_SETTINGS_PATH)
      fail(409, 'nlp_feature_settings_reproposal_required', 'Propose the NLP settings update using the current project snapshot');
  }
}
function assertKnowledgeRevision(manifest: Manifest, operation: ChangeOperation): void {
  if (operation.readKnowledgeRevision !== undefined && operation.readKnowledgeRevision !== manifest.knowledge?.source.revision) {
    fail(409, 'scope_conflict', 'The Knowledge projection changed since this operation was prepared');
  }
}

function assertEvidenceRevisions(manifest: Manifest, proposal: ChangeProposal, operation: ChangeOperation): void {
  const evidenceById = new Map((proposal.evidence ?? []).map(item => [item.id, item]));
  for (const evidenceId of operation.evidenceIds ?? []) {
    const evidence = evidenceById.get(evidenceId);
    if (!evidence) fail(400, 'invalid_proposal', 'Operation references missing proposal evidence');
    for (const path of evidence.paths) {
      const currentRevision = snapshotFile(manifest, path.path)?.revision ?? null;
      if (currentRevision !== path.revision) {
        fail(409, 'evidence_revision_conflict', `The evidence revision changed: ${path.path}`);
      }
    }
  }
}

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
    private readonly snapshots: Pick<SnapshotLifecycle, 'currentManifest'>,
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
      const found = await this.proposalStatus(reader, projectId, proposalId);
      if (!found) return null;
      const project = await reader.getProject(pid(projectId));
      if (!project) return null;
      return { ...found.status, stale: found.status.proposal.snapshot.projectVersion !== project.version };
    });
  }
  async propose(projectId: string, proposal: ChangeProposal): Promise<ChangeProposal> {
    try {
      assertPersistedProposal(proposal);
    } catch (error) {
      fail(400, 'invalid_proposal', error instanceof Error ? error.message : 'Invalid proposal');
    }
    if (proposal.snapshot.projectId !== projectId) {
      fail(409, 'proposal_scope_mismatch', 'Proposal belongs to another project');
    }

    return this.persistence.transaction(async transaction => {
      const existing = await this.proposalStatus(transaction, projectId, proposal.id);
      if (existing) {
        if (proposalDigest(existing.status.proposal) !== proposalDigest(proposal)) {
          fail(409, 'proposal_identity_conflict', 'Proposal identity has a different payload');
        }
        return existing.status.proposal;
      }

      // Serialize the identity check with proposal registration so concurrent first submissions
      // can observe and replay the winner after waiting for this project's mutation lock.
      await transaction.assertProjectVersion(pid(projectId));
      const registered = await this.proposalStatus(transaction, projectId, proposal.id);
      if (registered) {
        if (proposalDigest(registered.status.proposal) !== proposalDigest(proposal)) {
          fail(409, 'proposal_identity_conflict', 'Proposal identity has a different payload');
        }
        return registered.status.proposal;
      }

      await transaction.assertProjectVersion(pid(projectId), proposal.snapshot.projectVersion);
      const manifest = await this.snapshots.currentManifest(transaction, projectId);
      for (const operation of proposal.operations) {
        assertCurrentOperationPaths(operation);
        assertKnowledgeRevision(manifest, operation);
        assertEvidenceRevisions(manifest, proposal, operation);
      }

      const state: ProposalStatus = {
        proposal: structuredClone(proposal),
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
      return structuredClone(proposal);
    });
  }

  async approve(projectId: string, approval: Approval): Promise<void> {
    const uniqueOperationIds = new Set(approval.operationIds);
    if (!approval.authorScope?.trim() || !approval.operationIds.length || uniqueOperationIds.size !== approval.operationIds.length) {
      fail(400, 'invalid_approval', 'Author identity and unique operation identities are required');
    }

    await this.persistence.transaction(async transaction => {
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
    });
  }

  async apply(projectId: string, operation: ChangeOperation): Promise<ApplyReceipt> {
    assertChangeOperation(operation);
    assertUserOperationPaths(operation);
    if (operation.projectId !== projectId) {
      fail(409, 'operation_scope_mismatch', 'Operation belongs to another project');
    }

    return this.persistence.transaction(async transaction => {
      // Serialize every project mutation before reading approval or precondition state.
      await transaction.assertProjectVersion(pid(projectId));
      const proposalRecords = (await transaction.listModuleRecords(pid(projectId), AUTHORITY)).filter(record =>
        record.key.startsWith('proposal:'),
      );
      const digest = operationDigest(operation);
      const approved = proposalRecords
        .map(record => ({ record, status: record.value as unknown as ProposalStatus }))
        .filter(
          ({ status }) =>
            status.approvedOperationIds.includes(operation.id) &&
            status.proposal.operations.some(candidate => candidate.id === operation.id && operationDigest(candidate) === digest),
        );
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

      assertCurrentOperationPaths(operation);
      if (operation.writes.some(({ path }) => isModulePreservationArchivePath(path))) {
        fail(409, 'preservation_archive_read_only', 'Module preservation archives are read-only');
      }

      // These persisted reorders lack a sibling-membership precondition.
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

      const state = first.status;
      const manifest = await this.snapshots.currentManifest(transaction, projectId);
      const reader = makeSnapshotReader(manifest, heads => transaction.getDocumentHeadRevisions(pid(projectId), heads));
      assertKnowledgeRevision(manifest, operation);
      assertEvidenceRevisions(manifest, state.proposal, operation);
      for (const precondition of [...operation.reads, ...operation.writes]) {
        const currentRevision = snapshotFile(manifest, precondition.path)?.revision ?? null;
        if (currentRevision !== precondition.revision) {
          fail(409, 'revision_conflict', `The revision changed: ${precondition.path}`);
        }
      }
      for (const scope of operation.readScopes ?? []) {
        if ((await snapshotScopeRevision(reader, scope.prefix)) !== scope.revision) {
          fail(409, 'scope_conflict', `The scope changed: ${scope.prefix}`);
        }
      }
      for (const set of operation.readDocumentSets ?? []) {
        const siblings = (await transaction.listDocuments(pid(projectId), set.parentId as DocumentId | null, 1000))
          .filter(document => document.kind === set.kind)
          .map(document => document.id)
          .sort();
        if (JSON.stringify(siblings) !== JSON.stringify([...set.documentIds].sort())) {
          fail(409, 'scope_conflict', `The ${set.kind} sibling set changed`);
        }
      }
      const authorId = state.approvedByOperationId?.[operation.id] ?? (state as ProposalStatus & { approvedBy?: string }).approvedBy;
      if (!authorId) fail(409, 'approval_actor_missing', 'Approved operation has no durable author identity');
      await this.applyOperation.applyWrites(transaction, manifest, operation, authorId);
      await transaction.finalizeProjectVersions(pid(projectId));
      const after = await this.snapshots.currentManifest(transaction, projectId);
      const receipt: ApplyReceipt = {
        operationId: operation.id,
        generation: operation.generation,
        projectVersion: after.project.version,
        revisions: operation.writes.map(write => ({
          path: write.path,
          revision: after.files[write.path]?.revision ?? null,
        })),
      };

      return recordApplication(receipt);
    });
  }
}
