import { narrativeChangeSetSchema } from '@codexia/contracts/narrative-change-set';
import { coreProposalIdForChangeSet, narrativeReviewState, registeredNarrativeSource } from '@codexia/contracts/narrative-reference';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import {
  actionResult,
  byteLength,
  errorResult,
  guarded,
  isRecord,
  type JsonRecord,
  MAX_TOOL_INPUT_BYTES,
  outputResult,
  projectInput,
  requireSameSnapshot,
  structuredRecord,
  ToolFailure,
} from './shared.js';

interface NarrativeChangeSetDetails {
  sourceChangeSet: JsonRecord & { id: string; projectId: string; operations: JsonRecord[] };
  sourceFingerprint: string;
  submittedAt: string;
  coreProposalId: string;
  operationMap: Record<string, string>;
  resultIds: Record<string, string>;
  resultPaths: Record<string, string[]>;
  resultRevisions: Record<string, string>;
  affectedEntities: Record<string, Array<{ id: string; revision: string }>>;
}

function requiredEntry<T>(record: Record<string, T>, key: string): T {
  const found = record[key];
  if (found === undefined) throw new ToolFailure('INVALID_RESPONSE', 'Core proposal does not preserve the source operation map');
  return found;
}

function stringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

function sourceChangeSetDetails(value: unknown): NarrativeChangeSetDetails | undefined {
  if (!isRecord(value) || !isRecord(value.proposal) || !Array.isArray(value.proposal.evidence)) return undefined;
  const identity = value.proposal.evidence.find(item => isRecord(item) && item.kind === 'source.narrative-change-set.v1');
  if (!identity) return undefined;
  if (!isRecord(identity) || !isRecord(identity.details)) {
    throw new ToolFailure('INVALID_RESPONSE', 'Story proposal source ChangeSet evidence is invalid');
  }
  const details = identity.details;
  const changeSet = details.sourceChangeSet;
  if (
    !isRecord(changeSet) ||
    typeof changeSet.id !== 'string' ||
    typeof changeSet.projectId !== 'string' ||
    !Array.isArray(changeSet.operations) ||
    !changeSet.operations.every(isRecord) ||
    typeof details.sourceFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(details.sourceFingerprint) ||
    typeof details.submittedAt !== 'string' ||
    Number.isNaN(Date.parse(details.submittedAt)) ||
    typeof details.coreProposalId !== 'string' ||
    !stringRecord(details.operationMap) ||
    !stringRecord(details.resultIds) ||
    !isRecord(details.resultPaths) ||
    !isRecord(details.resultRevisions) ||
    !isRecord(details.affectedEntities)
  ) {
    throw new ToolFailure('INVALID_RESPONSE', 'Story proposal source ChangeSet evidence is invalid');
  }
  const resultPaths = details.resultPaths as Record<string, unknown>;
  for (const operation of changeSet.operations) {
    const operationPaths = resultPaths[operation.id as string];
    if (
      typeof operation.id !== 'string' ||
      typeof operation.kind !== 'string' ||
      typeof details.operationMap[operation.id] !== 'string' ||
      typeof details.resultIds[operation.id] !== 'string' ||
      typeof details.resultRevisions[operation.id] !== 'string' ||
      !Array.isArray(operationPaths) ||
      !operationPaths.every((path: unknown) => typeof path === 'string')
    ) {
      throw new ToolFailure('INVALID_RESPONSE', 'Story proposal source operation identity is incomplete');
    }
  }
  return details as unknown as NarrativeChangeSetDetails;
}

function changeSetRecordFromProposalStatus(value: unknown): Record<string, unknown> | undefined {
  const details = sourceChangeSetDetails(value);
  if (!details) return undefined;
  if (!isRecord(value) || !isRecord(value.proposal)) {
    throw new ToolFailure('INVALID_RESPONSE', 'Core proposal status is invalid');
  }
  const proposal = value.proposal;
  if (proposal.id !== details.coreProposalId || details.coreProposalId !== coreProposalIdForChangeSet(details.sourceChangeSet.id)) {
    throw new ToolFailure('INVALID_RESPONSE', 'Core proposal ID does not match its source ChangeSet identity');
  }
  if (!Array.isArray(proposal.operations) || !Array.isArray(value.approvedOperationIds) || !Array.isArray(value.applications)) {
    throw new ToolFailure('INVALID_RESPONSE', 'Core proposal status is missing review details');
  }

  const sourceOperations = details.sourceChangeSet.operations;
  const sourceByCoreId = new Map<string, JsonRecord>();
  const coreOperations = new Map<string, JsonRecord>();
  for (const operation of proposal.operations) {
    if (isRecord(operation) && typeof operation.id === 'string') coreOperations.set(operation.id, operation);
  }
  for (const sourceOperation of sourceOperations) {
    const sourceId = sourceOperation.id as string;
    const coreId = requiredEntry(details.operationMap, sourceId);
    const operation = coreOperations.get(coreId);
    if (!operation || !Array.isArray(operation.writes)) {
      throw new ToolFailure('INVALID_RESPONSE', 'Core proposal does not preserve the source operation map');
    }
    const writes = operation.writes as unknown[];
    const corePaths = writes.map(write => (isRecord(write) ? write.path : undefined));
    const expectedPaths = requiredEntry(details.resultPaths, sourceId);
    if (corePaths.some(path => typeof path !== 'string') || JSON.stringify(corePaths) !== JSON.stringify(expectedPaths)) {
      throw new ToolFailure('INVALID_RESPONSE', 'Story source result paths do not match the Core proposal');
    }
    sourceByCoreId.set(coreId, sourceOperation);
  }

  const approved = new Set<string>();
  for (const operationId of value.approvedOperationIds) {
    if (typeof operationId !== 'string' || !sourceByCoreId.has(operationId)) {
      throw new ToolFailure('INVALID_RESPONSE', 'Core proposal approval references an unknown source operation');
    }
    approved.add(operationId);
  }
  const applied = new Map<string, JsonRecord>();
  for (const receipt of value.applications) {
    if (
      !isRecord(receipt) ||
      typeof receipt.operationId !== 'string' ||
      !sourceByCoreId.has(receipt.operationId) ||
      !Array.isArray(receipt.revisions)
    ) {
      throw new ToolFailure('INVALID_RESPONSE', 'Core checkpoint receipt does not match the source operation map');
    }
    const operation = coreOperations.get(receipt.operationId);
    if (!operation) throw new ToolFailure('INVALID_RESPONSE', 'Core checkpoint receipt does not match the source operation map');
    const paths = receipt.revisions.map(revision => (isRecord(revision) ? revision.path : undefined));
    const writes = operation.writes as unknown[];
    const expectedPaths = writes.map(write => (isRecord(write) ? write.path : undefined));
    if (paths.some(path => typeof path !== 'string') || JSON.stringify(paths) !== JSON.stringify(expectedPaths)) {
      throw new ToolFailure('INVALID_RESPONSE', 'Core checkpoint receipt does not cover the source operation writes');
    }
    applied.set(receipt.operationId, receipt);
    approved.add(receipt.operationId);
  }

  const selectedSourceIds = sourceOperations
    .filter(operation => approved.has(requiredEntry(details.operationMap, operation.id as string)))
    .map(operation => operation.id as string);
  const approvedOperationIds = selectedSourceIds;
  const appliedIds = new Set(Array.isArray(value.appliedOperationIds) ? value.appliedOperationIds : applied.keys());
  const status = narrativeReviewState(
    sourceOperations.length,
    approvedOperationIds.length,
    sourceOperations.filter(operation => appliedIds.has(requiredEntry(details.operationMap, operation.id as string))).length,
  );
  let result: Record<string, unknown> | undefined;
  if (
    approvedOperationIds.length > 0 &&
    approvedOperationIds.every(sourceId => appliedIds.has(requiredEntry(details.operationMap, sourceId)))
  ) {
    const appliedOperations = approvedOperationIds.map(sourceId => {
      const sourceOperation = sourceOperations.find(item => item.id === sourceId);
      if (!sourceOperation) throw new ToolFailure('INVALID_RESPONSE', 'Core proposal does not preserve the source operation map');
      const affectedEntities = details.affectedEntities[sourceId];
      return {
        operationId: sourceId,
        kind: sourceOperation.kind,
        precondition: sourceOperation.precondition,
        resultingRevision: details.resultRevisions[sourceId],
        resultId: details.resultIds[sourceId],
        ...(Array.isArray(affectedEntities) && affectedEntities.length ? { affectedEntities } : {}),
      };
    });
    result = {
      changeSetId: details.sourceChangeSet.id,
      projectId: details.sourceChangeSet.projectId,
      status,
      operations: appliedOperations,
    };
  }
  return {
    changeSet: details.sourceChangeSet,
    fingerprint: details.sourceFingerprint,
    submittedAt: details.submittedAt,
    status,
    ...(approvedOperationIds.length ? { approvedOperationIds } : {}),
    ...(result ? { result } : {}),
    ...receiptFields(value),
  };
}

function unavailableChangeSetPayload(value: unknown, sourceChangeSetId?: string): Record<string, unknown> | undefined {
  if (!isRecord(value) || value.payloadComplete !== false || !isRecord(value.proposal)) return undefined;
  const proposal = value.proposal;
  if (typeof proposal.id !== 'string' || (sourceChangeSetId && proposal.id !== coreProposalIdForChangeSet(sourceChangeSetId))) {
    return undefined;
  }
  const operationIds = Array.isArray(value.operationIds) ? value.operationIds.filter((id): id is string => typeof id === 'string') : [];
  const approvedOperationIds = Array.isArray(value.approvedOperationIds)
    ? value.approvedOperationIds.filter((id): id is string => typeof id === 'string')
    : [];
  // Receipt evidence can be redacted independently of the durable application state.
  const appliedOperationIds = Array.isArray(value.appliedOperationIds)
    ? value.appliedOperationIds.filter((id): id is string => typeof id === 'string')
    : Array.isArray(value.applications)
      ? value.applications.flatMap(receipt => (isRecord(receipt) && typeof receipt.operationId === 'string' ? [receipt.operationId] : []))
      : [];
  return {
    coreProposalId: proposal.id,
    ...(sourceChangeSetId
      ? proposal.id === sourceChangeSetId
        ? { sourceChangeSetId }
        : { requestedSourceChangeSetId: sourceChangeSetId }
      : {}),
    payloadComplete: false,
    ...(typeof value.originalDigest === 'string' ? { originalDigest: value.originalDigest } : {}),
    operationIds,
    approvedOperationIds,
    appliedOperationIds,
    ...(typeof value.state === 'string' ? { state: value.state } : {}),
    recovery:
      'Restore the original browser/private proposal to recover its complete NarrativeChangeSet. This MCP result contains Core review status only.',
  };
}

function unavailableChangeSetError(status: Record<string, unknown>) {
  return errorResult(
    'PROPOSAL_PAYLOAD_UNAVAILABLE',
    'The complete source ChangeSet is not recoverable from the current Core journal',
    status,
  );
}

/** The shared API read authority already removed private application evidence when necessary. */
function receiptFields(status: JsonRecord) {
  return {
    ...(Array.isArray(status.applications) && status.applications.length ? { applications: status.applications } : {}),
    ...(status.coauthor ? { coauthor: status.coauthor } : {}),
    ...(status.approvedByOperationId ? { approved_by_operation_id: status.approvedByOperationId } : {}),
  };
}

/** A source NarrativeChangeSet registered as one indivisible Native ChangeSet; other ChangeSets yield nothing. */
function changeSetRecordFromNativeReview(review: JsonRecord): JsonRecord | undefined {
  const { changeSet, receipt } = review;
  if (!isRecord(changeSet) || !isRecord(changeSet.provenance) || !isRecord(changeSet.provenance.details)) return undefined;
  const details = registeredNarrativeSource(changeSet.provenance.details);
  if (!details) return undefined;
  const source = details.sourceChangeSet;
  if (
    !isRecord(source) ||
    typeof source.id !== 'string' ||
    !Array.isArray(source.operations) ||
    !source.operations.every(isRecord) ||
    typeof details.sourceFingerprint !== 'string' ||
    typeof details.submittedAt !== 'string' ||
    !stringRecord(details.resultIds) ||
    !stringRecord(details.resultRevisions) ||
    !isRecord(details.affectedEntities)
  ) {
    throw new ToolFailure('INVALID_RESPONSE', 'Story proposal source ChangeSet evidence is invalid');
  }
  const { resultIds, resultRevisions, affectedEntities } = details;
  const operationIds = source.operations.map(operation => operation.id as string);
  const approved = changeSet.status === 'approved' || changeSet.status === 'applied';
  const applied = changeSet.status === 'applied';
  const status =
    changeSet.status === 'rejected'
      ? 'rejected'
      : narrativeReviewState(operationIds.length, approved ? operationIds.length : 0, applied ? operationIds.length : 0);
  const { mode, clientId, grantRevision, appliedProjectVersion } = changeSet.provenance.details;
  return {
    changeSet: source,
    fingerprint: details.sourceFingerprint,
    submittedAt: details.submittedAt,
    status,
    nativeChangeSet: { id: changeSet.id, projectId: changeSet.projectId, version: changeSet.version },
    ...(approved ? { approvedOperationIds: operationIds } : {}),
    ...(applied
      ? {
          result: {
            changeSetId: source.id,
            projectId: source.projectId,
            status,
            operations: source.operations.map(operation => {
              const id = operation.id as string;
              const affected = affectedEntities[id];
              return {
                operationId: id,
                kind: operation.kind,
                precondition: operation.precondition,
                resultingRevision: requiredEntry(resultRevisions, id),
                resultId: requiredEntry(resultIds, id),
                ...(Array.isArray(affected) && affected.length ? { affectedEntities: affected } : {}),
              };
            }),
          },
        }
      : {}),
    ...(receipt ? { receipt } : {}),
    // The shared read authority removes the delegation identity from readers who may not see it.
    ...(mode === 'coauthor' && clientId ? { coauthor: { mode, clientId, grantRevision, appliedProjectVersion } } : {}),
  };
}

/** Core review state of a proposal that carries no source NarrativeChangeSet. */
function proposalDetail(status: unknown): JsonRecord | undefined {
  if (!isRecord(status) || !isRecord(status.proposal)) return undefined;
  const { id, operations } = status.proposal;
  return {
    id,
    kind: 'story',
    status: status.state,
    stale: status.stale,
    approved_operation_ids: status.approvedOperationIds,
    applied_operation_ids: status.appliedOperationIds,
    operations,
    ...receiptFields(status),
  };
}

/** Register NarrativeChangeSet proposal and the unified review tools. */
export function registerChangeSetTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'submit_change_set',
    {
      description:
        'Submit a source NarrativeChangeSet v1 for author review or atomic application when explicit coauthor authority allows it',
      inputSchema: projectInput({
        change_set: narrativeChangeSetSchema.describe('Schema v1 NarrativeChangeSet proposal'),
      }),
    },
    guarded(async ({ change_set }) => {
      if (byteLength(change_set) > MAX_TOOL_INPUT_BYTES) {
        return errorResult('INVALID_INPUT', 'ChangeSet proposal exceeds the 1 MiB MCP limit');
      }
      if (change_set.status !== 'proposed') {
        return errorResult('INVALID_INPUT', 'Only proposed ChangeSets can be submitted');
      }
      const client = baseClient;
      if (client.projectId !== change_set.projectId) {
        return errorResult('INVALID_INPUT', 'ChangeSet projectId does not match project_id');
      }
      const proposalResult = await client.invoke('story.changes.propose', change_set);
      if (!proposalResult.ok) return actionResult(proposalResult);
      const data = isRecord(proposalResult.data) ? proposalResult.data : {};
      const identityFailure = () =>
        errorResult('INVALID_RESPONSE', 'Story proposal did not preserve the source ChangeSet identity mapping');
      const proposalId = coreProposalIdForChangeSet(change_set.id);
      // Without the read scope the host answers with the registered identities alone.
      if (Array.isArray(data.proposalIds))
        return data.proposalIds.length === 1 && data.proposalIds[0] === proposalId ? actionResult(proposalResult) : identityFailure();
      const native = isRecord(data.nativeChangeSet) ? data.nativeChangeSet.id : undefined;
      if (
        data.changeSetId !== change_set.id ||
        data.proposalId !== proposalId ||
        typeof native !== 'string' ||
        proposalResult.changeSets?.[0]?.id !== native
      ) {
        return identityFailure();
      }
      const review = await client.invoke('core.reviews.get', { id: native, authority: 'native-change-set' });
      if (!review.ok) return actionResult(review);
      requireSameSnapshot(proposalResult.snapshot, review.snapshot);
      const record = isRecord(review.data) ? changeSetRecordFromNativeReview(review.data) : undefined;
      if (!record || !isRecord(record.changeSet) || record.changeSet.id !== change_set.id) {
        return errorResult('INVALID_RESPONSE', 'Core did not return the submitted source ChangeSet record');
      }
      return structuredRecord(record, [native]);
    }),
  );

  server.registerTool(
    'list_change_sets',
    {
      description:
        'List current author review summaries in stable creation order across both authorities. Pass next_cursor to continue; review state is current on each page.',
      inputSchema: projectInput({
        cursor: z
          .object({
            projectId: z.string(),
            subject: z.string(),
            privateVisible: z.boolean(),
            after: z.object({ kind: z.enum(['core-proposal', 'native-change-set']), id: z.string(), createdAt: z.string() }),
          })
          .optional(),
        limit: z.number().int().min(1).max(100).default(50).describe('Maximum review summaries in this page'),
      }),
    },
    guarded(async ({ cursor, limit }) => {
      const result = await baseClient.invoke('core.reviews.list', { cursor, limit });
      if (!result.ok) return actionResult(result);
      return isRecord(result.data) ? structuredRecord(result.data) : errorResult('INVALID_RESPONSE', 'Review list is invalid');
    }),
  );
  server.registerTool(
    'get_change_set',
    {
      description:
        'Get a proposal or ChangeSet and actual author review state. Use reference_kind from list_change_sets to disambiguate identical IDs.',
      inputSchema: projectInput({
        change_set_id: z.string().min(1).max(256).describe('Proposal or ChangeSet ID'),
        reference_kind: z.enum(['core-proposal', 'native-change-set']).optional(),
      }),
    },
    guarded(async ({ change_set_id, reference_kind }) => {
      const result = await baseClient.invoke('core.reviews.get', { id: change_set_id, authority: reference_kind });
      if (!result.ok) return actionResult(result);
      if (!isRecord(result.data)) return errorResult('INVALID_RESPONSE', 'Review detail is invalid');
      const { reference_kind: authority, ...data } = result.data;
      if (authority === 'core-proposal') {
        const status = data.proposal;
        const incomplete = unavailableChangeSetPayload(status, change_set_id);
        if (incomplete) return unavailableChangeSetError(incomplete);
        const record = changeSetRecordFromProposalStatus(status) ?? proposalDetail(status);
        return record ? structuredRecord(record) : errorResult('INVALID_RESPONSE', 'Proposal detail is invalid');
      }
      if (authority !== 'native-change-set') return errorResult('INVALID_RESPONSE', 'Review authority is invalid');
      const narrative = changeSetRecordFromNativeReview(data);
      return narrative ? structuredRecord(narrative) : outputResult(data, result.snapshot);
    }),
  );
}
