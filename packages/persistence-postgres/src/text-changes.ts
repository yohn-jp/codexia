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

function mapTextOffset(offset: number, changes: readonly TextChange[], boundary: 'start' | 'end', insideReplacement: -1 | 1): number {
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

function textAnchorWasTouched(anchor: Pick<EvidenceAnchor, 'fromUtf16' | 'toUtf16'>, changes: readonly TextChange[]): boolean {
  return changes.some(change =>
    change.fromUtf16 === change.toUtf16
      ? change.fromUtf16 > anchor.fromUtf16 && change.fromUtf16 < anchor.toUtf16
      : change.fromUtf16 < anchor.toUtf16 && change.toUtf16 > anchor.fromUtf16,
  );
}

/** Carries an anchor onto the edited body and reports whether the edit withdraws its confirmed mentions. */
export function advanceTextAnchor(
  anchor: EvidenceAnchor,
  changes: readonly TextChange[],
  nextMarkdown: string,
): Pick<EvidenceAnchor, 'id' | 'fromUtf16' | 'toUtf16' | 'quoteSha256' | 'status'> & { revokesMentions: boolean } {
  const wasOrphaned = anchor.status === 'orphaned';
  const touched = !wasOrphaned && textAnchorWasTouched(anchor, changes);
  const mappedFrom = mapTextOffset(anchor.fromUtf16, changes, 'start', touched ? -1 : 1);
  const mappedTo = mapTextOffset(anchor.toUtf16, changes, 'end', touched ? 1 : -1);
  const fromUtf16 = Math.min(nextMarkdown.length, Math.max(0, mappedFrom));
  const toUtf16 = Math.min(nextMarkdown.length, Math.max(fromUtf16, mappedTo));
  const status = wasOrphaned || fromUtf16 === toUtf16 ? 'orphaned' : touched ? 'needs_review' : anchor.status;
  const quoteSha256 = fromUtf16 < toUtf16 ? bodyDigest(nextMarkdown.slice(fromUtf16, toUtf16)) : anchor.quoteSha256;
  return { id: anchor.id, fromUtf16, toUtf16, quoteSha256, status, revokesMentions: touched || status === 'orphaned' };
}
