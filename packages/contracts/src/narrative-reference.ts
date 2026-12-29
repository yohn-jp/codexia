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
