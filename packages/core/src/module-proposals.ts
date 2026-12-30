import { isPrivatePublishingPath, type ProposalStatus, type SnapshotId } from '@codexia/contracts';
import {
  type ChangeSet,
  type ChangeSetApplicationResult,
  type ChangeSetId,
  type Persistence,
  type PersistenceReader,
  type ProposalReviewQueueOptions,
  PUBLISHING_CHANGESET_SOURCE,
  type ReviewReference,
} from '@codexia/persistence-contracts';
import { fail, pid } from './core-primitives.js';
import { moduleIdempotencyKey } from './native-changesets.js';

const AUTHORITY = 'core.authority.proposals';
/** The delegated project-writing boundary is shared by registration and replay. */

/** An applied proposal is history, so a later project version does not make it stale. */
function isStale(status: ProposalStatus, projectVersion: number): boolean {
  return status.state !== 'applied' && status.proposal.snapshot.projectVersion !== projectVersion;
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
function coreReviewItem(projectId: string, createdAt: string, status: ProposalStatus, projectVersion: number): AuthorReviewItem {
  return {
    kind: 'core-proposal',
    id: status.proposal.id,
    projectId,
    createdAt,
    state: status.state,
    approvalModel: 'per-operation',
    applicationModel: 'per-operation',
    status: { ...status, stale: isStale(status, projectVersion) },
    receipts: status.applications,
    stale: isStale(status, projectVersion),
  };
}
async function nativeReviewItem(
  reader: PersistenceReader,
  projectId: string,
  changeSet: ChangeSet,
  includeReceipt = true,
): Promise<AuthorReviewItem> {
  return {
    kind: 'native-change-set',
    id: changeSet.id,
    projectId,
    createdAt: changeSet.createdAt,
    state: changeSet.status,
    approvalModel: 'whole-change-set',
    applicationModel: 'transaction',
    changeSet,
    receipt:
      includeReceipt && changeSet.status === 'applied' ? ((await reader.getChangeSetReceipt(pid(projectId), changeSet.id)) ?? null) : null,
  };
}

/** Read projection of the stored Core proposal history and the native ChangeSets. Nothing registers or applies a proposal here. */
export class ModuleProposals {
  constructor(private readonly persistence: Persistence) {}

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
          return { ...status, stale: isStale(status, project.version) };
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
            proposal: { ...status, stale: isStale(status, projectVersion) },
          };
        }),
      };
    });
  }
  /**
   * Read both review records into one author-facing feed. Core proposals are read-only history with their
   * per-operation approvals and receipts; native ChangeSets keep their single transactional receipt.
   */
  async listAuthorReviews(projectId: string, limit = 50, excludeSources?: readonly string[]): Promise<AuthorReviewItem[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('Author review page size must be between 1 and 200');
    return this.persistence.read(async reader => {
      const project = await reader.getProject(pid(projectId));
      if (!project) fail(404, 'project_not_found', 'Project not found');
      const [proposalQueue, changeSets] = await Promise.all([
        reader.listProposalReviewQueue([pid(projectId)], AUTHORITY, limit),
        reader.listChangeSets(pid(projectId), limit, excludeSources ? { excludeSources } : undefined),
      ]);
      const coreItems: AuthorReviewItem[] = proposalQueue.records
        .filter(({ record }) => record.key.startsWith('proposal:'))
        .map(({ record, projectVersion }) =>
          coreReviewItem(projectId, record.createdAt, record.value as unknown as ProposalStatus, projectVersion),
        );
      const nativeItems = await Promise.all(changeSets.map(changeSet => nativeReviewItem(reader, projectId, changeSet)));
      return [...coreItems, ...nativeItems].sort(
        (left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id),
      );
    });
  }
  /** One current read; page keys never change when the proposal's state or receipts change. */
  async reviewPage(
    projectId: string,
    limit: number,
    privateVisible: boolean,
    after?: ReviewReference,
  ): Promise<{ items: AuthorReviewItem[]; next?: ReviewReference }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('Invalid review page size');
    return this.persistence.read(async reader => {
      const project = await reader.getProject(pid(projectId));
      if (!project) fail(404, 'project_not_found', 'Project not found');
      const rows = await reader.listReviewReferences(pid(projectId), AUTHORITY, limit + 1, privateVisible, after);
      const page = rows.slice(0, limit);
      const proposalKeys = page.flatMap(reference => (reference.kind === 'core-proposal' ? [`proposal:${reference.id}`] : []));
      const proposalRecords = await reader.getModuleRecords(pid(projectId), AUTHORITY, proposalKeys);
      const proposalsByKey = new Map(proposalRecords.map(record => [record.key, record]));
      const items = await Promise.all(
        page.map(async reference => {
          if (reference.kind === 'core-proposal') {
            const record = proposalsByKey.get(`proposal:${reference.id}`);
            if (!record) fail(409, 'review_reference_unavailable', 'Review record unavailable');
            return coreReviewItem(projectId, reference.createdAt, record.value as unknown as ProposalStatus, project.version);
          }
          const changeSet = await reader.getChangeSet(pid(projectId), reference.id as ChangeSetId);
          if (!changeSet) fail(409, 'review_reference_unavailable', 'Review record unavailable');
          return nativeReviewItem(reader, projectId, changeSet, false);
        }),
      );
      return { items, ...(rows.length > limit ? { next: page.at(-1) } : {}) };
    });
  }
  /** Never prefer an authority silently. Visibility applies before returning either match. */
  async reviewDetails(
    projectId: string,
    proposalId: string | undefined,
    changeSetId: string | undefined,
    privateVisible: boolean,
    storyProposalId?: string,
  ): Promise<AuthorReviewItem[]> {
    return this.persistence.read(async reader => {
      const project = await reader.getProject(pid(projectId));
      if (!project) return [];
      const record =
        proposalId === undefined ? undefined : await reader.getModuleRecord(pid(projectId), AUTHORITY, `proposal:${proposalId}`);
      const status = record?.value as unknown as ProposalStatus | undefined;
      const byId = changeSetId === undefined ? undefined : await reader.getChangeSet(pid(projectId), changeSetId as ChangeSetId);
      const registered =
        storyProposalId === undefined
          ? undefined
          : await reader.getChangeSetByIdempotencyKey(pid(projectId), moduleIdempotencyKey('story', storyProposalId));
      const items: AuthorReviewItem[] = [];
      if (
        record &&
        status &&
        (privateVisible ||
          !status.proposal.operations.some(operation => operation.writes.some(write => isPrivatePublishingPath(write.path))))
      )
        items.push(coreReviewItem(projectId, record.createdAt, status, project.version));
      for (const native of [byId, registered?.id === byId?.id ? undefined : registered])
        if (native && (privateVisible || native.provenance.source !== PUBLISHING_CHANGESET_SOURCE))
          items.push(await nativeReviewItem(reader, projectId, native));
      return items;
    });
  }
  async getProposal(projectId: string, proposalId: string): Promise<ProposalStatus | null> {
    return this.persistence.read(async reader => {
      // Resolve the project first so a malformed or unknown project ID is a missing proposal, not a storage error.
      const project = await reader.getProject(pid(projectId));
      if (!project) return null;
      const found = await this.proposalStatus(reader, projectId, proposalId);
      if (!found) return null;
      return { ...found.status, stale: isStale(found.status, project.version) };
    });
  }
}
