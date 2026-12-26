import {
  type AssertionId,
  PersistenceError,
  type PersistenceReader,
  type PersistenceTransaction,
  type ProjectId,
} from '@codexia/persistence-contracts';
import { z } from 'zod';

/** Author decisions are author-owned module records, so backup and portable export carry them. */
const moduleId = 'core.fact-reviews';
const review = z.object({ evidenceId: z.string(), basis: z.string(), decision: z.enum(['revise', 'checked', 'keep']) });
export type FactReview = z.infer<typeof review>;
const stored = z.object({ reviews: z.array(review) });

export async function readFactReviews(reader: PersistenceReader, projectId: ProjectId, assertionId: AssertionId) {
  if (!(await reader.getAssertion(projectId, assertionId))) throw new PersistenceError('not_found', 'Assertion was not found');
  const record = await reader.getModuleRecord(projectId, moduleId, assertionId);
  return { reviews: record ? stored.parse(record.value).reviews : [], version: record?.version ?? null };
}

/** Newest first. A choice for the same passage is corrected in place; earlier versions are retained. */
export function withFactReview(history: readonly FactReview[], entry: FactReview): FactReview[] {
  const index = history.findIndex(item => item.evidenceId === entry.evidenceId);
  return history[index]?.basis === entry.basis ? history.with(index, entry) : [entry, ...history];
}

export async function saveFactReviews(
  transaction: PersistenceTransaction,
  projectId: ProjectId,
  assertionId: AssertionId,
  entries: readonly FactReview[],
  expectedVersion?: number | null,
) {
  const current = await readFactReviews(transaction, projectId, assertionId);
  const reviews = entries.reduce(withFactReview, current.reviews);
  const record = await transaction.saveModuleRecord({
    projectId,
    moduleId,
    key: assertionId,
    value: { reviews },
    expectedVersion: expectedVersion === undefined ? current.version : expectedVersion,
  });
  return { reviews, version: record.version };
}
