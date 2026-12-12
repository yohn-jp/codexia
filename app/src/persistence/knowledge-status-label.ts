/** Display wording of Knowledge/anchor/alias/relation lifecycle statuses, shared by every Knowledge inspector surface. */
const KNOWLEDGE_STATUS_LABELS: Record<string, string> = {
  proposed: '候補',
  confirmed: '確認済み',
  ambiguous: '曖昧',
  candidate: '候補',
  needs_review: '要確認',
  orphaned: '孤立',
  stale: '古い状態',
  rejected: '却下',
  retired: '退役',
};

export function knowledgeStatusLabel(status: string): string {
  return `${status} · ${KNOWLEDGE_STATUS_LABELS[status] ?? '状態を確認'}`;
}
