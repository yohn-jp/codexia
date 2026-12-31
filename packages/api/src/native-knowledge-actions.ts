import type { ActionResult, ModuleAction, ModuleActionContext, ValueSchema } from '@codexia/contracts';
import { declaredInput } from '@codexia/module-runtime/module-actions';
import type {
  ActorId,
  AssertionId,
  ChangeSetId,
  ChangeSetOperation,
  DocumentId,
  EvidenceId,
  KnowledgeNodeId,
  Persistence,
  ProjectId,
  RevisionId,
} from '@codexia/persistence-contracts';
import { readFactReviewChoices } from '@codexia/persistence-postgres';
import { z } from 'zod/v4';
import { previewNativeKnowledgeMerge, proposeNativeKnowledgeMerge } from './native-knowledge-merge-service.js';
import {
  getNativeAssertion,
  getNativeChangeSet,
  getNativeEvidenceAnchor,
  getNativeKnowledgeNode,
  listNativeChangeSets,
  listNativeEvidenceForAssertion,
  listNativeEvidenceForDocument,
  listNativeEvidenceForNode,
  listNativeKnowledgeAliases,
  listNativeKnowledgeNodes,
  listNativeKnowledgeRelations,
  NativeKnowledgeServiceError,
  proposeNativeKnowledgeChange,
  readNativeKnowledge,
} from './native-knowledge-service.js';
import { invokeNativeChange } from './server/coauthor-action.js';
import type { WithCoauthorGrant } from './server/handler-context.js';
import { canReadNativeReceipt, discloseNativeChangeSet, type ReceiptReader } from './server/receipt-read.js';

export interface NativeKnowledgeActionHost {
  persistence: Persistence;
  projectId: ProjectId;
  actorId: ActorId;
  origin: 'author' | 'external-agent';
  canReviewPrivateChangeSets?: boolean;
  receiptReader?: ReceiptReader;
  authorizeProposal: () => Promise<void>;
  withCoauthorGrant?: WithCoauthorGrant;
}

const uuid = (label: string) =>
  z
    .string({ error: `${label} must be a PostgreSQL UUID` })
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu, `${label} must be a PostgreSQL UUID`);
const positiveMessage = 'Limit or projectVersion must be a positive integer';
const positive = z.int({ error: positiveMessage }).min(1, positiveMessage);
const observedMessage = 'projectVersion must be an explicitly observed positive integer';
const observedVersion = z.int({ error: observedMessage }).min(1, observedMessage).describe('projectVersion observed before proposing');
const projectVersion = positive.optional();
const limit = positive.optional();
/** Native actions reject fields they do not declare, so a caller cannot smuggle in authority. */
const fields = <T extends z.ZodRawShape>(shape: T) =>
  declaredInput(z.strictObject(shape, { error: 'Action input contains missing or unauthorized fields' }));

const nodesListInput = fields({
  projectVersion,
  limit: z.int().min(1).max(100).optional(),
  query: z.string().max(128).optional(),
  type: z.string().max(64).optional(),
  status: z.enum(['', 'proposed', 'confirmed', 'retired']).optional(),
  cursor: z.string().max(4096).optional(),
});
const nodeGetInput = fields({ nodeId: uuid('nodeId'), projectVersion, relatedLimit: limit });
const nodeListInput = fields({ nodeId: uuid('nodeId'), projectVersion, limit });
const anchorInput = fields({ evidenceId: uuid('evidenceId'), projectVersion, historyLimit: limit });
const documentEvidenceInput = fields({
  documentId: uuid('documentId'),
  revisionId: uuid('revisionId').optional(),
  projectVersion,
  limit,
});
const assertionGetInput = fields({ assertionId: uuid('assertionId'), projectVersion, evidenceLimit: limit });
const assertionListInput = fields({ assertionId: uuid('assertionId'), projectVersion, limit });
const changeSetsListInput = fields({ limit, offset: z.int().min(0).optional() });
const changeSetGetInput = fields({ changeSetId: uuid('changeSetId') });
const knowledgeProposeInput = fields({
  projectVersion: observedVersion,
  idempotencyKey: z.string({ error: 'idempotencyKey and operations are required' }),
  operations: z
    .array(z.unknown(), { error: 'idempotencyKey and operations are required' })
    .describe('ChangeSet operations, validated against the observed Knowledge state'),
});
const mergePreviewInput = fields({ sourceId: uuid('sourceId'), targetId: uuid('targetId'), projectVersion });
const malformedMerge = 'Native Knowledge merge proposal is malformed';
const mergeProposeInput = fields({
  sourceId: uuid('sourceId'),
  targetId: uuid('targetId'),
  projectVersion: observedVersion,
  previewDigest: z.string({ error: malformedMerge }).regex(/^[0-9a-f]{64}$/u, malformedMerge),
  idempotencyKey: z.string({ error: malformedMerge }),
});
const output: ValueSchema = {
  parse(value: unknown) {
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(value);
    } catch {
      throw new Error('Native Knowledge result is not JSON serializable');
    }
    if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > 8 * 1024 * 1024)
      throw new Error('Native Knowledge result is not JSON serializable or exceeds the result limit');
    return value;
  },
};
/** Absent optional counts take the action's own default. */
const count = (value: unknown, fallback: number): number => (value as number | undefined) ?? fallback;
function selectedVersion(value: unknown, context: ModuleActionContext, projectId: string): number {
  assertProjectScope(context, projectId);
  const selected = context.reader.snapshot.projectVersion;
  if (value !== undefined && value !== selected)
    throw new NativeKnowledgeServiceError('snapshot_unavailable', 'Requested projectVersion does not match the selected Action reader');
  return selected;
}
function assertProjectScope(context: ModuleActionContext, projectId: string): void {
  if (context.projectId !== context.reader.snapshot.projectId || context.projectId !== projectId)
    throw new NativeKnowledgeServiceError('snapshot_unavailable', 'Action project does not match its selected reader');
}
function failure(context: ModuleActionContext, error: unknown): ActionResult {
  const candidate = error as { code?: unknown; message?: unknown };
  return {
    ok: false,
    snapshot: context.reader.snapshot,
    error: {
      code: typeof candidate?.code === 'string' ? candidate.code : 'native_knowledge_failed',
      message: typeof candidate?.message === 'string' ? candidate.message.slice(0, 512) : 'Native Knowledge action failed',
      retryable: false,
    },
  };
}

/** Host-owned Core catalog for native PostgreSQL Knowledge, Evidence, and ChangeSet state. */
export function createNativeKnowledgeActions(host: NativeKnowledgeActionHost): ModuleAction[] {
  const { persistence, projectId } = host;
  const canReviewPrivateChangeSets = host.origin === 'author' && host.canReviewPrivateChangeSets === true;
  const ownsReceipts = canReviewPrivateChangeSets && host.actorId === 'owner';
  const read = (
    id: string,
    schema: ValueSchema,
    execute: (value: Record<string, unknown>, context: ModuleActionContext) => Promise<unknown>,
  ): ModuleAction => ({
    id,
    effect: 'read',
    inputSchema: schema,
    outputSchema: output,
    async invoke(raw, context) {
      try {
        if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
        assertProjectScope(context, projectId);
        const value = raw as Record<string, unknown>;
        const data = await execute(value, context);
        if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
        return { ok: true, snapshot: context.reader.snapshot, data: data === undefined ? null : data };
      } catch (error) {
        return failure(context, error);
      }
    },
  });
  const version = (value: Record<string, unknown>, context: ModuleActionContext) =>
    selectedVersion(value.projectVersion, context, projectId);
  const actions: ModuleAction[] = [
    read('core.knowledge.nodes.list', nodesListInput, (v, c) =>
      listNativeKnowledgeNodes(persistence, projectId, {
        projectVersion: v.projectVersion as number | undefined,
        snapshotVersion: version(v, c),
        limit: v.limit as number | undefined,
        query: v.query as string | undefined,
        type: v.type as string | undefined,
        status: v.status as string | undefined,
        cursor: v.cursor as string | undefined,
      }),
    ),
    read('core.knowledge.node.get', nodeGetInput, (v, c) =>
      getNativeKnowledgeNode(persistence, projectId, v.nodeId as KnowledgeNodeId, version(v, c), count(v.relatedLimit, 500)),
    ),
    read('core.knowledge.aliases.list', nodeListInput, (v, c) =>
      listNativeKnowledgeAliases(persistence, projectId, v.nodeId as KnowledgeNodeId, count(v.limit, 500), version(v, c)),
    ),
    read('core.knowledge.relations.list', nodeListInput, (v, c) =>
      listNativeKnowledgeRelations(persistence, projectId, v.nodeId as KnowledgeNodeId, count(v.limit, 500), version(v, c)),
    ),
    read('core.evidence.anchor.get', anchorInput, (v, c) =>
      getNativeEvidenceAnchor(persistence, projectId, v.evidenceId as EvidenceId, version(v, c), count(v.historyLimit, 500)),
    ),
    read('core.evidence.document.list', documentEvidenceInput, (v, c) =>
      listNativeEvidenceForDocument(
        persistence,
        projectId,
        v.documentId as DocumentId,
        v.revisionId === undefined ? undefined : (v.revisionId as RevisionId),
        count(v.limit, 200),
        version(v, c),
      ),
    ),
    read('core.evidence.node.list', nodeListInput, (v, c) =>
      listNativeEvidenceForNode(persistence, projectId, v.nodeId as KnowledgeNodeId, count(v.limit, 200), version(v, c)),
    ),
    read('core.evidence.assertion.get', assertionGetInput, (v, c) =>
      getNativeAssertion(persistence, projectId, v.assertionId as AssertionId, version(v, c), count(v.evidenceLimit, 500)),
    ),
    read('core.evidence.assertion.list', assertionListInput, (v, c) =>
      listNativeEvidenceForAssertion(persistence, projectId, v.assertionId as AssertionId, version(v, c), count(v.limit, 500)),
    ),
    read('core.evidence.assertion.reviews', assertionListInput, (v, c) =>
      readNativeKnowledge(persistence, projectId, version(v, c), reader =>
        readFactReviewChoices(reader, projectId, v.assertionId as AssertionId, Math.min(500, count(v.limit, 500))),
      ),
    ),
    read('core.changesets.list', changeSetsListInput, async v => {
      const limit = Math.min(100, count(v.limit, 50));
      const offset = count(v.offset, 0);
      // One extra row tells the caller whether another page exists.
      const rows = await listNativeChangeSets(persistence, projectId, limit + 1, canReviewPrivateChangeSets, offset, ownsReceipts);
      return {
        current: true,
        changeSets: rows.slice(0, limit).map(row => discloseNativeChangeSet(row, ownsReceipts, host.receiptReader)),
        hasMore: rows.length > limit,
      };
    }),
    read('core.changeset.get', changeSetGetInput, async v => {
      const result = await getNativeChangeSet(
        persistence,
        projectId,
        v.changeSetId as ChangeSetId,
        canReviewPrivateChangeSets,
        ownsReceipts,
      );
      if (!result) return undefined;
      const changeSet = discloseNativeChangeSet(result.changeSet, ownsReceipts, host.receiptReader);
      const receipt = canReadNativeReceipt(result.changeSet, ownsReceipts, host.receiptReader) ? result.receipt : undefined;
      return { current: true, changeSet, ...(receipt ? { receipt } : {}) };
    }),
    {
      id: 'core.knowledge.propose',
      effect: 'propose',
      inputSchema: knowledgeProposeInput,
      outputSchema: output,
      async invoke(raw, context) {
        try {
          if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
          assertProjectScope(context, projectId);
          await host.authorizeProposal();
          if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
          const value = raw as Record<string, unknown>;
          const selected = value.projectVersion as number;
          if (selected > context.reader.snapshot.projectVersion)
            throw new NativeKnowledgeServiceError('snapshot_unavailable', 'Proposal source is newer than the selected Action reader');
          const result = await invokeNativeChange(
            {
              persistence,
              projectId,
              actorId: host.actorId,
              projectVersion: selected,
              idempotencyKey: value.idempotencyKey as string,
              operations: value.operations as ChangeSetOperation[],
              origin: host.origin,
            },
            host.withCoauthorGrant,
            ['metadata'],
            () => {
              if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
            },
            proposeNativeKnowledgeChange,
          );
          if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
          return { ok: true, snapshot: context.reader.snapshot, data: result };
        } catch (error) {
          return failure(context, error);
        }
      },
    },
    read('core.knowledge.merge.preview', mergePreviewInput, async (v, c) =>
      previewNativeKnowledgeMerge(persistence, projectId, v.sourceId as KnowledgeNodeId, v.targetId as KnowledgeNodeId, version(v, c)),
    ),
    {
      id: 'core.knowledge.merge.propose',
      effect: 'propose',
      inputSchema: mergeProposeInput,
      outputSchema: output,
      async invoke(raw, context) {
        try {
          if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
          assertProjectScope(context, projectId);
          await host.authorizeProposal();
          if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
          const value = raw as Record<string, unknown>;
          const sourceId = value.sourceId as KnowledgeNodeId;
          const targetId = value.targetId as KnowledgeNodeId;
          const selected = value.projectVersion as number;
          if (selected > context.reader.snapshot.projectVersion)
            throw new NativeKnowledgeServiceError('snapshot_unavailable', 'Proposal source is newer than the selected Action reader');
          const result = await invokeNativeChange(
            {
              persistence,
              projectId,
              sourceId,
              targetId,
              projectVersion: selected,
              previewDigest: value.previewDigest as string,
              actorId: host.actorId,
              origin: host.origin,
              idempotencyKey: value.idempotencyKey as string,
            },
            host.withCoauthorGrant,
            ['metadata'],
            () => {
              if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
            },
            proposeNativeKnowledgeMerge,
          );
          if (context.signal.aborted) throw Object.assign(new Error('Action was cancelled'), { code: 'action_cancelled' });
          return { ok: true, snapshot: context.reader.snapshot, data: result };
        } catch (error) {
          return failure(context, error);
        }
      },
    },
  ];
  return actions;
}
