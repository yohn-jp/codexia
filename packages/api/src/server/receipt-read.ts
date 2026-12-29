import type { ProposalStatus } from '@codexia/contracts';
import type { ChangeSet } from '@codexia/persistence-contracts';
import type { OAuthMcpPrincipal } from '../oauth-mcp.js';

export type ReceiptReader = Pick<OAuthMcpPrincipal, 'userId' | 'clientId'> & Partial<Pick<OAuthMcpPrincipal, 'authorization'>>;

export function canReadReceipt(
  owner: boolean,
  reader: ReceiptReader | undefined,
  identity: { subject?: unknown; clientId?: unknown } | undefined,
): boolean {
  return owner || Boolean(reader && identity?.subject === reader.userId && identity.clientId === reader.clientId);
}

/** Public proposal content and review state remain visible; private application/actor evidence is a separate authority. */
export function discloseProposalStatus(status: ProposalStatus, owner: boolean, reader?: ReceiptReader): ProposalStatus {
  if (owner) return status;
  // The creator is kept for retry identity and audit, not for other readers of the proposal.
  const { createdBy: _creator, ...recorded } = status;
  if (!status.coauthor || canReadReceipt(owner, reader, status.coauthor)) return recorded;
  const { coauthor: _coauthor, approvedByOperationId: _approvers, ...visible } = recorded;
  return { ...visible, applications: [] };
}

export function canReadNativeReceipt(changeSet: ChangeSet, owner: boolean, reader?: ReceiptReader): boolean {
  const identity = changeSet.provenance.details;
  return identity.mode !== 'coauthor' || canReadReceipt(owner, reader, identity);
}

export function discloseNativeChangeSet(changeSet: ChangeSet, owner: boolean, reader?: ReceiptReader) {
  if (canReadNativeReceipt(changeSet, owner, reader)) return changeSet;
  const identity = changeSet.provenance.details;
  const { authorId: _author, approvedBy: _approver, rejectedBy: _rejecter, ...visible } = changeSet;
  const { subject: _subject, clientId: _client, grantRevision: _grant, appliedProjectVersion: _applied, ...details } = identity;
  const operations = visible.operations.map(operation => {
    if (
      operation.type !== 'document.create' &&
      operation.type !== 'document.save' &&
      operation.type !== 'document.restore' &&
      operation.type !== 'knowledge.merge'
    )
      return operation;
    const {
      authorId: _actor,
      actorId: _mergeActor,
      clientId: _clientId,
      ...command
    } = operation.command as typeof operation.command & { authorId?: unknown; actorId?: unknown; clientId?: unknown };
    return { ...operation, command };
  });
  return { ...visible, operations, provenance: { ...changeSet.provenance, actorId: null, details } };
}
