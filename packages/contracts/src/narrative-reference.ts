import { createHash } from 'node:crypto';

/** Stable source NarrativeChangeSet identity in the existing Core proposal authority. Server-side only. */
export function coreProposalIdForChangeSet(sourceId: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(sourceId) ? sourceId : `story-cs-${createHash('sha256').update(sourceId, 'utf8').digest('hex')}`;
}

/** Shared review display state for a source NarrativeChangeSet; approval and application remain separate counts. */
export function narrativeReviewState(
  total: number,
  approved: number,
  applied: number,
): 'proposed' | 'approved' | 'partially-applied' | 'applied' {
  if (total > 0 && applied === total) return 'applied';
  if (applied > 0) return 'partially-applied';
  return approved > 0 ? 'approved' : 'proposed';
}

/** The source NarrativeChangeSet evidence a Story registration stored in a Native ChangeSet's provenance. */
export function registeredNarrativeSource(provenanceDetails: Record<string, unknown>): Record<string, unknown> | undefined {
  const evidence = provenanceDetails.evidence;
  if (!Array.isArray(evidence)) return undefined;
  return (evidence as Array<{ kind?: unknown; details?: Record<string, unknown> } | null>).find(
    item => item?.kind === 'source.narrative-change-set.v1',
  )?.details;
}
