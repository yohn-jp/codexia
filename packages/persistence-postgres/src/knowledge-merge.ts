import { createHash, randomUUID } from 'node:crypto';
import { codePointLength } from '@codexia/contracts';
import {
  type JsonObject,
  type KnowledgeAliasId,
  type KnowledgeMergeChangeCommand,
  type KnowledgeMergeResult,
  type KnowledgeNodeId,
  PersistenceError,
  type PersistenceTransaction,
  type ProjectId,
} from '@codexia/persistence-contracts';
import { isLiveKnowledgeAlias, isLiveKnowledgeRelation, mergedRelationEndpoints } from './knowledge-merge/conflicts.js';
import { planKnowledgeMerge } from './knowledge-merge/plan.js';

export { planKnowledgeMerge } from './knowledge-merge/plan.js';

/** Candidate alias for both the declared write-set and canonical executor. */
export function generatedSourceNameAlias(
  plan: Pick<Awaited<ReturnType<typeof planKnowledgeMerge>>, 'source' | 'target' | 'sourceAliases' | 'targetAliases'>,
) {
  const surface = plan.source.name;
  const normalized = surface.normalize('NFKC').toLocaleLowerCase('ja');
  if (
    // NFKC can expand a name past the alias limit, which the work archive cannot export.
    codePointLength(normalized) > 512 ||
    surface === plan.target.name ||
    plan.targetAliases.some(alias => alias.normalized === normalized) ||
    plan.sourceAliases.some(alias => isLiveKnowledgeAlias(alias) && alias.normalized === normalized && (alias.scope ?? '') === '')
  )
    return null;
  return { surface, normalized };
}

export async function applyKnowledgeMerge(
  tx: PersistenceTransaction,
  projectId: ProjectId,
  requestedSourceId: KnowledgeNodeId,
  requestedTargetId: KnowledgeNodeId,
  expectedProjectVersion: number,
  previewDigest: string,
  authorId: string,
  stableIds?: {
    auditId: string;
    generatedAliasId: KnowledgeAliasId;
    plan?: JsonObject;
    proposedBy?: string;
    origin?: 'author' | 'external-agent';
  },
): Promise<KnowledgeMergeResult> {
  await tx.assertProjectVersion(projectId, expectedProjectVersion);
  const plan = await planKnowledgeMerge(tx, projectId, requestedSourceId, requestedTargetId);
  if (
    plan.previewDigest !== previewDigest ||
    plan.conflicts.length ||
    (stableIds?.plan &&
      createHash('sha256').update(canonicalMergeJson(plan)).digest('hex') !==
        createHash('sha256').update(canonicalMergeJson(stableIds.plan)).digest('hex'))
  )
    throw new PersistenceError('conflict', 'Merge preview changed or has unresolved conflicts');
  const { source, target } = plan;
  const sourceId = source.id;
  const targetId = target.id;
  const auditId = stableIds?.auditId ?? randomUUID();
  await tx.saveModuleRecord({
    projectId,
    moduleId: 'core.knowledge-merge',
    key: auditId,
    value: JSON.parse(
      JSON.stringify({
        authorId,
        sourceId,
        targetId,
        plan,
        // Direct author merges use this existing receipt as the audit authority. Native applications keep their own receipt.
        ...(!stableIds ? { auditActorId: authorId, appliedProjectVersion: plan.projectVersion + 1 } : {}),
        ...(stableIds?.proposedBy ? { proposedBy: stableIds.proposedBy, origin: stableIds.origin } : {}),
      }),
    ) as JsonObject,
    expectedVersion: null,
  });
  const attributes = { ...source.attributes, ...target.attributes };
  const updated = await tx.saveKnowledgeNode({
    projectId,
    id: targetId,
    type: target.type,
    name: target.name,
    attributes,
    status: 'confirmed',
    expectedVersion: target.version,
  });
  for (const alias of plan.sourceAliases) {
    if (isLiveKnowledgeAlias(alias)) {
      const equivalent = plan.targetAliases.find(
        other => other.normalized === alias.normalized && (other.scope ?? '') === (alias.scope ?? '') && isLiveKnowledgeAlias(other),
      );
      if (equivalent) await tx.saveKnowledgeAlias({ ...alias, status: 'retired' });
      else await tx.saveKnowledgeAlias({ ...alias, nodeId: targetId });
    }
  }
  const generatedAlias = generatedSourceNameAlias(plan);
  if (generatedAlias) {
    await tx.saveKnowledgeAlias({
      projectId,
      id: stableIds?.generatedAliasId ?? (randomUUID() as KnowledgeAliasId),
      nodeId: targetId,
      ...generatedAlias,
      scope: null,
      status: 'proposed',
    });
  }
  for (const relation of plan.sourceRelations) {
    if (isLiveKnowledgeRelation(relation)) {
      await tx.saveKnowledgeRelation({
        ...relation,
        ...mergedRelationEndpoints(relation, sourceId, targetId),
        expectedVersion: relation.version,
      });
    }
  }
  for (const mention of plan.sourceMentions) {
    if (!plan.targetMentions.some(link => link.evidenceId === mention.evidenceId))
      // The source may hold confirmed mentions of since-deleted documents; the merge only relocates them.
      await tx.saveMentionLink({ ...mention, nodeId: targetId, source: 'author-merge' }, { preserveHistory: true });
  }
  for (const assertion of plan.assertions)
    await tx.saveAssertion({
      ...assertion,
      proposition: { ...assertion.proposition, nodeId: targetId },
      expectedVersion: assertion.version,
    });
  const retired = await tx.saveKnowledgeNode({
    projectId,
    id: sourceId,
    type: source.type,
    name: source.name,
    attributes: { ...source.attributes, mergedInto: targetId, mergeAuditId: auditId },
    status: 'retired',
    expectedVersion: source.version,
  });
  return { target: updated, source: retired, auditId };
}

function canonicalMergeJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalMergeJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalMergeJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function knowledgeMergeOperation(command: KnowledgeMergeChangeCommand) {
  return { type: 'knowledge.merge' as const, command };
}
