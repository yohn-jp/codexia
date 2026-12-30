import type {
  AssertionId,
  Document,
  EvidenceAnchor,
  JsonObject,
  KnowledgeNodeId,
  PersistenceReader,
  ProjectId,
} from '@codexia/persistence-contracts';

export class KnowledgeConfirmationError extends Error {
  constructor(
    readonly code: 'ANCHOR_REQUIRES_AUTHOR_CONFIRMATION' | 'KNOWLEDGE_REQUIRES_AUTHOR_CONFIRMATION',
    message: string,
  ) {
    super(message);
  }
}

/** A current, non-empty, author-confirmed anchor can support a new confirmation. */
export function isCurrentConfirmedAnchor(anchor: EvidenceAnchor, document: Document | undefined | null): boolean {
  return document?.headRevisionId === anchor.revisionId && anchor.status === 'confirmed' && anchor.fromUtf16 < anchor.toUtf16;
}

/** One confirmation rule for owner saves and the final state of a native batch. */
export async function assertKnowledgeConfirmation(
  reader: PersistenceReader,
  projectId: ProjectId,
  assertionId: AssertionId,
  proposition: JsonObject,
  status: unknown,
  previouslyKnowledgeStatement: boolean,
) {
  if (status !== 'confirmed' || (!previouslyKnowledgeStatement && proposition.kind !== 'knowledge-statement/v1')) return;
  const links = await reader.listAssertionEvidence(projectId, assertionId);
  let currentEvidence = false;
  for (const link of links) {
    if (link.role !== 'supports') continue;
    const anchor = await reader.getEvidenceAnchor(projectId, link.evidenceId);
    const document = anchor && (await reader.getDocument(projectId, anchor.documentId));
    if (anchor && isCurrentConfirmedAnchor(anchor, document)) {
      currentEvidence = true;
      break;
    }
  }
  if (!currentEvidence)
    throw new KnowledgeConfirmationError(
      'ANCHOR_REQUIRES_AUTHOR_CONFIRMATION',
      'Confirm a current supporting Text Anchor before confirming this assertion',
    );
  const node =
    typeof proposition.nodeId === 'string' ? await reader.getKnowledgeNode(projectId, proposition.nodeId as KnowledgeNodeId) : undefined;
  if (node?.status !== 'confirmed' || node.deletedAt)
    throw new KnowledgeConfirmationError(
      'KNOWLEDGE_REQUIRES_AUTHOR_CONFIRMATION',
      'Confirm the Knowledge node before confirming this assertion',
    );
}
