import type { PersistenceAnchorView } from '../api';

type EvidenceRange = Pick<PersistenceAnchorView['anchor'], 'fromUtf16' | 'toUtf16' | 'status'>;
type EvidencePosition = EvidenceRange & { documentId: string; revisionId: string };

/** An orphaned anchor is known to be removed only when its range is empty; a remaining range is an unverified observation. */
export function orphanedLabel(from: number, to: number): string {
  return from === to ? '本文から削除' : '位置未確定';
}

export function evidenceRangeLabel({ fromUtf16, toUtf16, status }: EvidenceRange): string {
  if (status !== 'orphaned') return `${fromUtf16}–${toUtf16}`;
  return fromUtf16 === toUtf16 ? 'なし' : `${fromUtf16}–${toUtf16}（未確認の範囲）`;
}

/** Where the anchor is now, relative to the open manuscript. */
export function evidencePositionLabel(anchor: EvidencePosition, documentId?: string, revisionId?: string, clean = false): string {
  if (anchor.status === 'orphaned') {
    const label = orphanedLabel(anchor.fromUtf16, anchor.toUtf16);
    return anchor.fromUtf16 === anchor.toUtf16
      ? `${label} · 現在の位置はありません`
      : `${label} · 保存済みの範囲は現在の位置ではありません`;
  }
  if (anchor.documentId !== documentId) return '別の文書の保存済みRevision';
  if (anchor.revisionId !== revisionId) return '過去の保存済みRevision';
  return clean ? '表示中の保存済みRevision' : '保存済みRevision · 原稿に未保存の変更あり';
}

/** Where the quote was read from. */
export function quoteSourceLabel(source: PersistenceAnchorView['quoteSource']): string {
  if (!source) return '出典を確認できません';
  return source.historical ? '過去の版からの引用 · 現在の本文の位置ではありません' : '根拠の位置と同じRevision';
}

/**
 * Only a confirmed position whose quote was read from that very range may be selected in the manuscript.
 * `quoteSource` is omitted only by a caller that has just verified the quote against the anchor's own range.
 */
export function revealableEvidence({
  anchor,
  quote,
  quoteSource,
}: {
  anchor: EvidenceRange;
  quote: string;
  quoteSource?: PersistenceAnchorView['quoteSource'];
}): boolean {
  return (
    anchor.status === 'confirmed' && anchor.toUtf16 > anchor.fromUtf16 && Boolean(quote) && quoteSource !== null && !quoteSource?.historical
  );
}
