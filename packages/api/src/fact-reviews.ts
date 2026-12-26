import type { AssertionId, FactReview, PersistenceTransaction, ProjectId } from '@codexia/persistence-contracts';
import { saveFactReviewRecord } from '@codexia/persistence-postgres';

export { factReviewRecord } from '@codexia/contracts/fact-review';
export { FACT_REVIEW_MODULE, type FactReview } from '@codexia/persistence-contracts';
export { FactReviewError, overwritesFactReview, readFactReviews, withFactReview } from '@codexia/persistence-postgres';

/** Preserve the owner's existing response while using the same transaction implementation as Native ChangeSets. */
export async function saveFactReviews(
  transaction: PersistenceTransaction,
  projectId: ProjectId,
  assertionId: AssertionId,
  entries: readonly FactReview[],
  expectedVersion: number | null,
) {
  const { reviews, version } = await saveFactReviewRecord(transaction, projectId, assertionId, entries, expectedVersion);
  return { reviews, version };
}
