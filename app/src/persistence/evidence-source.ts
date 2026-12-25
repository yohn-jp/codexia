import type { PersistenceAnchorView } from '../api';

type EvidencePosition = { documentId: string; revisionId: string; status: PersistenceAnchorView['anchor']['status'] };

/** Where the anchor is now, relative to the open manuscript. */
export function evidencePositionLabel(anchor: EvidencePosition, documentId?: string, revisionId?: string, clean = false): string {
  if (anchor.status === 'orphaned') return '本文から削除 · 現在の位置はありません';
  if (anchor.documentId !== documentId) return '別の文書の保存済みRevision';
  if (anchor.revisionId !== revisionId) return '過去の保存済みRevision';
  return clean ? '表示中の保存済みRevision' : '保存済みRevision · 原稿に未保存の変更あり';
}

/** Where the quote was read from. */
export function quoteSourceLabel(source: PersistenceAnchorView['quoteSource']): string {
  if (!source) return '出典を確認できません';
  return source.historical ? '過去の版からの引用 · 現在の本文の位置ではありません' : '根拠の位置と同じRevision';
}

/** Only a confirmed position whose quote was read from that very range may be selected in the manuscript. */
export function revealableEvidence({
  anchor,
  quote,
  quoteSource,
}: {
  anchor: Pick<PersistenceAnchorView['anchor'], 'fromUtf16' | 'toUtf16' | 'status'>;
  quote: string;
  quoteSource?: PersistenceAnchorView['quoteSource'];
}): boolean {
  return anchor.status === 'confirmed' && anchor.toUtf16 > anchor.fromUtf16 && Boolean(quote) && !quoteSource?.historical;
}
