import { createHash } from 'node:crypto';
import { narrativeChangeSetSchema } from '@codexia/contracts/narrative-change-set';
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
  const appliedIds = new Set(Array.isArray(value.appliedOperationIds) ? value.appliedOperationIds : applied.keys());
  let status = approvedOperationIds.length ? 'approved' : 'proposed';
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

/** Paths a proposal writes, without the proposed content. */
function proposalPaths(operations: unknown): string[] {
  if (!Array.isArray(operations)) return [];
  return [
    ...new Set(
      operations.flatMap(operation =>
        isRecord(operation) && Array.isArray(operation.writes)
          ? operation.writes.flatMap(write => (isRecord(write) && typeof write.path === 'string' ? [write.path] : []))
          : [],
      ),
    ),
  ];
}

/** A NarrativeChangeSet keeps its own ID and operation results. */
function narrativeSummary(record: Record<string, unknown>): JsonRecord {
  const changeSet = record.changeSet as JsonRecord & { id: string; operations: JsonRecord[] };
  const result = isRecord(record.result) ? record.result : undefined;
  return {
    change_set_id: changeSet.id,
    project_id: changeSet.projectId,
    kind: 'narrative',
    status: record.status,
    submitted_at: record.submittedAt,
    operation_ids: changeSet.operations.map(operation => operation.id),
    approved_operation_ids: record.approvedOperationIds,
    ...(result
      ? {
          result: {
            status: result.status,
            operations: (Array.isArray(result.operations) ? result.operations.filter(isRecord) : []).map(operation => ({
              operation_id: operation.operationId,
              result_id: operation.resultId,
              resulting_revision: operation.resultingRevision,
            })),
            failure: result.failure,
          },
        }
      : {}),
  };
}

/** One row per complete Core proposal: entity and scene proposals are listed by their Core ID. */
export function proposalSummary(status: unknown): JsonRecord | undefined {
  if (!isRecord(status) || status.payloadComplete === false || !isRecord(status.proposal)) return undefined;
  const record = changeSetRecordFromProposalStatus(status);
  if (record) return narrativeSummary(record);
  return { change_set_id: status.proposal.id, kind: 'story', status: status.state, paths: proposalPaths(status.proposal.operations) };
}

export function nativeChangeSetSummary(changeSet: unknown): JsonRecord | undefined {
  if (!isRecord(changeSet)) return undefined;
  const source = isRecord(changeSet.provenance) ? changeSet.provenance.source : undefined;
  const kind =
    typeof source === 'string' && source.startsWith('native-hierarchy-')
      ? 'hierarchy'
      : source === 'native-note-change'
        ? 'note'
        : source === 'native-vocabulary-change'
          ? 'vocabulary'
          : typeof source === 'string' && source.startsWith('native-manuscript-')
            ? 'manuscript'
            : 'knowledge';
  return {
    change_set_id: changeSet.id,
    kind,
    status: changeSet.status,
    submitted_at: changeSet.createdAt,
    operation_count: Array.isArray(changeSet.operations) ? changeSet.operations.length : 0,
  };
}

/** The shared API read authority already removed private application evidence when necessary. */
function receiptFields(status: JsonRecord) {
  return {
    ...(Array.isArray(status.applications) && status.applications.length ? { applications: status.applications } : {}),
    ...(status.coauthor ? { coauthor: status.coauthor } : {}),
    ...(status.approvedByOperationId ? { approved_by_operation_id: status.approvedByOperationId } : {}),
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

const NOT_FOUND_CODES = new Set(['PROPOSAL_NOT_FOUND', 'CHANGESET_NOT_FOUND', 'CHANGE_SET_NOT_FOUND', 'NOT_FOUND']);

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
      // Without the read scope the host answers with the registered proposal identity alone.
      const coreProposalId = coreProposalIdForChangeSet(change_set.id);
      if (Array.isArray(data.proposalIds)) {
        if (data.proposalIds.length !== 1 || data.proposalIds[0] !== coreProposalId)
          return errorResult('INVALID_RESPONSE', 'Story proposal did not preserve the source ChangeSet identity mapping');
        return actionResult(proposalResult);
      }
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
      description:
        'List every proposal awaiting or past author review: entity and scene proposals, NarrativeChangeSets, then Knowledge ChangeSets',
      inputSchema: projectInput({
        offset: z.number().int().min(0).default(0).describe('next_offset from the preceding page'),
        limit: z.number().int().min(1).max(100).default(50).describe('Maximum proposals in this page'),
      }),
    },
    guarded(async ({ offset, limit }) => {
      // One offset runs over both sources: the other proposals first, then the Knowledge ChangeSets.
      const result = await baseClient.invoke('core.proposals.list', { offset, limit });
      if (!result.ok) return actionResult(result);
      const data = isRecord(result.data) ? result.data : {};
      if (!Array.isArray(data.proposals) || typeof data.total !== 'number')
        return errorResult('INVALID_RESPONSE', 'Core proposal list is invalid');
      const room = limit - data.proposals.length;
      // A full page of other proposals still asks for one row, to learn whether any Knowledge ChangeSet follows.
      const native = await baseClient.invoke('core.changesets.list', {
        limit: Math.max(1, room),
        offset: Math.max(0, offset - data.total),
      });
      if (!native.ok) return actionResult(native);
      const nativeData = isRecord(native.data) ? native.data : {};
      if (!Array.isArray(nativeData.changeSets)) return errorResult('INVALID_RESPONSE', 'Knowledge ChangeSet list is invalid');
      const knowledge = nativeData.changeSets.slice(0, room);
      const changeSets = [...data.proposals.map(proposalSummary), ...knowledge.map(nativeChangeSetSummary)].filter(
        summary => summary !== undefined,
      );
      const incomplete = data.proposals.flatMap(status => unavailableChangeSetPayload(status) ?? []);
      const next = offset + data.proposals.length + knowledge.length;
      const more = next < data.total || nativeData.hasMore === true || nativeData.changeSets.length > knowledge.length;
      return structuredRecord({
        change_sets: changeSets,
        ...(more ? { next_offset: next } : {}),
        ...(incomplete.length ? { incomplete_payloads: incomplete } : {}),
      });
    }),
  );

  server.registerTool(
    'get_change_set',
    {
      description: 'Get one proposal and its author review status by any ID from list_change_sets or a proposing tool',
      inputSchema: projectInput({
        change_set_id: z.string().min(1).max(256).describe('Proposal or ChangeSet ID'),
      }),
    },
    guarded(async ({ change_set_id }) => {
      const notFound = () => errorResult('NOT_FOUND', `ChangeSet not found: ${change_set_id}`);
      const result = await baseClient.invoke('core.proposals.get', { proposalId: coreProposalIdForChangeSet(change_set_id) });
      if (result.ok) {
        const status = isRecord(result.data) ? result.data.proposal : undefined;
        const incomplete = unavailableChangeSetPayload(status, change_set_id);
        if (incomplete) return unavailableChangeSetError(incomplete);
        const record = changeSetRecordFromProposalStatus(status) ?? proposalDetail(status);
        return record ? structuredRecord(record) : notFound();
      }
      if (!NOT_FOUND_CODES.has(result.error.code.toUpperCase())) return actionResult(result);
      if (!z.string().uuid().safeParse(change_set_id).success) return notFound();
      const native = await baseClient.invoke('core.changeset.get', { changeSetId: change_set_id });
      if (!native.ok) return NOT_FOUND_CODES.has(native.error.code.toUpperCase()) ? notFound() : actionResult(native);
      return native.data === null ? notFound() : outputResult(native.data, native.snapshot);
    }),
  );
}
