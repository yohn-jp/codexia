import type { ChangeOperation, ChangeProposal } from './index.js';

/** The logical operation shape that is digested, stored and compared. Unknown keys are dropped. */
export function normalizedOperation(operation: ChangeOperation): ChangeOperation {
  return {
    id: operation.id,
    generation: operation.generation,
    projectId: operation.projectId,
    baseProjectVersion: operation.baseProjectVersion,
    effect: operation.effect,
    reads: operation.reads.map(({ path, revision }) => ({ path, revision })),
    ...(operation.readScopes === undefined
      ? {}
      : {
          readScopes: operation.readScopes.map(({ prefix, revision }) => ({ prefix, revision })),
        }),
    ...(operation.readDocumentSets === undefined
      ? {}
      : {
          readDocumentSets: operation.readDocumentSets.map(({ kind, parentId, documentIds }) => ({
            kind,
            parentId,
            documentIds: [...documentIds].sort(),
          })),
        }),
    ...(operation.readKnowledgeRevision === undefined ? {} : { readKnowledgeRevision: operation.readKnowledgeRevision }),
    writes: operation.writes.map(change => ({
      path: change.path,
      revision: change.revision,
      content: change.content,
      ...(change.encoding === undefined ? {} : { encoding: change.encoding }),
      ...(change.textChanges === undefined
        ? {}
        : {
            textChanges: change.textChanges.map(({ fromUtf16, toUtf16, insert }) => ({ fromUtf16, toUtf16, insert })),
          }),
    })),
    message: operation.message,
    ...(operation.evidenceIds === undefined ? {} : { evidenceIds: [...operation.evidenceIds] }),
  };
}

/** Existing Core operation digest input, also used to relate historical application receipts. */
export function operationDigestText(operation: ChangeOperation): string {
  return JSON.stringify(normalizedOperation(operation));
}

/**
 * The logical proposal shape shared by Core persistence, browser submission, the journal and recovery comparison.
 * Keys inside `snapshot` and `evidence` are kept and count toward the persisted size limit.
 */
export function normalizedProposal(proposal: ChangeProposal): ChangeProposal {
  return {
    id: proposal.id,
    snapshot: structuredClone(proposal.snapshot),
    operations: proposal.operations.map(normalizedOperation),
    source: proposal.source,
    ...(proposal.evidence?.length ? { evidence: structuredClone(proposal.evidence) } : {}),
  };
}

/** UTF-8 JSON capacity of one persisted proposal, its operations and metadata included. */
export const MAX_PROPOSAL_BYTES = 8 * 1024 * 1024;

/** Pass a normalized shape. An operation is part of its proposal, so the same limit rejects an unstorable operation early. */
export function exceedsProposalByteLimit(value: ChangeOperation | ChangeProposal): boolean {
  return new TextEncoder().encode(JSON.stringify(value)).length > MAX_PROPOSAL_BYTES;
}
