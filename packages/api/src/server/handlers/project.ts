import { randomBytes } from 'node:crypto';
import type { ChangeOperation, ChangeProposal, ProposalEvidence, ProposalStatus, SnapshotId } from '@codexia/contracts';
import type { CoreStore } from '@codexia/core';
import type { ProjectId, ProjectPageCursor } from '@codexia/persistence-contracts';
import { httpContractQueryDefault } from '../../http-contract.js';
import { hasPermission, mayApplyOperations, permittedProjectIds } from '../../member-access.js';
import { decodeProjectPageCursor, encodeProjectPageCursor } from '../../project-pagination.js';
import type { RecentActivityStore } from '../../recent-activity-store.js';
import type { Handler } from '../handler-context.js';
import {
  httpFailure,
  isHttpFailure,
  isPostgresRevisionId,
  isRecord,
  MAX_SNAPSHOT_BYTES,
  RECENT_ACTIVITY_ORDER_HEADER,
  requirePathParam,
} from '../http-support.js';
import type { ProjectAccess } from '../project-access.js';
import { canReadProposalApplication, discloseProposalStatus } from '../receipt-read.js';
import { isVisibleProposal, optionalSnapshot, parseRecentActivityInput } from '../request-input.js';
import { createScratch } from '../scratch.js';

// Project, proposal, snapshot, search and recent-activity routes. Every handler runs after the single admission.
export interface ProjectHandlerDependencies {
  store: CoreStore;
  access: ProjectAccess;
  recentActivity: RecentActivityStore;
}

export function createProjectHandlers(deps: ProjectHandlerDependencies): Record<string, Handler> {
  const { store, access, recentActivity } = deps;
  const { findAuthorizedProject, freshReader } = access;
  const projectListLimit = httpContractQueryDefault('projects_list_get', 'limit');
  const projectSearchLimit = httpContractQueryDefault('project_search_get', 'limit');
  const searchSnapshot = async (projectId: string, term: string, limit: number, selected: ReturnType<typeof optionalSnapshot>) => {
    if (!store.searchSnapshot) throw httpFailure(503, 'SEARCH_UNAVAILABLE', 'Snapshot search is not available in this Core version');
    const result = await store.searchSnapshot(projectId, term, limit, selected.pinned);
    return { snapshot: result.snapshot, projectVersion: result.snapshot.projectVersion, query: term, results: result.results };
  };
  const writingStatsSnapshot = async (projectId: string, selected: ReturnType<typeof optionalSnapshot>) => {
    if (!store.writingStatsSnapshot)
      throw httpFailure(503, 'WRITING_STATS_UNAVAILABLE', 'Snapshot writing statistics are not available in this Core version');
    return store.writingStatsSnapshot(projectId, selected.pinned);
  };
  return {
    projects_list_get: async ({ query, reply, admittedMcpClient, allowedProjectIds, requireCurrentMcpAssignment, json }) => {
      const { limit = projectListLimit } = reply.request.query as { limit?: number };
      let cursor: ProjectPageCursor | undefined;
      try {
        cursor = decodeProjectPageCursor(query.get('cursor'));
      } catch {
        throw httpFailure(400, 'INVALID_CURSOR', 'Project cursor is invalid');
      }

      const page = await access.listVisibleProjectsPage(limit, cursor, allowedProjectIds);
      await requireCurrentMcpAssignment(admittedMcpClient?.projectIds);
      json(200, { projects: page.projects, nextCursor: page.nextCursor ? encodeProjectPageCursor(page.nextCursor) : null });
      return;
    },
    projects_create_post: async ({ parsedBody, member, requireAuthorSession, json }) => {
      const actorId = await requireAuthorSession();
      const { title } = parsedBody as { title: string };
      const project = await store.createProject({ title: title.trim(), ...(member ? { memberUserId: member.userId } : {}) }, actorId);
      json(201, project);
      return;
    },
    review_queue_get: async ({
      canReviewPrivateChangeSets,
      admittedMcpClient,
      allowedProjectIds,
      member,
      requireCurrentMcpAssignment,
      json,
    }) => {
      if (!store.reviewQueue)
        throw httpFailure(503, 'PROPOSAL_STATUS_UNAVAILABLE', 'Proposal review is not available in this Core version');
      const projectIds = allowedProjectIds ? [...allowedProjectIds] : null;
      // A member sees unpublished sharing changes only for the works it may publish, and never through its MCP client.
      const reviewer = admittedMcpClient ? undefined : member;
      const publishes = (projectId: string): boolean => Boolean(reviewer && hasPermission(reviewer, projectId, 'publish'));
      const queue = await store.reviewQueue(
        projectIds,
        member
          ? {
              excludePrivateProposals: true,
              privateProjectIds: (reviewer ? permittedProjectIds(reviewer).filter(publishes) : []) as ProjectId[],
            }
          : { excludePrivateProposals: !canReviewPrivateChangeSets },
      );
      await requireCurrentMcpAssignment(admittedMcpClient?.projectIds);
      json(200, {
        ...queue,
        items: queue.items.map(item => ({
          ...item,
          proposal: discloseProposalStatus(item.proposal, allowedProjectIds === undefined, admittedMcpClient),
        })),
      });
      return;
    },
    project_get: async ({ projectId, allowedProjectIds, json }) => {
      const project = await findAuthorizedProject(projectId, allowedProjectIds);
      if (!project) throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project not found');
      const observation = await store.observe(projectId);
      json(200, { project, observation });
      return;
    },
    project_tree_get: async ({ query, projectId, json }) => {
      const selected = optionalSnapshot(query, projectId);
      json(200, await store.readTreeSnapshot(projectId, selected.pinned));
      return;
    },
    project_snapshot_get: async ({ query, projectId, json }) => {
      const projection = query.getAll('projection');
      if (projection.length !== 1 || projection[0] !== 'editor') {
        throw httpFailure(400, 'INVALID_PROJECTION', 'Select the editor snapshot projection');
      }
      const selected = optionalSnapshot(query, projectId);
      const documentId = query.get('documentId');
      if (documentId !== null && !isPostgresRevisionId(documentId)) {
        throw httpFailure(400, 'INVALID_ID', 'Use a canonical PostgreSQL document identifier');
      }
      const reader = await freshReader(projectId, selected.pinned);
      if (documentId === null) {
        json(200, { snapshot: reader.snapshot, document: null });
        return;
      }
      if (!reader.listRevisions) {
        throw httpFailure(503, 'SNAPSHOT_REVISIONS_UNAVAILABLE', 'Editor document revisions are unavailable');
      }
      const path = `documents/${documentId}.md`;
      const entry = (await reader.listRevisions(path)).find(candidate => candidate.path === path);
      json(200, { snapshot: reader.snapshot, document: entry ? { path, revision: entry.revision } : null });
      return;
    },
    project_history_get: async ({ query, projectId, json }) => {
      json(200, await store.history(projectId, optionalSnapshot(query, projectId).pinned));
      return;
    },
    project_status_get: async ({ projectId, json }) => {
      json(200, await store.status(projectId));
      return;
    },
    project_observation_get: async ({ projectId, json }) => {
      json(200, await store.observe(projectId));
      return;
    },
    project_proposals_create_post: async ({
      parsedBody,
      signal,
      projectId,
      isBearer,
      json,
      requireCurrentMcpAssignment,
      withCoauthorGrant,
      member,
      canReviewPrivateChangeSets,
      admittedMcpClient,
    }) => {
      const body = parsedBody;
      if (!isRecord(body) || !isRecord(body.snapshot) || !Array.isArray(body.operations) || !body.operations.length)
        throw httpFailure(400, 'INVALID_PROPOSAL', 'A proposal snapshot and at least one operation are required');
      if (signal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Proposal request was cancelled');
      if ('proposalId' in body) throw httpFailure(400, 'INVALID_PROPOSAL', 'Use id for the proposal identity');
      const requestedId = typeof body.id === 'string' && body.id ? body.id : undefined;
      let source: ChangeProposal['source'] = isBearer ? 'mcp' : 'author';
      let replaying = false;
      if (requestedId !== undefined) {
        if (!store.getProposal)
          throw httpFailure(503, 'PROPOSAL_IDENTITY_UNAVAILABLE', 'Core cannot verify an existing proposal identity for this retry');
        const existing = await store.getProposal(projectId, requestedId);
        if (signal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Proposal request was cancelled');
        if (existing) {
          if (existing.proposal.id !== requestedId)
            throw httpFailure(503, 'PROPOSAL_IDENTITY_INVALID', 'Core returned a mismatched proposal identity');
          // Preserve only Core's immutable source for an existing identity; Core still checks the full original digest below.
          source = existing.proposal.source;
          replaying = true;
        }
      }
      const proposal: ChangeProposal = {
        id: requestedId || randomBytes(16).toString('hex'),
        snapshot: body.snapshot as unknown as SnapshotId,
        operations: body.operations as ChangeOperation[],
        source,
        ...(Array.isArray(body.evidence) ? { evidence: body.evidence as ProposalEvidence[] } : {}),
      };
      if (member && !isVisibleProposal({ proposal } as ProposalStatus, canReviewPrivateChangeSets))
        throw httpFailure(403, 'MEMBER_OPERATION_DENIED', 'This operation is not permitted for this account');
      const register = async () => {
        await requireCurrentMcpAssignment();
        if (signal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Proposal request was cancelled');
        // The owner may resubmit any registered proposal; everyone else replays only their own.
        const creator = admittedMcpClient
          ? { subject: admittedMcpClient.userId, clientId: admittedMcpClient.clientId }
          : member
            ? { subject: member.userId }
            : replaying
              ? undefined
              : { subject: 'owner' };
        return store.propose(projectId, proposal, undefined, creator);
      };
      // A raw proposal remains a proposal even in coauthor mode; share the credential mutation lock, not its grant.
      const stored =
        isBearer && withCoauthorGrant
          ? await withCoauthorGrant((_grant, mayApply) => {
              mayApply(proposal.operations);
              return register();
            })
          : await register();
      if (signal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Proposal request was cancelled');
      json(201, stored);
      return;
    },
    project_proposals_list_get: async ({ projectId, canReviewPrivateChangeSets, admittedMcpClient, allowedProjectIds, json }) => {
      if (!store.listProposals)
        throw httpFailure(503, 'PROPOSAL_STATUS_UNAVAILABLE', 'Proposal review is not available in this Core version');
      const proposals = await store.listProposals(projectId);
      json(200, {
        proposals: proposals
          .filter(status => isVisibleProposal(status, canReviewPrivateChangeSets))
          .slice(0, 1000)
          .map(status => discloseProposalStatus(status, allowedProjectIds === undefined, admittedMcpClient)),
      });
      return;
    },
    project_approvals_post: async ({ reply, parsedBody, projectId, member, canReviewPrivateChangeSets, requireAuthorSession }) => {
      const authorScope = await requireAuthorSession();
      const body = parsedBody;
      if (
        !isRecord(body) ||
        typeof body.proposalId !== 'string' ||
        !body.proposalId ||
        !Array.isArray(body.operationIds) ||
        !body.operationIds.every(id => typeof id === 'string')
      )
        throw httpFailure(400, 'INVALID_APPROVAL', 'Proposal and operation IDs are required');
      if (member && !canReviewPrivateChangeSets) {
        const status = await store.getProposal?.(projectId, body.proposalId);
        if (!status || !isVisibleProposal(status, false)) throw httpFailure(404, 'PROPOSAL_NOT_FOUND', 'Proposal was not found');
      }
      await store.approve(projectId, { proposalId: body.proposalId, operationIds: body.operationIds as string[], authorScope });
      void reply.code(204).send();
      return;
    },
    project_apply_post: async ({ parsedBody, projectId, member, canReviewPrivateChangeSets, requireAuthorSession, json }) => {
      const applier = await requireAuthorSession();
      const body = parsedBody;
      if (member && !mayApplyOperations(member, projectId, [body as ChangeOperation]))
        throw httpFailure(403, 'MEMBER_OPERATION_DENIED', 'This operation is not permitted for this account');
      const applied = { proposal: { operations: [body as ChangeOperation] } } as ProposalStatus;
      if (member && !isVisibleProposal(applied, canReviewPrivateChangeSets))
        throw httpFailure(403, 'MEMBER_OPERATION_DENIED', 'This operation is not permitted for this account');
      json(
        201,
        await store.apply(projectId, body as ChangeOperation, applier, (status, receipt) =>
          canReadProposalApplication(status, !member, undefined, receipt),
        ),
      );
      return;
    },
    project_scratch_post: async ({ parsedBody, projectId, requireAuthorSession, json }) => {
      const authorScope = await requireAuthorSession();
      json(201, await createScratch({ store, freshReader }, projectId, parsedBody, authorScope));
      return;
    },
    project_review_queue_get: async ({ projectId, canReviewPrivateChangeSets, admittedMcpClient, allowedProjectIds, json }) => {
      if (!store.listProposalsSnapshot)
        throw httpFailure(503, 'PROPOSAL_STATUS_UNAVAILABLE', 'Proposal review is not available in this Core version');
      const result = await store.listProposalsSnapshot(projectId);
      json(200, {
        snapshot: result.snapshot,
        proposals: result.proposals
          .filter(status => isVisibleProposal(status, canReviewPrivateChangeSets))
          .slice(0, 1000)
          .map(status => discloseProposalStatus(status, allowedProjectIds === undefined, admittedMcpClient)),
      });
      return;
    },
    project_scene_get: async ({ params, query, projectId, reply, json }) => {
      const sceneId = requirePathParam(params, 'sceneId');
      const selected = optionalSnapshot(query, projectId);
      const range = reply.request.query as { fromUtf16?: number; toUtf16?: number };
      if (range.fromUtf16 && !selected.pinned)
        throw httpFailure(400, 'INVALID_MANUSCRIPT_RANGE', 'Range continuation requires its original projectVersion');
      json(200, await store.readSceneSnapshot(projectId, sceneId, selected.pinned, range));
      return;
    },
    project_proposal_get: async ({ params, projectId, canReviewPrivateChangeSets, admittedMcpClient, allowedProjectIds, json }) => {
      if (!store.getProposal)
        throw httpFailure(503, 'PROPOSAL_STATUS_UNAVAILABLE', 'Proposal review is not available in this Core version');
      const proposal = await store.getProposal(projectId, requirePathParam(params, 'proposalId'));
      if (!proposal || !isVisibleProposal(proposal, canReviewPrivateChangeSets))
        throw httpFailure(404, 'PROPOSAL_NOT_FOUND', 'Proposal not found');
      json(200, discloseProposalStatus(proposal, allowedProjectIds === undefined, admittedMcpClient));
      return;
    },
    manuscript_snapshots_get: async ({ params, query, projectId, reply, json }) => {
      if (!store.listManuscriptSnapshots)
        throw httpFailure(503, 'SNAPSHOT_HISTORY_UNAVAILABLE', 'Manuscript snapshot history is not available in this Core version');
      const selected = optionalSnapshot(query, projectId);
      const sceneId = query.get('sceneId') ?? undefined;
      if (sceneId !== undefined && (!sceneId || sceneId.length > 256)) throw httpFailure(400, 'INVALID_ID', 'Scene identifier is invalid');
      const page = reply.request.query as { limit?: number; before?: string };
      if (page.before && (!selected.pinned || !isPostgresRevisionId(page.before)))
        throw httpFailure(400, 'INVALID_REVISION_CURSOR', 'History continuation requires a valid cursor and its original projectVersion');
      json(200, await store.listManuscriptSnapshots(projectId, requirePathParam(params, 'manuscriptId'), sceneId, selected.pinned, page));
      return;
    },
    manuscript_snapshot_get: async ({ params, query, projectId, reply, json }) => {
      if (!store.readManuscriptSnapshot)
        throw httpFailure(503, 'SNAPSHOT_HISTORY_UNAVAILABLE', 'Manuscript snapshot history is not available in this Core version');
      const selected = optionalSnapshot(query, projectId);
      const snapshotId = requirePathParam(params, 'snapshotId');
      if (!isPostgresRevisionId(snapshotId))
        throw httpFailure(400, 'INVALID_SNAPSHOT', 'Manuscript revision ID must be a canonical PostgreSQL revision UUID');
      const sceneId = query.get('sceneId') ?? undefined;
      if (sceneId !== undefined && (!sceneId || sceneId.length > 256)) throw httpFailure(400, 'INVALID_ID', 'Scene identifier is invalid');
      const result = await store.readManuscriptSnapshot(
        projectId,
        snapshotId,
        requirePathParam(params, 'manuscriptId'),
        sceneId,
        selected.pinned,
        reply.request.query as { fromUtf16?: number; toUtf16?: number },
      );
      if (!result)
        throw httpFailure(
          404,
          'MANUSCRIPT_SNAPSHOT_NOT_FOUND',
          'Manuscript revision is not reachable from the selected PostgreSQL project version',
        );
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_SNAPSHOT_BYTES)
        throw httpFailure(413, 'SNAPSHOT_TOO_LARGE', 'Manuscript snapshot exceeds the response size limit');
      json(200, result);
      return;
    },
    project_search_get: async ({ query, reply, projectId, json }) => {
      // Length, range and blank rules are enforced by the generated HTTP contract.
      const { q: term, limit = projectSearchLimit } = reply.request.query as { q: string; limit?: number };
      const selected = optionalSnapshot(query, projectId);
      json(200, await searchSnapshot(projectId, term, limit, selected));
      return;
    },
    project_writing_stats_get: async ({ query, projectId, json }) => {
      const selected = optionalSnapshot(query, projectId);
      json(200, await writingStatsSnapshot(projectId, selected));
      return;
    },
    project_recent_activity_get: async ({ projectId, isAuthor, member, json, reject }) => {
      if (!isAuthor) {
        reject(403, 'AUTHOR_SESSION_REQUIRED', 'Recent activity requires an owner identity');
        return;
      }
      if (!(await findAuthorizedProject(projectId))) throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project was not found');
      const activityAuthorScope = member?.userId ?? 'owner';

      try {
        json(200, { items: await recentActivity.list(activityAuthorScope, projectId) });
        return;
      } catch (error) {
        if (isHttpFailure(error)) throw error;
        throw httpFailure(503, 'RECENT_ACTIVITY_UNAVAILABLE', 'Recent activity history is temporarily unavailable');
      }
    },
    project_recent_activity_put: async ({ request, parsedBody, projectId, isAuthor, member, json, reject }) => {
      if (!isAuthor) {
        reject(403, 'AUTHOR_SESSION_REQUIRED', 'Recent activity requires an owner identity');
        return;
      }
      if (!(await findAuthorizedProject(projectId))) throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project was not found');
      const activityAuthorScope = member?.userId ?? 'owner';

      try {
        const input = parseRecentActivityInput(parsedBody);
        const header = request.headers[RECENT_ACTIVITY_ORDER_HEADER];
        let order: { writer: string; sequence: number } | undefined;
        if (header !== undefined) {
          const match =
            typeof header === 'string'
              ? /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):([1-9][0-9]{0,15})$/u.exec(header)
              : null;
          const sequence = Number(match?.[2]);
          const writer = match?.[1];
          if (writer === undefined || !Number.isSafeInteger(sequence))
            throw httpFailure(400, 'INVALID_RECENT_ACTIVITY', 'Recent activity order is invalid');
          order = { writer, sequence };
        }
        json(200, { items: await recentActivity.upsert(activityAuthorScope, projectId, input, order) });
        return;
      } catch (error) {
        if (isHttpFailure(error)) throw error;
        throw httpFailure(503, 'RECENT_ACTIVITY_UNAVAILABLE', 'Recent activity history is temporarily unavailable');
      }
    },
  };
}
