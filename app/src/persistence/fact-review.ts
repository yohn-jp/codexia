import type { Assertion, EvidenceRole } from '@codexia/persistence-contracts';
import { z } from 'zod';

const decision = z.enum(['revise', 'checked', 'keep']);
export type Decision = z.infer<typeof decision>;
export const decisionLabels: Record<Decision, string> = { revise: '要修正', checked: '確認済み', keep: '意図的に維持' };

const history = z.array(z.object({ evidenceId: z.string(), basis: z.string(), decision }));
export type History = z.infer<typeof history>;

export function reviewKey(scope: string, assertionId: string) {
  return JSON.stringify(['codexia:fact-review:v1', scope, assertionId]);
}

// Match a preview to its saved value, even when the author subsequently confirms it.
export async function factDigest({ statement, fieldName, fieldValue }: Assertion['proposition']) {
  const value = JSON.stringify([statement, fieldName, fieldValue]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function reviewBasis(fact: string, role: EvidenceRole, anchor: { documentId: string; quoteSha256: string }) {
  return JSON.stringify([fact, role, anchor.documentId, anchor.quoteSha256]);
}

export function readReviews(storage: Pick<Storage, 'getItem'>, key: string): History {
  const raw = storage.getItem(key);
  return raw === null ? [] : history.parse(JSON.parse(raw));
}

export function recordReview(storage: Pick<Storage, 'getItem' | 'setItem'>, key: string, entry: History[number]) {
  const entries = readReviews(storage, key);
  const previous = entries.find(item => item.evidenceId === entry.evidenceId);
  // Correct a choice for the same passage in place, retaining decisions on earlier versions.
  if (previous?.basis === entry.basis) previous.decision = entry.decision;
  else entries.unshift(entry);
  storage.setItem(key, JSON.stringify(entries));
  return entries;
}

export function reviewsByEvidence(entries: History) {
  const history = new Map<string, History>();
  for (const entry of entries) {
    const group = history.get(entry.evidenceId);
    if (group) group.push(entry);
    else history.set(entry.evidenceId, [entry]);
  }
  return history;
}

export function reviewState(entries: History, basis: string | null) {
  const [latest, ...older] = entries;
  const current = latest?.basis === basis ? latest : null;
  return { latest, older, basis, current, pending: !current || current.decision === 'revise' };
}
