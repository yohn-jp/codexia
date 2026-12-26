import type { Assertion, EvidenceRole } from '@codexia/persistence-contracts';
import type { PersistenceFactReview } from '../generated/http/schemas';

export type Review = PersistenceFactReview;
export type Decision = Review['decision'];
export const decisionLabels: Record<Decision, string> = { revise: '要修正', checked: '確認済み', keep: '意図的に維持' };

// Match a preview to its saved value, even when the author subsequently confirms it.
export async function factDigest({ statement, fieldName, fieldValue }: Assertion['proposition']) {
  const value = JSON.stringify([statement, fieldName, fieldValue]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function reviewBasis(fact: string, role: EvidenceRole, anchor: { documentId: string; quoteSha256: string }) {
  return JSON.stringify([fact, role, anchor.documentId, anchor.quoteSha256]);
}

export function reviewsByEvidence(entries: readonly Review[]) {
  const history = new Map<string, Review[]>();
  for (const entry of entries) {
    const group = history.get(entry.evidenceId);
    if (group) group.push(entry);
    else history.set(entry.evidenceId, [entry]);
  }
  return history;
}

/** A decision on an unsaved change overlays the saved history without becoming part of it. */
export function reviewState(entries: readonly Review[], basis: string | null, unsaved?: Review) {
  const [latest, ...older] = unsaved ? [unsaved, ...entries] : entries;
  const current = latest?.basis === basis ? latest : null;
  return { latest, older, basis, current, pending: !current || current.decision === 'revise' };
}
