import type { ChangeProposal, EffectClass, ModuleAction, ModuleActionContext, SnapshotId, ValueSchema } from '@codexia/contracts';
import {
  assertProjectPath,
  isModulePreservationArchivePath,
  isPrivatePublishingPath,
  NATIVE_CHANGE_SET_LIMITS,
  snapshotKey,
} from '@codexia/contracts';
import { VOCABULARY_EXPRESSION_MAX_LENGTH, vocabularyExpression, vocabularyMemo, vocabularyRating } from '@codexia/contracts/vocabulary';
import type {
  CoauthorGrant,
  CoreStore,
  CreateHierarchyInput,
  HierarchyTarget,
  NoteChangeInput,
  ProposeManuscriptRestoreInput,
  ProposeManuscriptSaveInput,
  ReorderHierarchyInput,
  SaveVocabularyInput,
  UpdateHierarchyInput,
} from '@codexia/core';
import { LITERAL_SEARCH_QUERY_MAX_LENGTH } from '@codexia/core';
import { declaredInput } from '@codexia/module-runtime/module-actions';
import type { ActorId, ChangeSetResult, Persistence, ProjectId } from '@codexia/persistence-contracts';
import { z } from 'zod/v4';
import { createNativeKnowledgeActions } from '../native-knowledge-actions.js';
import { actionFailure } from './action-result.js';
import { invokeNativeChange } from './coauthor-action.js';
import type { AdmittedRequest, WithCoauthorGrant } from './handler-context.js';
import { httpFailure, isPostgresRevisionId, MAX_SNAPSHOT_BYTES } from './http-support.js';
import type { ProjectAccess } from './project-access.js';
import { discloseProposalStatus, type ReceiptReader } from './receipt-read.js';
import { isVisibleProposal } from './request-input.js';
import { reviewCursorSchema, reviewReferenceDetail, reviewReferencePage } from './review-read.js';

const emptyObject = declaredInput(z.strictObject({}, { error: 'This action accepts an empty object' }));
// Core actions may be invoked without any input at all.
const emptyInput: ValueSchema = { parse: value => emptyObject.parse(value ?? {}), toJSONSchema: emptyObject.toJSONSchema };

const boundedId = (message: string, max: number) => z.string({ error: message }).min(1, message).max(max, message);
// Documents and revisions share the UUID form; only the description tells a caller which one to send.
const canonicalUuid = (message: string) => z.string({ error: message }).refine(isPostgresRevisionId, message);
const documentUuid = (message: string) => canonicalUuid(message).describe('Canonical PostgreSQL document ID');
const revisionId = (message: string) => canonicalUuid(message).describe('Canonical PostgreSQL revision ID');
const proposalInput = declaredInput(z.object({ proposalId: boundedId('proposalId is required', 128) }));
const historicalVersion = z.int().positive().optional().describe('Project version returned by the first read; repeat it for continuation');
const manuscriptRange = {
  fromUtf16: z.int().min(0).optional().describe('Absolute UTF-16 offset in saved Markdown, inclusive'),
  toUtf16: z.int().min(0).optional().describe('Absolute UTF-16 offset in saved Markdown, exclusive; omitted means end of revision'),
};
const sceneInput = declaredInput(
  z
    .strictObject({ sceneId: boundedId('sceneId is required', 256), projectVersion: historicalVersion, ...manuscriptRange })
    .refine(
      input => !input.fromUtf16 || input.projectVersion !== undefined,
      'Range continuation requires projectVersion from the first read',
    ),
);
const manuscriptMessage = 'manuscriptId and an optional sceneId are required';
// History resolves by sceneId when given: a manuscript ID from scene context is not a document ID.
const manuscriptTarget = (message: string) => ({
  manuscriptId: boundedId(message, 256).describe('Manuscript ID from scene context, or a canonical PostgreSQL document ID'),
  sceneId: boundedId(message, 256)
    .optional()
    .describe('Scene ID; required when manuscriptId is a scene context manuscript ID, as returned by the snapshot list'),
});
const manuscriptSnapshotsInput = declaredInput(
  z
    .strictObject({
      ...manuscriptTarget(manuscriptMessage),
      projectVersion: historicalVersion,
      limit: z.int().min(1).max(100).optional(),
      before: revisionId('History cursor must be a revision UUID').optional(),
    })
    .refine(
      input => !input.before || input.projectVersion !== undefined,
      'History continuation requires projectVersion from the first read',
    ),
);
const snapshotMessage = 'manuscriptId and a canonical PostgreSQL revision ID are required';
const manuscriptSnapshotInput = declaredInput(
  z.strictObject({
    ...manuscriptTarget(snapshotMessage),
    snapshotId: revisionId(snapshotMessage),
    projectVersion: historicalVersion,
    ...manuscriptRange,
  }),
);
const readSnapshot = (current: SnapshotId, projectVersion: number | undefined, pinnedRead: boolean): SnapshotId => {
  if (pinnedRead && projectVersion !== undefined && projectVersion !== current.projectVersion)
    throw httpFailure(409, 'SNAPSHOT_SCOPE_MISMATCH', 'Action projectVersion does not match the selected snapshot');
  return projectVersion === undefined ? current : { projectId: current.projectId, projectVersion };
};
const queryMessage = `query must contain 1 to ${LITERAL_SEARCH_QUERY_MAX_LENGTH} characters`;
const limitMessage = 'limit must be an integer from 1 to 100';
const proposalPage = declaredInput(z.strictObject({ offset: z.int().min(0).default(0), limit: z.int().min(1).max(1000).default(1000) }));
const proposalPageInput: ValueSchema = { parse: value => proposalPage.parse(value ?? {}), toJSONSchema: proposalPage.toJSONSchema };
const reviewPageInput = declaredInput(
  z.strictObject({ limit: z.int().min(1).max(100).default(50), cursor: reviewCursorSchema.optional() }),
);
const reviewDetailInput = declaredInput(
  z.strictObject({ id: boundedId('Review ID is required', 256), authority: z.enum(['core-proposal', 'native-change-set']).optional() }),
);
const searchInput = declaredInput(
  z.object({
    query: z
      .string({ error: queryMessage })
      .max(LITERAL_SEARCH_QUERY_MAX_LENGTH, queryMessage)
      .refine(query => query.trim() !== '', queryMessage),
    limit: z.int({ error: limitMessage }).min(1, limitMessage).max(100, limitMessage).default(20),
    target: z
      .enum(['manuscript'])
      .optional()
      .describe('Search only volume, chapter and scene bodies, so titles and notes take no result places'),
  }),
);

/** Native proposals name their retry key and never accept a caller-chosen proposal ID. */
function nativeCommand<T extends z.ZodObject>(schema: T, message: string, rejected: readonly string[] = ['proposalId']) {
  return schema.loose().refine(value => rejected.every(key => !(key in value)), message);
}
const idempotencyKey = (message: string) =>
  z
    .string({ error: message })
    .max(200, message)
    .refine(key => key.trim() !== '', message);

const createMessage = 'kind, id, and title are required for hierarchy creation';
const createKey = 'A native hierarchy creation requires an idempotencyKey of 1 to 200 characters';
const created = {
  id: z.string({ error: createMessage }),
  title: z.string({ error: createMessage }),
  idempotencyKey: idempotencyKey(createKey),
};
const volumeId = z.string({ error: 'volumeId is required for chapter or scene creation' });
const hierarchyCreateInput = declaredInput(
  z.discriminatedUnion(
    'kind',
    [
      nativeCommand(z.object({ kind: z.literal('volume'), ...created }), createKey, ['proposalId', 'scenes']).transform(
        ({ kind, id, title, idempotencyKey }) => ({
          kind,
          id,
          title,
          idempotencyKey,
        }),
      ),
      nativeCommand(
        z.object({
          kind: z.literal('chapter'),
          ...created,
          volumeId,
          scenes: z
            .array(z.strictObject({ id: created.id, title: created.title, manuscriptBody: z.string() }))
            .max(NATIVE_CHANGE_SET_LIMITS.operations - 1)
            .optional(),
        }),
        createKey,
      ).transform(({ kind, id, title, volumeId, scenes, idempotencyKey }) => ({
        kind,
        id,
        title,
        volumeId,
        ...(scenes === undefined ? {} : { scenes }),
        idempotencyKey,
      })),
      nativeCommand(
        z.object({
          kind: z.literal('scene'),
          ...created,
          volumeId,
          chapterId: z.string({ error: 'chapterId and an optional string manuscriptBody are required for scene creation' }),
          manuscriptBody: z.string({ error: 'chapterId and an optional string manuscriptBody are required for scene creation' }).optional(),
        }),
        createKey,
        ['proposalId', 'scenes'],
      ).transform(({ kind, id, title, volumeId, chapterId, manuscriptBody, idempotencyKey }) => ({
        kind,
        id,
        title,
        volumeId,
        chapterId,
        ...(manuscriptBody === undefined ? {} : { manuscriptBody }),
        idempotencyKey,
      })),
    ],
    { error: createMessage },
  ),
);

const targetMessage = 'A volume, chapter, or scene target is required';
const deleteKey = 'A native hierarchy deletion requires an idempotencyKey of 1 to 200 characters';
const targetId = z.string({ error: targetMessage });
const targetVolumeId = z.string({ error: 'volumeId is required for a chapter or scene target' });
const hierarchyTargetInput = z.discriminatedUnion(
  'kind',
  [
    z.object({ kind: z.literal('volume'), id: targetId }),
    z.object({ kind: z.literal('chapter'), id: targetId, volumeId: targetVolumeId }),
    z.object({
      kind: z.literal('scene'),
      id: targetId,
      volumeId: targetVolumeId,
      chapterId: z.string({ error: 'chapterId is required for a scene target' }),
    }),
  ],
  { error: targetMessage },
);
const hierarchyDeleteInput = declaredInput(
  nativeCommand(
    z.object({
      target: hierarchyTargetInput,
      idempotencyKey: idempotencyKey(deleteKey),
    }),
    deleteKey,
  ).transform(({ target, idempotencyKey }) => ({ target, idempotencyKey })),
);

const reorderMessage = 'kind and an ordered sibling ID list are required for hierarchy reorder';
const reorderKey = 'A native hierarchy reorder requires an idempotencyKey of 1 to 200 characters';
const reordered = {
  orderedIds: z.array(z.string({ error: reorderMessage }), { error: reorderMessage }),
  idempotencyKey: idempotencyKey(reorderKey),
};
const reorderVolumeId = z.string({ error: 'volumeId is required for chapter or scene reorder' });
const hierarchyReorderInput = declaredInput(
  z.discriminatedUnion(
    'kind',
    [
      nativeCommand(z.object({ kind: z.literal('volume'), ...reordered }), reorderKey).transform(
        ({ kind, orderedIds, idempotencyKey }) => ({ kind, orderedIds, idempotencyKey }),
      ),
      nativeCommand(z.object({ kind: z.literal('chapter'), volumeId: reorderVolumeId, ...reordered }), reorderKey).transform(
        ({ kind, volumeId, orderedIds, idempotencyKey }) => ({ kind, volumeId, orderedIds, idempotencyKey }),
      ),
      nativeCommand(
        z.object({
          kind: z.literal('scene'),
          volumeId: reorderVolumeId,
          chapterId: z.string({ error: 'chapterId is required for scene reorder' }),
          ...reordered,
        }),
        reorderKey,
      ).transform(({ kind, volumeId, chapterId, orderedIds, idempotencyKey }) => ({
        kind,
        volumeId,
        chapterId,
        orderedIds,
        idempotencyKey,
      })),
    ],
    { error: reorderMessage },
  ),
);

const updateKey = 'A native hierarchy update requires a projectVersion, target and idempotencyKey';
const hierarchyUpdateInput = declaredInput(
  nativeCommand(
    z.object({
      target: hierarchyTargetInput,
      projectVersion: z.int().min(1).describe('The project version from the latest hierarchy read'),
      title: z.string().optional(),
      parent: z.object({ volumeId: targetVolumeId, chapterId: z.string().optional() }).optional(),
      position: z
        .int()
        .min(1)
        .optional()
        .describe('One-based position among destination siblings of the same hierarchy kind (get_volume_tree)'),
      idempotencyKey: idempotencyKey(updateKey),
    }),
    updateKey,
  ).transform(({ target, projectVersion, title, parent, position, idempotencyKey }) => ({
    target,
    projectVersion,
    idempotencyKey,
    ...(title === undefined ? {} : { title }),
    ...(parent === undefined ? {} : { parent }),
    ...(position === undefined ? {} : { position }),
  })),
);

const noteMessage = 'A note change requires a projectVersion, idempotencyKey and canonical document IDs';
const noteCommon = { projectVersion: z.int().min(1), idempotencyKey: idempotencyKey(noteMessage) };
const noteId = documentUuid(noteMessage);
const noteChangeInput = declaredInput(
  z.discriminatedUnion('operation', [
    z.strictObject({ operation: z.literal('create'), ...noteCommon, parentId: noteId.nullable(), title: z.string(), markdown: z.string() }),
    z.strictObject({
      operation: z.literal('update'),
      ...noteCommon,
      documentId: noteId,
      parentId: noteId.nullable().optional(),
      title: z.string().optional(),
      position: z.int().min(1).optional().describe('One-based position among all destination sibling documents'),
    }),
    z.strictObject({ operation: z.literal('delete'), ...noteCommon, documentId: noteId }),
  ]),
);
const restoreMessage = 'documentId, baseRevisionId and sourceRevisionId must be canonical PostgreSQL IDs';
const restoreKey = 'A native restore requires an idempotencyKey of 1 to 200 characters and canonical revision fields';
const restoreInput = declaredInput(
  nativeCommand(
    z.object({
      documentId: documentUuid(restoreMessage),
      baseRevisionId: revisionId(restoreMessage),
      sourceRevisionId: revisionId(restoreMessage),
      idempotencyKey: idempotencyKey(restoreKey),
    }),
    restoreKey,
    ['proposalId', 'sceneId', 'snapshotId'],
  ).transform(({ documentId, baseRevisionId, sourceRevisionId, idempotencyKey }) => ({
    documentId,
    baseRevisionId,
    sourceRevisionId,
    idempotencyKey,
  })),
);

const saveMessage = 'A native save requires canonical documentId, baseRevisionId, sorted UTF-16 text changes and idempotencyKey';
const saveInput = declaredInput(
  z.strictObject({
    documentId: documentUuid(saveMessage),
    baseRevisionId: revisionId(saveMessage),
    changes: z
      .array(
        z.strictObject({
          fromUtf16: z.int().min(0),
          toUtf16: z.int().min(0),
          insert: z.string(),
        }),
      )
      .describe('Sorted, non-overlapping edits against the exact raw Markdown of the base revision'),
    idempotencyKey: idempotencyKey(saveMessage),
  }),
);

const vocabularyKey = 'A vocabulary change requires an idempotencyKey of 1 to 200 characters';
const vocabularySaveMessage = 'A vocabulary entry requires an expression and, for a source, its stored range and exact quote';
const vocabularySaveInput = declaredInput(
  z.strictObject({
    expression: vocabularyExpression,
    rating: vocabularyRating.optional().describe('Author preference; independent of whether the manuscript uses the expression'),
    memo: vocabularyMemo.optional(),
    source: z
      .strictObject({
        documentId: documentUuid(vocabularySaveMessage),
        revisionId: revisionId(vocabularySaveMessage).optional().describe('Fail if the document moved past this Revision'),
        fromUtf16: z.int().min(0),
        toUtf16: z.int().min(1),
        quote: z
          .string()
          .min(1)
          .max(VOCABULARY_EXPRESSION_MAX_LENGTH)
          .describe('Exact raw Markdown of the half-open UTF-16 range in the saved manuscript'),
      })
      .optional()
      .describe('Omit for an expression without a source'),
    idempotencyKey: idempotencyKey(vocabularyKey),
  }),
);
const vocabularyRemoveInput = declaredInput(
  z.strictObject({ entryId: canonicalUuid('A vocabulary entry ID is required'), idempotencyKey: idempotencyKey(vocabularyKey) }),
);
const vocabularyPage = declaredInput(
  z.strictObject({
    offset: z.int().min(0).default(0),
    limit: z.int().min(1).max(100).default(100),
    ratedOnly: z.boolean().optional().describe('Include only author-rated expressions'),
    preferredDocumentIds: z
      .array(documentUuid('A canonical document identifier is required'))
      .max(3)
      .optional()
      .describe('Prefer entries sourced from these documents in the work'),
  }),
);
const vocabularyPageInput: ValueSchema = {
  parse: value => vocabularyPage.parse(value ?? {}),
  toJSONSchema: vocabularyPage.toJSONSchema,
};

const documentMessage = 'Either a document path or a document identifier is required';
// A union, so the published schema states that exactly one of the two identifiers is accepted.
const documentResolveInput = declaredInput(
  z.union(
    [
      z.object({ path: z.string({ error: documentMessage }), documentId: z.never().optional() }).transform(({ path }) => {
        assertProjectPath(path);
        return { path: path as string };
      }),
      z
        .object({ documentId: documentUuid('A canonical document identifier is required'), path: z.never().optional() })
        .transform(({ documentId }) => ({ documentId })),
    ],
    { error: documentMessage },
  ),
);

export type CoreActionBuilder = (
  projectId: string,
  source: ChangeProposal['source'],
  actorId: string,
  authorizeProposal?: () => Promise<void>,
  allowedProjectIds?: readonly string[],
  resolveNativeProposalActor?: () => Promise<string>,
  canReviewPrivateChangeSets?: boolean,
  withCoauthorGrant?: WithCoauthorGrant,
  receiptReader?: ReceiptReader,
  /** The caller named the snapshot to read, rather than taking the current one. */
  pinnedRead?: boolean,
  requireCurrentMcpAssignment?: AdmittedRequest['requireCurrentMcpAssignment'],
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
    withCoauthorGrant?: WithCoauthorGrant,
    receiptReader?: ReceiptReader,
    pinnedRead = false,
    requireCurrentMcpAssignment?: AdmittedRequest['requireCurrentMcpAssignment'],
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
    const search = async (reader: Awaited<ReturnType<CoreStore['reader']>>, term: string, limit: number, target?: 'manuscript') => {
      if (!store.searchSnapshot) throw httpFailure(503, 'SEARCH_UNAVAILABLE', 'Snapshot search is not available in this Core version');
      const result = await store.searchSnapshot(projectId, term, limit, reader.snapshot, target);
      return { query: term, results: result.results };
    };
    const make = (
      id: string,
      inputSchema: ValueSchema,
      read: (context: ModuleActionContext, input: unknown) => Promise<unknown>,
      /**
       * 'snapshot' reads only the reader's snapshot, so a named older one stays readable after later saves. 'record'
       * reads the current state of one named record, so a caller can read back what its own request just applied.
       */
      source: 'current' | 'snapshot' | 'record' = 'current',
    ): ModuleAction => ({
      id,
      effect: 'read',
      inputSchema,
      outputSchema: jsonSchema,
      async invoke(input, context) {
        try {
          const retained = source === 'record' || (pinnedRead && source === 'snapshot');
          const moved = async () =>
            !retained && snapshotKey((await store.observe(projectId)).snapshot) !== snapshotKey(context.reader.snapshot);
          const movedBefore = await moved();
          if (context.signal.aborted)
            return {
              ok: false,
              snapshot: context.reader.snapshot,
              error: { code: 'action_cancelled', message: 'Action was cancelled', retryable: false },
            };
          if (movedBefore) {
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
          if (await moved()) {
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
          coauthor?: CoauthorGrant;
        },
      ) => Promise<ChangeSetResult>,
      resolveActor: () => Promise<string>,
      classify: (input: Input) => readonly EffectClass[],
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
          const options = {
            snapshot,
            actorId,
            idempotencyKey,
            origin: source === 'mcp' ? ('external-agent' as const) : ('author' as const),
          };
          const result = await invokeNativeChange(
            options,
            source === 'mcp' ? withCoauthorGrant : undefined,
            classify(command as Input),
            checkCancelled,
            selected => propose(command as Input, selected),
          );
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
              input =>
                (input.kind === 'scene' && input.manuscriptBody) ||
                (input.kind === 'chapter' && input.scenes?.some(scene => scene.manuscriptBody))
                  ? ['structure', 'manuscript']
                  : ['structure'],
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
              () => ['structure', 'manuscript'],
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
              () => ['structure'],
            ),
            nativeCoreProposal<UpdateHierarchyInput & { projectVersion: number }>(
              'core.hierarchy.update',
              hierarchyUpdateInput,
              ({ projectVersion, ...input }, { snapshot: _snapshot, ...options }) =>
                store.proposeHierarchyUpdate(projectId, input, { ...options, projectVersion }),
              resolveNativeProposalActor,
              () => ['structure'],
            ),
            nativeCoreProposal<NoteChangeInput & { projectVersion: number }>(
              'core.note.change',
              noteChangeInput,
              ({ projectVersion, ...input }, { snapshot: _snapshot, ...options }) =>
                store.proposeNoteChange(projectId, input, { ...options, projectVersion }),
              resolveNativeProposalActor,
              input =>
                input.operation === 'delete' || (input.operation === 'create' && input.markdown)
                  ? ['structure', 'manuscript']
                  : ['structure'],
            ),
            nativeCoreProposal<ProposeManuscriptRestoreInput>(
              'core.operation.restore',
              restoreInput,
              (input, options) => store.proposeManuscriptRestore(projectId, input, options),
              resolveNativeProposalActor,
              () => ['manuscript'],
            ),
            nativeCoreProposal<ProposeManuscriptSaveInput>(
              'core.operation.save',
              saveInput,
              (input, options) => store.proposeManuscriptSave(projectId, input, options),
              resolveNativeProposalActor,
              () => ['manuscript'],
            ),
            nativeCoreProposal<SaveVocabularyInput>(
              'core.vocabulary.save',
              vocabularySaveInput,
              (entry, options) => store.proposeVocabularyChange(projectId, { operation: 'save', entry }, options),
              resolveNativeProposalActor,
              () => ['metadata'],
            ),
            nativeCoreProposal<{ entryId: string }>(
              'core.vocabulary.remove',
              vocabularyRemoveInput,
              ({ entryId }, options) => store.proposeVocabularyChange(projectId, { operation: 'remove', entryId }, options),
              resolveNativeProposalActor,
              () => ['metadata'],
            ),
          ];
    return [
      ...nativeProposals.map(action => ({ module: 'core' as const, action })),
      {
        module: 'core',
        action: make(
          'core.documents',
          emptyInput,
          async context => store.readDocumentsSnapshot(projectId, context.reader.snapshot),
          'snapshot',
        ),
      },
      {
        module: 'core',
        action: make('core.vocabulary.list', vocabularyPageInput, async (_context, input) =>
          store.listVocabulary(projectId, input as ReturnType<typeof vocabularyPage.parse>),
        ),
      },
      { module: 'core', action: make('core.status', emptyInput, async () => store.status(projectId)) },
      {
        module: 'core',
        action: make('core.history', emptyInput, async context => store.history(projectId, context.reader.snapshot), 'snapshot'),
      },
      { module: 'core', action: make('core.observation', emptyInput, async () => store.observe(projectId)) },
      {
        module: 'core',
        action: make('core.tree', emptyInput, async context => store.readTreeSnapshot(projectId, context.reader.snapshot), 'snapshot'),
      },
      {
        module: 'core',
        action: make(
          'core.scene.context',
          sceneInput,
          async (context, input) => {
            const parsed = input as { sceneId: string; projectVersion?: number; fromUtf16?: number; toUtf16?: number };
            return store.readSceneSnapshot(
              projectId,
              parsed.sceneId,
              readSnapshot(context.reader.snapshot, parsed.projectVersion, pinnedRead),
              parsed,
            );
          },
          'snapshot',
        ),
      },
      {
        module: 'core',
        action: make(
          'core.manuscript-snapshots',
          manuscriptSnapshotsInput,
          async (context, input) => {
            if (!store.listManuscriptSnapshots)
              throw httpFailure(503, 'SNAPSHOT_HISTORY_UNAVAILABLE', 'Manuscript snapshot history is not available in this Core version');
            const parsed = input as { manuscriptId: string; sceneId?: string; projectVersion?: number; limit?: number; before?: string };
            return store.listManuscriptSnapshots(
              projectId,
              parsed.manuscriptId,
              parsed.sceneId,
              readSnapshot(context.reader.snapshot, parsed.projectVersion, pinnedRead),
              parsed,
            );
          },
          'snapshot',
        ),
      },
      {
        module: 'core',
        action: make(
          'core.manuscript-snapshot',
          manuscriptSnapshotInput,
          async (context, input) => {
            if (!store.readManuscriptSnapshot)
              throw httpFailure(503, 'SNAPSHOT_HISTORY_UNAVAILABLE', 'Manuscript snapshot history is not available in this Core version');
            const parsed = input as {
              manuscriptId: string;
              sceneId?: string;
              snapshotId: string;
              projectVersion?: number;
              fromUtf16?: number;
              toUtf16?: number;
            };
            const result = await store.readManuscriptSnapshot(
              projectId,
              parsed.snapshotId,
              parsed.manuscriptId,
              parsed.sceneId,
              readSnapshot(context.reader.snapshot, parsed.projectVersion, pinnedRead),
              parsed,
            );
            if (!result)
              throw httpFailure(404, 'MANUSCRIPT_SNAPSHOT_NOT_FOUND', 'Manuscript snapshot is not reachable from the selected commit');
            return result;
          },
          'snapshot',
        ),
      },
      {
        module: 'core',
        action: make('core.reviews.list', reviewPageInput, async (_context, raw) =>
          reviewReferencePage(
            store,
            projectId,
            raw as Parameters<typeof reviewReferencePage>[2],
            canReviewPrivateChangeSets,
            receiptReader?.authorization?.oauthTokenId ?? actorId,
            canReviewPrivateChangeSets && allowedProjectIds === undefined,
          ),
        ),
      },
      {
        module: 'core',
        action: make(
          'core.reviews.get',
          reviewDetailInput,
          async (_context, raw) =>
            reviewReferenceDetail(
              store,
              projectId,
              raw as Parameters<typeof reviewReferenceDetail>[2],
              canReviewPrivateChangeSets,
              canReviewPrivateChangeSets && allowedProjectIds === undefined,
              receiptReader,
            ),
          'record',
        ),
      },
      {
        module: 'core',
        action: make('core.proposals.list', proposalPageInput, async (_context, input) => {
          if (!store.listProposals)
            throw httpFailure(503, 'PROPOSAL_STATUS_UNAVAILABLE', 'Proposal review is not available in this Core version');
          const { offset, limit } = input as { offset: number; limit: number };
          const visible = (await store.listProposals(projectId)).filter(status => isVisibleProposal(status, canReviewPrivateChangeSets));
          return {
            proposals: visible
              .slice(offset, offset + limit)
              .map(status => discloseProposalStatus(status, canReviewPrivateChangeSets && allowedProjectIds === undefined, receiptReader)),
            total: visible.length,
          };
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
          return { proposal: discloseProposalStatus(status, canReviewPrivateChangeSets && allowedProjectIds === undefined, receiptReader) };
        }),
      },
      {
        module: 'core',
        action: {
          id: 'core.document.resolve',
          effect: 'read',
          outputSchema: jsonSchema,
          inputSchema: documentResolveInput,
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
        action: make(
          'core.search',
          searchInput,
          async (context, input) => {
            const parsed = input as { query: string; limit: number; target?: 'manuscript' };
            return search(context.reader, parsed.query, parsed.limit, parsed.target);
          },
          'snapshot',
        ),
      },
      {
        module: 'core',
        action: make(
          'core.writing-stats',
          emptyInput,
          async context => {
            if (!store.writingStatsSnapshot)
              throw httpFailure(503, 'WRITING_STATS_UNAVAILABLE', 'Snapshot writing statistics are not available in this Core version');
            const result = await store.writingStatsSnapshot(projectId, context.reader.snapshot);
            return result.stats;
          },
          'snapshot',
        ),
      },
      {
        module: 'core',
        action: make('core.projects.list', emptyInput, async () => {
          // An assigned client sees every assignment; an unrestricted caller keeps the bounded first page.
          if (allowedProjectIds) await requireCurrentMcpAssignment?.(allowedProjectIds);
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
        receiptReader,
        ...(source === 'mcp' && withCoauthorGrant ? { withCoauthorGrant } : {}),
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
