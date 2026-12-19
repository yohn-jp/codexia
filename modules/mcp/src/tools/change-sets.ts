import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import type { McpActionClient } from '../api-client.js';
import { narrativeChangeSetSchema } from '../change-set-schema.js';
import {
  actionResult,
  byteLength,
  errorResult,
  guarded,
  isRecord,
  type JsonRecord,
  MAX_TOOL_INPUT_BYTES,
  requireSameSnapshot,
  scopedClient,
  structuredRecord,
  ToolFailure,
} from './shared.js';

const projectIdSchema = z.string().min(1).max(256).optional().describe('Registered project ID');
const jsonRecordSchema = z.record(z.string(), z.unknown());
const changeSetRecordOutputSchema = z
  .object({
    changeSet: jsonRecordSchema,
    fingerprint: z.string(),
    submittedAt: z.string(),
    status: z.enum(['proposed', 'approved', 'applied', 'partially-applied']),
    approvedOperationIds: z.array(z.string()).optional(),
    result: jsonRecordSchema.optional(),
  })
  .passthrough();
const listChangeSetsOutputSchema = z
  .object({
    change_sets: z.array(
      z
        .object({
          change_set_id: z.string(),
          project_id: z.string(),
          status: z.string(),
          submitted_at: z.string(),
          operation_ids: z.array(z.string()),
          approved_operation_ids: z.array(z.string()).optional(),
          result: jsonRecordSchema.optional(),
        })
        .passthrough(),
    ),
    incomplete_payloads: z.array(jsonRecordSchema).optional(),
  })
  .passthrough();
function coreProposalIdForChangeSet(sourceId: string): string {
  if (/^[A-Za-z0-9_-]{1,128}$/u.test(sourceId)) return sourceId;
  return `story-cs-${createHash('sha256').update(sourceId, 'utf8').digest('hex')}`;
}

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
  let status = approvedOperationIds.length ? 'approved' : 'proposed';
  let result: Record<string, unknown> | undefined;
  if (
    approvedOperationIds.length > 0 &&
    approvedOperationIds.every(sourceId => applied.has(requiredEntry(details.operationMap, sourceId)))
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
    status = approvedOperationIds.length === sourceOperations.length ? 'applied' : 'partially-applied';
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
  const appliedOperationIds = Array.isArray(value.applications)
    ? value.applications.flatMap(receipt => (isRecord(receipt) && typeof receipt.operationId === 'string' ? [receipt.operationId] : []))
    : [];
  return {
    coreProposalId: proposal.id,
    ...(sourceChangeSetId ? { sourceChangeSetId } : {}),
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

/** Register NarrativeChangeSet proposal and review tools. */
export function registerChangeSetTools(server: McpServer, baseClient: McpActionClient): void {
  server.registerTool(
    'submit_change_set',
    {
      description: 'Submit a source NarrativeChangeSet v1 proposal for author review; changes are never approved or applied',
      inputSchema: z.object({
        project_id: projectIdSchema,
        change_set: narrativeChangeSetSchema.describe('Schema v1 NarrativeChangeSet proposal'),
      }),
      outputSchema: changeSetRecordOutputSchema,
    },
    guarded(async ({ project_id, change_set }) => {
      if (byteLength(change_set) > MAX_TOOL_INPUT_BYTES) {
        return errorResult('INVALID_INPUT', 'ChangeSet proposal exceeds the 1 MiB MCP limit');
      }
      if (change_set.status !== 'proposed') {
        return errorResult('INVALID_INPUT', 'Only proposed ChangeSets can be submitted');
      }
      const client = scopedClient(baseClient, project_id);
      if (client.projectId !== change_set.projectId) {
        return errorResult('INVALID_INPUT', 'ChangeSet projectId does not match project_id');
      }
      const proposalResult = await client.invoke('story.changes.propose', change_set);
      if (!proposalResult.ok) return actionResult(proposalResult);
      const data = isRecord(proposalResult.data) ? proposalResult.data : {};
      const coreProposalId = coreProposalIdForChangeSet(change_set.id);
      const returnedProposalId = proposalResult.proposals?.[0]?.id;
      const replayed = data.replayed === true;
      if (
        data.changeSetId !== change_set.id ||
        data.coreProposalId !== coreProposalId ||
        data.proposalId !== coreProposalId ||
        (returnedProposalId !== undefined && returnedProposalId !== coreProposalId) ||
        (returnedProposalId === undefined && !replayed)
      ) {
        return errorResult('INVALID_RESPONSE', 'Story proposal did not preserve the source ChangeSet identity mapping');
      }
      const statusResult = await client.invoke('core.proposals.get', { proposalId: coreProposalId });
      if (!statusResult.ok) return actionResult(statusResult);
      requireSameSnapshot(proposalResult.snapshot, statusResult.snapshot);
      const proposalStatus = isRecord(statusResult.data) ? statusResult.data.proposal : undefined;
      const record = changeSetRecordFromProposalStatus(proposalStatus);
      if (!record || !isRecord(record.changeSet) || record.changeSet.id !== change_set.id) {
        return errorResult('INVALID_RESPONSE', 'Core did not return the submitted source ChangeSet record');
      }
      return structuredRecord(record, [coreProposalId]);
    }),
  );

  server.registerTool(
    'list_change_sets',
    {
      description: 'List project proposals and their author review/apply status',
      inputSchema: z.object({ project_id: projectIdSchema }),
      outputSchema: listChangeSetsOutputSchema,
    },
    guarded(async ({ project_id }) => {
      const result = await scopedClient(baseClient, project_id).invoke('core.proposals.list', {});
      if (!result.ok) return actionResult(result);
      const data = isRecord(result.data) ? result.data : {};
      if (!Array.isArray(data.proposals)) return errorResult('INVALID_RESPONSE', 'Core proposal list is invalid');
      const records = data.proposals.flatMap(status => {
        const record = changeSetRecordFromProposalStatus(status);
        return record ? [record] : [];
      });
      const changeSets = records.map(record => {
        const changeSet = record.changeSet as JsonRecord & { id: string; projectId: string; operations: JsonRecord[] };
        const resultValue = isRecord(record.result) ? record.result : undefined;
        return {
          change_set_id: changeSet.id,
          project_id: changeSet.projectId,
          status: record.status,
          submitted_at: record.submittedAt,
          operation_ids: changeSet.operations.map(operation => operation.id),
          approved_operation_ids: record.approvedOperationIds,
          ...(resultValue
            ? {
                result: {
                  status: resultValue.status,
                  operations: Array.isArray(resultValue.operations)
                    ? resultValue.operations
                        .map(operation =>
                          isRecord(operation)
                            ? {
                                operation_id: operation.operationId,
                                result_id: operation.resultId,
                                resulting_revision: operation.resultingRevision,
                              }
                            : null,
                        )
                        .filter(operation => operation !== null)
                    : [],
                  failure: resultValue.failure,
                },
              }
            : {}),
        };
      });
      const incompletePayloads = data.proposals.flatMap(status => {
        const incomplete = unavailableChangeSetPayload(status);
        return incomplete ? [incomplete] : [];
      });
      return structuredRecord({
        change_sets: changeSets,
        ...(incompletePayloads.length ? { incomplete_payloads: incompletePayloads } : {}),
      });
    }),
  );

  server.registerTool(
    'get_change_set',
    {
      description: 'Get one project proposal and its author review/apply status',
      inputSchema: z.object({
        project_id: projectIdSchema,
        change_set_id: z.string().min(1).max(256),
      }),
      outputSchema: changeSetRecordOutputSchema,
    },
    guarded(async ({ project_id, change_set_id }) => {
      const coreProposalId = coreProposalIdForChangeSet(change_set_id);
      const result = await scopedClient(baseClient, project_id).invoke('core.proposals.get', { proposalId: coreProposalId });
      if (!result.ok) {
        if (['PROPOSAL_NOT_FOUND', 'proposal_not_found'].includes(result.error.code)) {
          return errorResult('NOT_FOUND', `ChangeSet not found: ${change_set_id}`);
        }
        return actionResult(result);
      }
      const data = isRecord(result.data) ? result.data : {};
      const record = changeSetRecordFromProposalStatus(data.proposal);
      if (!record || !isRecord(record.changeSet) || record.changeSet.id !== change_set_id) {
        const incomplete = unavailableChangeSetPayload(data.proposal, change_set_id);
        if (incomplete) return unavailableChangeSetError(incomplete);
        return errorResult('NOT_FOUND', `ChangeSet not found: ${change_set_id}`);
      }
      return structuredRecord(record);
    }),
  );
}
