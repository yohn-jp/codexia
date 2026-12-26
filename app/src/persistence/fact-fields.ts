import type { Assertion } from '@codexia/persistence-contracts';
import type { PersistenceFactReview } from '../generated/http/schemas';

export function factFields(proposition: Assertion['proposition']) {
  const { kind, statement, fieldName, fieldValue } = proposition;
  if (kind !== 'knowledge-statement/v1' || typeof statement !== 'string') return null;
  if (fieldName === undefined && fieldValue === undefined) return { name: '', value: '' };
  if (typeof fieldName !== 'string' || typeof fieldValue !== 'string') return null;
  return { name: fieldName, value: fieldValue };
}

export function reviseFact(proposition: Assertion['proposition'], name: string, value: string) {
  const previous = factFields(proposition);
  const fieldName = name.trim();
  const fieldValue = value.trim();
  if (!previous || !fieldName || !fieldValue) return null;
  const statement = `${fieldName}：${fieldValue}`;
  if (Array.from(statement).length > 4000) return null;
  if (previous.name === fieldName && previous.value === fieldValue && proposition.statement === statement) return null;
  return { ...proposition, fieldName, fieldValue, statement };
}

/** `reviews` are decisions on this unsaved value; editing the value or discarding the draft drops them. */
export type FactDraft = {
  preview?: boolean;
  version: number;
  name: string;
  value: string;
  reviews?: PersistenceFactReview[];
  reviewsVersion?: number | null;
};
export type FactDrafts = Readonly<Record<string, FactDraft>>;

export function updateFactDraft(drafts: FactDrafts, id: string, draft: FactDraft | null): FactDrafts {
  const next = { ...drafts };
  if (draft) next[id] = draft;
  else delete next[id];
  return next;
}
