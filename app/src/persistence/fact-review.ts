import type { PersistenceFactReview } from '../generated/http/schemas';

export type Review = PersistenceFactReview;
export type Decision = Review['decision'];
export const decisionLabels: Record<Decision, string> = { revise: '要修正', checked: '確認済み', keep: '意図的に維持' };

export function factReviewFailure(code: string | undefined) {
  if (code === 'FACT_REVIEW_LIMIT') return 'この命題の判断の履歴が上限に達したため、新しい判断は保存できません。';
  if (code === 'FACT_REVIEW_STALE') return '設定や根拠が更新されています。内容を確認して選び直してください。';
  if (code === 'FACT_REVIEW_CONFLICT') return '判断が別の操作で更新されました。内容を確認して選び直してください。';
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
