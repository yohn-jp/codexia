import { createHash } from 'node:crypto';
import { type EvidenceAnchor, type TextChange, textReplacementChanges } from '@codexia/persistence-contracts';

export function bodyDigest(markdown: string): string {
  return createHash('sha256').update(markdown, 'utf8').digest('hex');
}

/**
 * Drops the text a partial replacement leaves as it was, so that replacing a range with a mostly identical one
 * only affects evidence on what differs. A replacement of the whole base body stays as supplied and affects all
 * of its evidence. This is for mapping anchors; the recorded changes are not rewritten.
 */
export function narrowTextChanges(baseMarkdown: string, changes: readonly TextChange[]): TextChange[] {
  return changes.flatMap(change => {
    if (change.fromUtf16 === 0 && change.toUtf16 === baseMarkdown.length) return [change];
    return textReplacementChanges(baseMarkdown.slice(change.fromUtf16, change.toUtf16), change.insert).map(edit => ({
      fromUtf16: change.fromUtf16 + edit.fromUtf16,
      toUtf16: change.fromUtf16 + edit.toUtf16,
      insert: edit.insert,
    }));
  });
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

/** Carries an anchor onto the edited body and reports what that edit requires to be recorded. */
export function advanceTextAnchor(
  anchor: EvidenceAnchor,
  changes: readonly TextChange[],
  nextMarkdown: string,
): Pick<EvidenceAnchor, 'id' | 'fromUtf16' | 'toUtf16' | 'quoteSha256' | 'status'> & { recordsHistory: boolean; revokesMentions: boolean } {
  const wasOrphaned = anchor.status === 'orphaned';
  const touched = !wasOrphaned && textAnchorWasTouched(anchor, changes);
  const mappedFrom = mapTextOffset(anchor.fromUtf16, changes, 'start', touched ? -1 : 1);
  const mappedTo = mapTextOffset(anchor.toUtf16, changes, 'end', touched ? 1 : -1);
  const fromUtf16 = Math.min(nextMarkdown.length, Math.max(0, mappedFrom));
  const toUtf16 = Math.min(nextMarkdown.length, Math.max(fromUtf16, mappedTo));
  const status = wasOrphaned || fromUtf16 === toUtf16 ? 'orphaned' : touched ? 'needs_review' : anchor.status;
  const quoteSha256 = fromUtf16 < toUtf16 ? bodyDigest(nextMarkdown.slice(fromUtf16, toUtf16)) : anchor.quoteSha256;
  // An orphaned anchor that stays empty has no new position to record. Appending empty rows would push the
  // entry holding its original quote out of the bounded history that readers resolve the quote from.
  const recordsHistory = !(wasOrphaned && anchor.fromUtf16 === anchor.toUtf16 && fromUtf16 === toUtf16);
  return { id: anchor.id, fromUtf16, toUtf16, quoteSha256, status, recordsHistory, revokesMentions: touched || status === 'orphaned' };
}
