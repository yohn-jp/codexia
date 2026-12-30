/** Display wording of Knowledge/anchor/alias/relation lifecycle statuses, shared by every Knowledge inspector surface. */
const KNOWLEDGE_STATUS_LABELS: Record<string, string> = {
  proposed: '候補',
  confirmed: '作者確定',
  ambiguous: '曖昧',
  candidate: '候補',
  needs_review: '要確認',
  orphaned: '孤立',
  stale: '古い状態',
  rejected: '却下',
  retired: '退役',
};

const KNOWLEDGE_TYPE_LABELS: Record<string, string> = {
  person: '人物',
  character: '人物',
  place: '場所',
  event: '出来事',
  setting: '設定',
  term: '用語',
  object: '物・道具',
  organization: '組織',
  item: '道具',
  thread: '伏線',
};

export const ASSERTION_MODALITY_LABELS: Record<string, string> = {
  fact: '世界の事実',
  belief: '人物の認識',
  disclosure: '読者への開示',
  hypothesis: '仮説',
};

/** Stored values are free strings in places; an unlisted one stays visible instead of being merged into a label. */
function labelOf(labels: Record<string, string>, value: string): string | undefined {
  return Object.hasOwn(labels, value) ? labels[value] : undefined;
}

export function knowledgeStatusLabel(status: string): string {
  return labelOf(KNOWLEDGE_STATUS_LABELS, status) ?? `${status} · 状態を確認`;
}

export function knowledgeTypeLabel(type: string): string {
  return labelOf(KNOWLEDGE_TYPE_LABELS, type) ?? type;
}

export function assertionModalityLabel(modality: string): string {
  return labelOf(ASSERTION_MODALITY_LABELS, modality) ?? modality;
}

/** A perspective is free text; only the stored default has a display word. */
export function perspectiveLabel(perspective: string): string {
  return perspective === 'author' ? '作者' : perspective;
}
