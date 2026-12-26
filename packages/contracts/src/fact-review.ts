import { z } from 'zod/v4';

/** Identity of what an author judged in an impact review. Browser and server derive it the same way. */

/** Retained decisions per assertion: twice the 500 evidence rows one review lists. */
export const FACT_REVIEW_HISTORY_MAX = 1000;
export const FACT_REVIEW_BATCH_MAX = 500;
const review = z.strictObject({ evidenceId: z.string(), basis: z.string(), decision: z.enum(['revise', 'checked', 'keep']) });
export const factReviewRecord = z.strictObject({ reviews: z.array(review).max(FACT_REVIEW_HISTORY_MAX) });
export const factReviewBatchInput = z
  .array(review.extend({ evidenceId: z.string().uuid(), basis: z.string().min(1).max(1024) }))
  .min(1)
  .max(FACT_REVIEW_BATCH_MAX);

export async function factDigest({ statement, fieldName, fieldValue }: Readonly<Record<string, unknown>>) {
  const value = JSON.stringify([statement, fieldName, fieldValue]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function reviewBasis(fact: string, role: string, anchor: { documentId: string; quoteSha256: string }) {
  return JSON.stringify([fact, role, anchor.documentId, anchor.quoteSha256]);
}
