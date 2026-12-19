import { createHash } from 'node:crypto';
import { type EvidenceAnchor, splitsUtf16SurrogatePair, type TextChange } from '@codexia/persistence-contracts';

export function bodyDigest(markdown: string): string {
  return createHash('sha256').update(markdown, 'utf8').digest('hex');
}

export function restoreTextChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];

  const sharedLength = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < sharedLength && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;

  let suffix = 0;
  while (suffix < sharedLength && before.charCodeAt(before.length - suffix - 1) === after.charCodeAt(after.length - suffix - 1)) {
    suffix++;
  }

  // When the matches overlap, repeated text could belong to either edge of the edit.
  // Preserve only the portions that are unchanged under both alignments.
  let fromUtf16 = Math.min(prefix, sharedLength - suffix);
  let retainedSuffix = Math.min(suffix, sharedLength - prefix);
  if (splitsUtf16SurrogatePair(before, fromUtf16) || splitsUtf16SurrogatePair(after, fromUtf16)) fromUtf16--;
  if (splitsUtf16SurrogatePair(before, before.length - retainedSuffix) || splitsUtf16SurrogatePair(after, after.length - retainedSuffix)) {
    retainedSuffix--;
  }
  return [{ fromUtf16, toUtf16: before.length - retainedSuffix, insert: after.slice(fromUtf16, after.length - retainedSuffix) }];
}

export function mapTextOffset(
  offset: number,
  changes: readonly TextChange[],
  boundary: 'start' | 'end',
  insideReplacement: -1 | 1,
): number {
  let delta = 0;
  for (const change of changes) {
    const insertedLength = change.insert.length;
    const removedLength = change.toUtf16 - change.fromUtf16;
    if (offset < change.fromUtf16) break;
    // A replacement starts after its left boundary. Insertions exactly on
    // either boundary stay outside the quote, even if another edit touches it.
    if (offset === change.fromUtf16 && (removedLength > 0 || boundary === 'end')) break;
    if (offset < change.toUtf16) return change.fromUtf16 + delta + (insideReplacement > 0 ? insertedLength : 0);
    delta += insertedLength - removedLength;
  }
  return offset + delta;
}

export function textAnchorWasTouched(anchor: Pick<EvidenceAnchor, 'fromUtf16' | 'toUtf16'>, changes: readonly TextChange[]): boolean {
  return changes.some(change =>
    change.fromUtf16 === change.toUtf16
      ? change.fromUtf16 > anchor.fromUtf16 && change.fromUtf16 < anchor.toUtf16
      : change.fromUtf16 < anchor.toUtf16 && change.toUtf16 > anchor.fromUtf16,
  );
}
