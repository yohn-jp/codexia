import { createHash } from 'node:crypto';
import { coreProposalIdForChangeSet, narrativeReviewState, registeredNarrativeSource } from '@codexia/contracts/narrative-reference';
import type { AuthorReviewItem, CoreStore } from '@codexia/core';
import { DRIVE_SYNC_CHANGESET_SOURCE } from '@codexia/persistence-contracts';
import { z } from 'zod/v4';
import { httpFailure, isPostgresRevisionId } from './http-support.js';
import { canReadNativeReceipt, discloseNativeChangeSet, discloseProposalStatus, type ReceiptReader } from './receipt-read.js';

const authority = z.enum(['core-proposal', 'native-change-set']);
export const reviewCursorSchema = z.strictObject({
  projectId: z.string().min(1).max(256),
  subject: z.string().regex(/^[a-f0-9]{64}$/u),
  privateVisible: z.boolean(),
  after: z.strictObject({
    kind: authority,
    id: z.string().min(1).max(256),
    createdAt: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u)
      .refine(value => Number.isFinite(Date.parse(value))),
  }),
});

/** Only the shared current-state summary leaves the host; proposed text and receipts are detail-only. */
export function reviewSummary(item: AuthorReviewItem) {
  const common = { reference_kind: item.kind, project_id: item.projectId, submitted_at: item.createdAt };
  if (item.kind === 'core-proposal') {
    const { status } = item;
    const source = status.proposal.evidence?.find(evidence => evidence.kind === 'source.narrative-change-set.v1')?.details as
      | {
          sourceChangeSet?: { id?: unknown; projectId?: unknown; operations?: Array<{ id: string }> };
          coreProposalId?: unknown;
          operationMap?: Record<string, string>;
        }
      | undefined;
    const narrative = source?.sourceChangeSet;
    const complete = status.payloadComplete !== false;
    const mapped =
      complete &&
      typeof narrative?.id === 'string' &&
      narrative.projectId === item.projectId &&
      source?.coreProposalId === item.id &&
      coreProposalIdForChangeSet(narrative.id) === item.id;
    const operationIds = status.operationIds ?? status.proposal.operations.map(operation => operation.id);
    const applied = status.appliedOperationIds ?? [];
    const approved = status.approvedOperationIds ?? [];
    const state = mapped ? narrativeReviewState(operationIds.length, approved.length, applied.length) : status.state;
    return {
      ...common,
      change_set_id: mapped ? (narrative.id as string) : item.id,
      core_proposal_id: item.id,
      kind: mapped ? 'narrative' : 'story',
      status: state,
      review_state: status.state,
      stale: item.stale,
      payload_complete: complete,
      operation_count: operationIds.length,
      approved_count: approved.length,
      applied_count: applied.length,
    };
  }
  const source = item.changeSet.provenance.source;
  const kind = source.startsWith('native-hierarchy-')
    ? 'hierarchy'
    : source === 'native-note-change'
      ? 'note'
      : source === 'native-vocabulary-change'
        ? 'vocabulary'
        : source.startsWith('native-manuscript-')
          ? 'manuscript'
          : 'knowledge';
  const narrative = registeredNarrativeSource(item.changeSet.provenance.details)?.sourceChangeSet as { id?: unknown } | undefined;
  if (typeof narrative?.id === 'string') {
    const total = item.changeSet.operations.length;
    return {
      ...common,
      change_set_id: narrative.id,
      native_change_set_id: item.id,
      kind: 'narrative',
      status:
        item.state === 'rejected'
          ? item.state
          : narrativeReviewState(total, item.state === 'proposed' ? 0 : total, item.state === 'applied' ? total : 0),
      review_state: item.state,
      version: item.changeSet.version,
      operation_count: total,
    };
  }
  return {
    ...common,
    change_set_id: item.id,
    kind,
    status: item.state,
    version: item.changeSet.version,
    operation_count: item.changeSet.operations.length,
  };
}

/** A proposal made from external Drive content is read and decided by the Owner only. */
const isOwnerVisible = (item: AuthorReviewItem, owner: boolean) =>
  owner || item.kind === 'core-proposal' || item.changeSet.provenance.source !== DRIVE_SYNC_CHANGESET_SOURCE;

export async function reviewReferencePage(
  store: CoreStore,
  projectId: string,
  input: { limit: number; cursor?: z.infer<typeof reviewCursorSchema> },
  privateVisible: boolean,
  actorId: string,
  owner: boolean,
) {
  const subject = createHash('sha256').update(actorId).digest('hex');
  const { cursor } = input;
  if (cursor && (cursor.projectId !== projectId || cursor.subject !== subject || cursor.privateVisible !== privateVisible))
    throw httpFailure(400, 'INVALID_CURSOR', 'Review cursor does not belong to this access scope');
  const page = await store.reviewPage(projectId, input.limit, privateVisible, cursor?.after);
  return {
    change_sets: page.items.filter(item => isOwnerVisible(item, owner)).map(reviewSummary),
    current: true,
    ...(page.next ? { next_cursor: { projectId, subject, privateVisible, after: page.next } } : {}),
  };
}

export async function reviewReferenceDetail(
  store: CoreStore,
  projectId: string,
  input: { id: string; authority?: z.infer<typeof authority> },
  privateVisible: boolean,
  owner: boolean,
  reader?: ReceiptReader,
) {
  const items = await store.reviewDetails(
    projectId,
    input.authority === 'native-change-set' ? undefined : coreProposalIdForChangeSet(input.id),
    input.authority !== 'core-proposal' && isPostgresRevisionId(input.id) ? input.id : undefined,
    privateVisible,
    input.authority === 'core-proposal' ? undefined : coreProposalIdForChangeSet(input.id),
  );
  const matches = items
    .filter(item => isOwnerVisible(item, owner))
    .filter(
      // An incomplete record cannot establish its original source identity, but the deterministic Core ID
      // still locates the candidate for the existing payload-unavailable response.
      item =>
        item.kind !== 'core-proposal' ||
        item.id === input.id ||
        item.status.payloadComplete === false ||
        reviewSummary(item).change_set_id === input.id,
    );
  if (matches.length > 1) throw httpFailure(409, 'AMBIGUOUS_REVIEW_REFERENCE', 'Specify the reference_kind of the ChangeSet');
  const item = matches[0];
  if (!item) throw httpFailure(404, 'NOT_FOUND', 'ChangeSet not found');
  if (item.kind === 'core-proposal') return { reference_kind: item.kind, proposal: discloseProposalStatus(item.status, owner, reader) };
  return {
    reference_kind: item.kind,
    current: true,
    changeSet: discloseNativeChangeSet(item.changeSet, owner, reader),
    ...(item.receipt && canReadNativeReceipt(item.changeSet, owner, reader) ? { receipt: item.receipt } : {}),
  };
}
