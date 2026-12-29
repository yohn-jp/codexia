import { z } from 'zod/v4';

/** Per-work vocabulary an author saved by hand. It is not terminology, a dictionary or a usage claim. */
export const VOCABULARY_MODULE = 'vocabulary';
export const VOCABULARY_EXPRESSION_MAX_LENGTH = 1000;
export const VOCABULARY_MEMO_MAX_LENGTH = 2000;
export const VOCABULARY_RATINGS = ['like', 'avoid'] as const;

export const vocabularyExpression = z
  .string()
  .max(VOCABULARY_EXPRESSION_MAX_LENGTH)
  .refine(value => value.trim() !== '', 'expression is required');
export const vocabularyMemo = z.string().max(VOCABULARY_MEMO_MAX_LENGTH);
export const vocabularyRating = z.enum(VOCABULARY_RATINGS);

/** A UTF-16 half-open range of one immutable Revision. The quote is read from that Revision, never copied here. */
const source = z.strictObject({
  documentId: z.string().min(1).max(64),
  revisionId: z.string().min(1).max(64),
  fromUtf16: z.int().min(0),
  toUtf16: z.int().min(1),
  /** As for evidence anchors: binds the range to its text without copying it. */
  quoteSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  /** The Revision did not travel with an imported work, so the range must not be resolved again. */
  excluded: z.literal(true).optional(),
});

const entry = z.strictObject({
  expression: vocabularyExpression,
  rating: vocabularyRating.optional(),
  memo: vocabularyMemo.optional(),
  source: source.refine(value => value.toUtf16 > value.fromUtf16, 'source range is empty').optional(),
});
/** A removed entry keeps only the marker, so none of the author's text remains in the current record. */
const removed = z.strictObject({ removed: z.literal(true) });
export const vocabularyRecord = z.union([removed, entry]);

export type VocabularyRating = (typeof VOCABULARY_RATINGS)[number];
export type VocabularyEntryRecord = z.infer<typeof entry>;
export type VocabularyRecord = z.infer<typeof vocabularyRecord>;

export interface VocabularyEntry {
  id: string;
  version: number;
  createdAt: string;
  expression: string;
  rating?: VocabularyRating;
  memo?: string;
  source?: {
    documentId: string;
    revisionId: string;
    fromUtf16: number;
    toUtf16: number;
    /** `previous`: an older Revision or a removed document. `unavailable`: the Revision is not part of this work. */
    state: 'current' | 'previous' | 'unavailable';
    /** The source was excluded from the imported work. */
    excluded?: true;
    title?: string;
    quote?: string;
    before?: string;
    after?: string;
  };
}
