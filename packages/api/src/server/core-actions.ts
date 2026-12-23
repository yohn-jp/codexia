import type { ChangeProposal, ModuleAction, ModuleActionContext, SnapshotId, ValueSchema } from '@codexia/contracts';
import {
  assertProjectPath,
  isHierarchyKind,
  isModulePreservationArchivePath,
  isPrivatePublishingPath,
  snapshotKey,
} from '@codexia/contracts';
import type { CoreStore, CreateHierarchyInput, HierarchyTarget, ProposeManuscriptRestoreInput, ReorderHierarchyInput } from '@codexia/core';
import type { ActorId, ChangeSetResult, Persistence, ProjectId } from '@codexia/persistence-contracts';
import { z } from 'zod/v4';
import { createNativeKnowledgeActions } from '../native-knowledge-actions.js';
import { actionFailure } from './action-result.js';
import { httpFailure, isPostgresRevisionId, isRecord, MAX_SNAPSHOT_BYTES } from './http-support.js';
import type { ProjectAccess } from './project-access.js';
import { isVisibleProposal } from './request-input.js';

// Core's host-owned actions for one project and caller. Authorization is injected by the admitted request.
export type CoreActionBuilder = (
  projectId: string,
  source: ChangeProposal['source'],
  actorId: string,
  authorizeProposal?: () => Promise<void>,
  allowedProjectIds?: readonly string[],
  resolveNativeProposalActor?: () => Promise<string>,
  canReviewPrivateChangeSets?: boolean,
) => Array<{ module: 'core'; action: ModuleAction }>;

export function createCoreActionBuilder(deps: {
  store: CoreStore;
  persistence: Persistence;
  access: Pick<ProjectAccess, 'listVisibleProjectsPage'>;
}): CoreActionBuilder {
  const { store, persistence, access } = deps;
  return (
    projectId: string,
    source: ChangeProposal['source'],
    actorId: string,
    authorizeProposal?: () => Promise<void>,
    allowedProjectIds?: readonly string[],
    resolveNativeProposalActor?: () => Promise<string>,
    canReviewPrivateChangeSets = false,
  ): Array<{ module: 'core'; action: ModuleAction }> => {
    const jsonSchema: ValueSchema = {
      parse(value: unknown): unknown {
        let encoded: string;
        try {
          encoded = JSON.stringify(value);
        } catch {
          throw new Error('Core result is not JSON serializable');
        }
        if (Buffer.byteLength(encoded ?? '', 'utf8') > MAX_SNAPSHOT_BYTES) throw new Error('Core result exceeds the allowed size');
        return value;
      },
    };
    const emptyInput: ValueSchema = {
      parse(value: unknown) {
        if (value === undefined) return {};
        if (!isRecord(value) || Object.keys(value).length !== 0) throw new Error('This action accepts an empty object');
        return {};
      },
    };
    const proposalPageInput = z.strictObject({
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(1000).default(1000),
    });
    const proposalInput: ValueSchema = {
      parse(value: unknown) {
        if (!isRecord(value) || typeof value.proposalId !== 'string' || value.proposalId.length < 1 || value.proposalId.length > 128)
          throw new Error('proposalId is required');
        return { proposalId: value.proposalId };
      },
    };
    const sceneInput: ValueSchema = {
      parse(value: unknown) {
        if (!isRecord(value) || typeof value.sceneId !== 'string' || value.sceneId.length < 1 || value.sceneId.length > 256)
          throw new Error('sceneId is required');
        return { sceneId: value.sceneId };
      },
    };
    const manuscriptSnapshotsInput: ValueSchema = {
      parse(value: unknown) {
        if (
          !isRecord(value) ||
          typeof value.manuscriptId !== 'string' ||
          !value.manuscriptId ||
          value.manuscriptId.length > 256 ||
          (value.sceneId !== undefined && (typeof value.sceneId !== 'string' || !value.sceneId || value.sceneId.length > 256))
        ) {
          throw new Error('manuscriptId and an optional sceneId are required');
        }
        return { manuscriptId: value.manuscriptId, ...(typeof value.sceneId === 'string' ? { sceneId: value.sceneId } : {}) };
      },
    };
    const manuscriptSnapshotInput: ValueSchema = {
      parse(value: unknown) {
        if (
          !isRecord(value) ||
          typeof value.manuscriptId !== 'string' ||
          !value.manuscriptId ||
          value.manuscriptId.length > 256 ||
          !isPostgresRevisionId(value.snapshotId)
        ) {
          throw new Error('manuscriptId and a canonical PostgreSQL revision ID are required');
        }
        return { manuscriptId: value.manuscriptId, snapshotId: value.snapshotId };
      },
    };
    const searchInput: ValueSchema = {
      parse(value: unknown) {
        if (!isRecord(value) || typeof value.query !== 'string' || !value.query.trim() || value.query.length > 512)
          throw new Error('query must contain 1 to 512 characters');
        const limit = value.limit === undefined ? 20 : value.limit;
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100)
          throw new Error('limit must be an integer from 1 to 100');
        return { query: value.query, limit };
      },
    };
    const hierarchyCreateInput: ValueSchema = {
      parse(value: unknown) {
        if (
          !isRecord(value) ||
          typeof value.kind !== 'string' ||
          !isHierarchyKind(value.kind) ||
          typeof value.id !== 'string' ||
          typeof value.title !== 'string'
        )
          throw new Error('kind, id, and title are required for hierarchy creation');
        const { idempotencyKey } = value;
        if ('proposalId' in value || typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200) {
          throw new Error('A native hierarchy creation requires an idempotencyKey of 1 to 200 characters');
        }
        if (value.kind === 'volume') return { kind: value.kind, id: value.id, title: value.title, idempotencyKey };
        if (typeof value.volumeId !== 'string') throw new Error('volumeId is required for chapter or scene creation');
        if (value.kind === 'chapter')
          return { kind: value.kind, id: value.id, title: value.title, volumeId: value.volumeId, idempotencyKey };
        if (typeof value.chapterId !== 'string' || (value.manuscriptBody !== undefined && typeof value.manuscriptBody !== 'string')) {
          throw new Error('chapterId and an optional string manuscriptBody are required for scene creation');
        }
        return {
          kind: value.kind,
          id: value.id,
          title: value.title,
          volumeId: value.volumeId,
          chapterId: value.chapterId,
          ...(typeof value.manuscriptBody === 'string' ? { manuscriptBody: value.manuscriptBody } : {}),
          idempotencyKey,
        };
      },
    };
    const hierarchyDeleteInput: ValueSchema = {
      parse(value: unknown) {
        if (
          !isRecord(value) ||
          !isRecord(value.target) ||
          typeof value.target.kind !== 'string' ||
          !isHierarchyKind(value.target.kind) ||
          typeof value.target.id !== 'string'
        ) {
          throw new Error('A volume, chapter, or scene target is required for hierarchy deletion');
        }
        const { idempotencyKey } = value;
        if ('proposalId' in value || typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200) {
          throw new Error('A native hierarchy deletion requires an idempotencyKey of 1 to 200 characters');
        }
        if (value.target.kind === 'volume') return { target: { kind: value.target.kind, id: value.target.id }, idempotencyKey };
        if (typeof value.target.volumeId !== 'string') throw new Error('volumeId is required for chapter or scene deletion');
        if (value.target.kind === 'chapter')
          return { target: { kind: value.target.kind, id: value.target.id, volumeId: value.target.volumeId }, idempotencyKey };
        if (typeof value.target.chapterId !== 'string') throw new Error('chapterId is required for scene deletion');
        return {
          target: { kind: value.target.kind, id: value.target.id, volumeId: value.target.volumeId, chapterId: value.target.chapterId },
          idempotencyKey,
        };
      },
    };
    const hierarchyReorderInput: ValueSchema = {
      parse(value: unknown) {
        if (
          !isRecord(value) ||
          typeof value.kind !== 'string' ||
          !isHierarchyKind(value.kind) ||
          !Array.isArray(value.orderedIds) ||
          !value.orderedIds.every(id => typeof id === 'string')
        ) {
          throw new Error('kind and an ordered sibling ID list are required for hierarchy reorder');
        }
        const { idempotencyKey } = value;
        if (value.proposalId !== undefined || typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200) {
          throw new Error('A native hierarchy reorder requires an idempotencyKey of 1 to 200 characters');
        }
        if (value.kind === 'volume') return { kind: value.kind, orderedIds: value.orderedIds, idempotencyKey };
        if (typeof value.volumeId !== 'string') throw new Error('volumeId is required for chapter or scene reorder');
        if (value.kind === 'chapter') return { kind: value.kind, volumeId: value.volumeId, orderedIds: value.orderedIds, idempotencyKey };
        if (typeof value.chapterId !== 'string') throw new Error('chapterId is required for scene reorder');
        return { kind: value.kind, volumeId: value.volumeId, chapterId: value.chapterId, orderedIds: value.orderedIds, idempotencyKey };
      },
    };
    const restoreInput: ValueSchema = {
      parse(value: unknown) {
        if (
          !isRecord(value) ||
          !isPostgresRevisionId(value.documentId) ||
          !isPostgresRevisionId(value.baseRevisionId) ||
          !isPostgresRevisionId(value.sourceRevisionId)
        ) {
          throw new Error('documentId, baseRevisionId and sourceRevisionId must be canonical PostgreSQL IDs');
        }
        const { idempotencyKey } = value;
        if (
          typeof idempotencyKey !== 'string' ||
          !idempotencyKey.trim() ||
          idempotencyKey.length > 200 ||
          'proposalId' in value ||
          'sceneId' in value ||
          'snapshotId' in value
        ) {
          throw new Error('A native restore requires an idempotencyKey of 1 to 200 characters and canonical revision fields');
        }
        return {
          documentId: value.documentId,
          baseRevisionId: value.baseRevisionId,
          sourceRevisionId: value.sourceRevisionId,
          idempotencyKey,
        };
      },
    };
    const search = async (reader: Awaited<ReturnType<CoreStore['reader']>>, term: string, limit: number) => {
      if (!store.searchSnapshot) throw httpFailure(503, 'SEARCH_UNAVAILABLE', 'Snapshot search is not available in this Core version');
      const result = await store.searchSnapshot(projectId, term, limit, reader.snapshot);
      return { query: term, results: result.results };
    };
    const make = (
      id: string,
      inputSchema: ValueSchema,
      read: (context: ModuleActionContext, input: unknown) => Promise<unknown>,
    ): ModuleAction => ({
      id,
      effect: 'read',
      inputSchema,
      outputSchema: jsonSchema,
      async invoke(input, context) {
        try {
          const before = await store.observe(projectId);
          if (context.signal.aborted)
            return {
              ok: false,
              snapshot: context.reader.snapshot,
              error: { code: 'action_cancelled', message: 'Action was cancelled', retryable: false },
            };
          if (snapshotKey(before.snapshot) !== snapshotKey(context.reader.snapshot)) {
            return {
              ok: false,
              snapshot: context.reader.snapshot,
              error: { code: 'snapshot_changed', message: 'The project changed before this read completed', retryable: true },
            };
          }
          const data = await read(context, input);
          if (context.signal.aborted)
            return {
              ok: false,
              snapshot: context.reader.snapshot,
              error: { code: 'action_cancelled', message: 'Action was cancelled', retryable: false },
            };
          const after = await store.observe(projectId);
          if (snapshotKey(after.snapshot) !== snapshotKey(context.reader.snapshot)) {
            return {
              ok: false,
              snapshot: context.reader.snapshot,
              error: { code: 'snapshot_changed', message: 'The project changed during this read', retryable: true },
            };
          }
          return { ok: true, snapshot: context.reader.snapshot, data };
        } catch (error) {
          const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown; status?: unknown };
          return {
            ok: false,
            snapshot: context.reader.snapshot,
            error: {
              code: typeof candidate?.code === 'string' ? candidate.code : 'core_read_failed',
              message: typeof candidate?.message === 'string' ? candidate.message.slice(0, 512) : 'Core read failed',
              retryable: candidate?.retryable === true || candidate?.status === 502,
            },
          };
        }
      },
    });
    const nativeCoreProposal = <Input>(
      id: string,
      inputSchema: ValueSchema,
      propose: (
        input: Input,
        options: {
          snapshot: SnapshotId;
          actorId: string;
          idempotencyKey: string;
          origin: 'author' | 'external-agent';
        },
      ) => Promise<ChangeSetResult>,
      resolveActor: () => Promise<string>,
    ): ModuleAction => ({
      id,
      effect: 'propose',
      inputSchema,
      outputSchema: jsonSchema,
      async invoke(input, context) {
        const snapshot = context.reader.snapshot;
        const checkCancelled = (): void => {
          if (context.signal.aborted) throw httpFailure(499, 'action_cancelled', 'Action was cancelled');
        };
        try {
          checkCancelled();
          if (context.projectId !== projectId || snapshot.projectId !== projectId) {
            throw httpFailure(409, 'snapshot_unavailable', 'Action project does not match its selected reader');
          }
          const actorId = await resolveActor();
          checkCancelled();
          const { idempotencyKey, ...command } = input as Input & { idempotencyKey: string };
          const result = await propose(command as Input, {
            snapshot,
            actorId,
            idempotencyKey,
            origin: source === 'mcp' ? 'external-agent' : 'author',
          });
          checkCancelled();
          return { ok: true, snapshot, data: result };
        } catch (error) {
          return actionFailure(snapshot, error, 'core_proposal_failed');
        }
      },
    });
    const nativeProposals =
      resolveNativeProposalActor === undefined
        ? []
        : [
            nativeCoreProposal<CreateHierarchyInput>(
              'core.hierarchy.create',
              hierarchyCreateInput,
              (input, { snapshot, ...options }) =>
                store.proposeHierarchyCreate(projectId, input, {
                  ...options,
                  projectVersion: snapshot.projectVersion,
                }),
              resolveNativeProposalActor,
            ),
            nativeCoreProposal<{ target: HierarchyTarget }>(
              'core.hierarchy.delete',
              hierarchyDeleteInput,
              ({ target }, { snapshot, ...options }) =>
                store.proposeHierarchyDelete(projectId, target, {
                  ...options,
                  projectVersion: snapshot.projectVersion,
                }),
              resolveNativeProposalActor,
            ),
            nativeCoreProposal<ReorderHierarchyInput>(
              'core.hierarchy.reorder',
              hierarchyReorderInput,
              (input, { snapshot, ...options }) =>
                store.proposeHierarchyReorder(projectId, input, {
                  ...options,
                  projectVersion: snapshot.projectVersion,
                }),
              resolveNativeProposalActor,
            ),
            nativeCoreProposal<ProposeManuscriptRestoreInput>(
              'core.operation.restore',
              restoreInput,
              (input, options) => store.proposeManuscriptRestore(projectId, input, options),
              resolveNativeProposalActor,
            ),
          ];
    return [
      ...nativeProposals.map(action => ({ module: 'core' as const, action })),
      { module: 'core', action: make('core.status', emptyInput, async () => store.status(projectId)) },
      {
        module: 'core',
        action: make('core.history', emptyInput, async context => store.history(projectId, context.reader.snapshot)),
      },
      { module: 'core', action: make('core.observation', emptyInput, async () => store.observe(projectId)) },
      {
        module: 'core',
        action: make('core.tree', emptyInput, async context => store.readTreeSnapshot(projectId, context.reader.snapshot)),
      },
      {
        module: 'core',
        action: make('core.scene.context', sceneInput, async (context, input) =>
          store.readSceneSnapshot(projectId, (input as { sceneId: string }).sceneId, context.reader.snapshot),
        ),
      },
      {
        module: 'core',
        action: make('core.manuscript-snapshots', manuscriptSnapshotsInput, async (context, input) => {
          if (!store.listManuscriptSnapshots)
            throw httpFailure(503, 'SNAPSHOT_HISTORY_UNAVAILABLE', 'Manuscript snapshot history is not available in this Core version');
          const parsed = input as { manuscriptId: string; sceneId?: string };
          return store.listManuscriptSnapshots(projectId, parsed.manuscriptId, parsed.sceneId, context.reader.snapshot);
        }),
      },
      {
        module: 'core',
        action: make('core.manuscript-snapshot', manuscriptSnapshotInput, async (context, input) => {
          if (!store.readManuscriptSnapshot)
            throw httpFailure(503, 'SNAPSHOT_HISTORY_UNAVAILABLE', 'Manuscript snapshot history is not available in this Core version');
          const parsed = input as { manuscriptId: string; snapshotId: string };
          const result = await store.readManuscriptSnapshot(
            projectId,
            parsed.snapshotId,
            parsed.manuscriptId,
            undefined,
            context.reader.snapshot,
          );
          if (!result)
            throw httpFailure(404, 'MANUSCRIPT_SNAPSHOT_NOT_FOUND', 'Manuscript snapshot is not reachable from the selected commit');
          return result;
        }),
      },
      {
        module: 'core',
        action: make('core.proposals.list', proposalPageInput, async (_context, input) => {
          if (!store.listProposals)
            throw httpFailure(503, 'PROPOSAL_STATUS_UNAVAILABLE', 'Proposal review is not available in this Core version');
          const { offset, limit } = input as { offset: number; limit: number };
          const visible = (await store.listProposals(projectId)).filter(status => isVisibleProposal(status, canReviewPrivateChangeSets));
          return { proposals: visible.slice(offset, offset + limit), total: visible.length };
        }),
      },
      {
        module: 'core',
        action: make('core.proposals.get', proposalInput, async (_context, input) => {
          if (!store.getProposal)
            throw httpFailure(503, 'PROPOSAL_STATUS_UNAVAILABLE', 'Proposal review is not available in this Core version');
          const status = await store.getProposal(projectId, (input as { proposalId: string }).proposalId);
          if (!status || !isVisibleProposal(status, canReviewPrivateChangeSets))
            throw httpFailure(404, 'PROPOSAL_NOT_FOUND', 'Proposal not found');
          return { proposal: status };
        }),
      },
      {
        module: 'core',
        action: {
          id: 'core.document.resolve',
          effect: 'read',
          outputSchema: jsonSchema,
          inputSchema: {
            parse(value: unknown) {
              if (isRecord(value) && value.path === undefined && typeof value.documentId === 'string') {
                if (!isPostgresRevisionId(value.documentId)) throw new Error('A canonical document identifier is required');
                return { documentId: value.documentId };
              }
              if (!isRecord(value) || typeof value.path !== 'string' || value.documentId !== undefined)
                throw new Error('Either a document path or a document identifier is required');
              assertProjectPath(value.path);
              return { path: value.path };
            },
          },
          async invoke(input, context) {
            const isWithheld = (path: string) =>
              isModulePreservationArchivePath(path) || (!canReviewPrivateChangeSets && isPrivatePublishingPath(path));
            const { path, documentId } = input as { path: string; documentId?: string };
            if (documentId !== undefined) {
              const result = await store.resolveSnapshotDocumentPath(projectId, documentId, context.reader.snapshot);
              return {
                ok: true,
                snapshot: result.snapshot,
                data: { path: result.path === null || isWithheld(result.path) ? null : result.path },
              };
            }
            if (isWithheld(path)) {
              return { ok: true, snapshot: context.reader.snapshot, data: { documentId: null, document: null } };
            }
            if (!store.resolveSnapshotDocument)
              return {
                ok: false,
                snapshot: context.reader.snapshot,
                error: { code: 'DOCUMENT_NAVIGATION_UNAVAILABLE', message: 'Document navigation is unavailable', retryable: false },
              };
            const result = await store.resolveSnapshotDocument(projectId, path, context.reader.snapshot);
            const document = result.documentId === null ? await context.reader.read(path) : undefined;
            return {
              ok: true,
              snapshot: result.snapshot,
              data: {
                documentId: result.documentId,
                ...(document !== undefined
                  ? { document: document ? { path, content: document.content, revision: document.revision } : null }
                  : {}),
              },
            };
          },
        },
      },
      {
        module: 'core',
        action: make('core.search', searchInput, async (context, input) => {
          const parsed = input as { query: string; limit: number };
          return search(context.reader, parsed.query, parsed.limit);
        }),
      },
      {
        module: 'core',
        action: make('core.writing-stats', emptyInput, async context => {
          if (!store.writingStatsSnapshot)
            throw httpFailure(503, 'WRITING_STATS_UNAVAILABLE', 'Snapshot writing statistics are not available in this Core version');
          const result = await store.writingStatsSnapshot(projectId, context.reader.snapshot);
          return result.stats;
        }),
      },
      {
        module: 'core',
        action: make('core.projects.list', emptyInput, async () => {
          // An assigned client sees every assignment; an unrestricted caller keeps the bounded first page.
          let page = await access.listVisibleProjectsPage(200, undefined, allowedProjectIds);
          const projects = [...page.projects];
          while (allowedProjectIds && page.nextCursor) {
            page = await access.listVisibleProjectsPage(200, page.nextCursor, allowedProjectIds);
            projects.push(...page.projects);
          }
          return { projects };
        }),
      },
      ...createNativeKnowledgeActions({
        persistence: persistence,
        projectId: projectId as ProjectId,
        actorId: actorId as ActorId,
        origin: source === 'mcp' ? 'external-agent' : 'author',
        canReviewPrivateChangeSets,
        authorizeProposal:
          authorizeProposal ??
          (async () => {
            throw httpFailure(
              403,
              'WRITE_PERMISSION_REQUIRED',
              'Current authenticated write permission is required to propose native changes',
            );
          }),
      }).map(action => ({ module: 'core' as const, action })),
    ];
  };
}
