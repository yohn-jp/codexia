import { FACT_REVIEW_HISTORY_MAX, factDigest, factReviewRecord, reviewBasis } from '@codexia/contracts/fact-review';
import {
  type Assertion,
  type AssertionId,
  type EvidenceId,
  FACT_REVIEW_MODULE,
  type FactReview,
  PersistenceError,
  type PersistenceReader,
  type PersistenceTransaction,
  type ProjectId,
} from '@codexia/persistence-contracts';

export { factReviewRecord } from '@codexia/contracts/fact-review';
export { FACT_REVIEW_MODULE, type FactReview } from '@codexia/persistence-contracts';

export class FactReviewError extends Error {
  constructor(
    readonly code: 'FACT_REVIEW_STALE' | 'FACT_REVIEW_CONFLICT' | 'FACT_REVIEW_LIMIT',
    message: string,
  ) {
    super(message);
  }
}

async function requireAssertion(reader: PersistenceReader, projectId: ProjectId, assertionId: AssertionId): Promise<Assertion> {
  const assertion = await reader.getAssertion(projectId, assertionId);
  if (!assertion) throw new PersistenceError('not_found', 'Assertion was not found');
  return assertion;
}

export async function readFactReviews(reader: PersistenceReader, projectId: ProjectId, assertionId: AssertionId) {
  await requireAssertion(reader, projectId, assertionId);
  const record = await reader.getModuleRecord(projectId, FACT_REVIEW_MODULE, assertionId);
  return { reviews: record ? factReviewRecord.parse(record.value).reviews : [], version: record?.version ?? null };
}

/** Return a basis the external caller can submit without synthesizing its own hash. */
export async function readFactReviewChoices(reader: PersistenceReader, projectId: ProjectId, assertionId: AssertionId, limit: number) {
  const assertion = await requireAssertion(reader, projectId, assertionId);
  const fact = await factDigest(assertion.proposition);
  const history = await readFactReviews(reader, projectId, assertionId);
  const links = await reader.listAssertionEvidence(projectId, assertionId, limit);
  const choices = await Promise.all(
    links.map(async link => {
      const anchor = await reader.getEvidenceAnchor(projectId, link.evidenceId);
      return anchor?.status === 'confirmed' && anchor.fromUtf16 < anchor.toUtf16
        ? { evidenceId: link.evidenceId, role: link.role, basis: reviewBasis(fact, link.role, anchor) }
        : undefined;
    }),
  );
  return { ...history, choices: choices.filter(choice => choice !== undefined) };
}

/** A new decision must name a linked passage as it stands now, judged against the saved value. */
async function assertCurrentBasis(
  reader: PersistenceReader,
  projectId: ProjectId,
  assertionId: AssertionId,
  entries: readonly FactReview[],
) {
  const fact = await factDigest((await requireAssertion(reader, projectId, assertionId)).proposition);
  const links = await reader.listAssertionEvidence(projectId, assertionId, 1000);
  for (const entry of entries) {
    const link = links.find(item => item.evidenceId === entry.evidenceId);
    const anchor = link && (await reader.getEvidenceAnchor(projectId, entry.evidenceId as EvidenceId));
    if (
      !link ||
      anchor?.status !== 'confirmed' ||
      anchor.fromUtf16 >= anchor.toUtf16 ||
      entry.basis !== reviewBasis(fact, link.role, anchor)
    )
      throw new FactReviewError('FACT_REVIEW_STALE', 'The reviewed value or passage is not the current one');
  }
}

/** Newest first. A choice for the same passage is corrected in place; earlier versions are retained. */
export function withFactReview(history: readonly FactReview[], entry: FactReview): FactReview[] {
  const index = history.findIndex(item => item.evidenceId === entry.evidenceId);
  return history[index]?.basis === entry.basis ? history.with(index, entry) : [entry, ...history];
}

/** Whether recording the entry would replace a different choice on the same basis. */
export function overwritesFactReview(history: readonly FactReview[], entry: FactReview): boolean {
  const latest = history.find(item => item.evidenceId === entry.evidenceId);
  return latest?.basis === entry.basis && latest.decision !== entry.decision;
}

/**
 * `expectedVersion` is the history the author chose against. A change elsewhere only conflicts when this write
 * would replace it.
 */
export async function saveFactReviewRecord(
  transaction: PersistenceTransaction,
  projectId: ProjectId,
  assertionId: AssertionId,
  entries: readonly FactReview[],
  expectedVersion: number | null,
) {
  if (new Set(entries.map(entry => entry.evidenceId)).size !== entries.length)
    throw new PersistenceError('validation', 'Review decisions must name each evidence once');
  // The writer lock first: the value and passages checked below cannot change before the history is stored.
  await transaction.assertProjectVersion(projectId);
  await assertCurrentBasis(transaction, projectId, assertionId, entries);
  const current = await readFactReviews(transaction, projectId, assertionId);
  if (expectedVersion !== current.version && entries.some(entry => overwritesFactReview(current.reviews, entry)))
    throw new FactReviewError('FACT_REVIEW_CONFLICT', 'This decision was changed elsewhere');
  const reviews = entries.reduce(withFactReview, current.reviews);
  if (reviews.length > FACT_REVIEW_HISTORY_MAX)
    throw new FactReviewError('FACT_REVIEW_LIMIT', `An assertion retains at most ${FACT_REVIEW_HISTORY_MAX} review decisions`);
  const record = await transaction.saveModuleRecord({
    projectId,
    moduleId: FACT_REVIEW_MODULE,
    key: assertionId,
    value: { reviews },
    expectedVersion: current.version,
  });
  return { reviews, version: record.version, record };
}
