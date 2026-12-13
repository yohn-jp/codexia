/** The source kept changing while protection was recorded. It carries no wording: the caller reports the `edited-during-protection` block reason and the display layer words it. */
export class EditedDuringProtectionError extends Error {}

/** The parts of a stored recovery record that decide whether two reads describe the same state. */
export interface RecoveryRecord {
  generation: number;
  baseRevisionId: string;
  markdown: string;
  pendingSave?: { idempotencyKey: string } | undefined;
}

/** Whether two reads of a document's recovery record describe the same state, including its bound operation. */
export function sameRecoverySnapshot(left: RecoveryRecord | undefined, right: RecoveryRecord | undefined): boolean {
  if (!left || !right) return left === right;
  return (
    left.generation === right.generation &&
    left.baseRevisionId === right.baseRevisionId &&
    left.markdown === right.markdown &&
    left.pendingSave?.idempotencyKey === right.pendingSave?.idempotencyKey
  );
}

/**
 * A document read (head and recovery record) is applied only while it still matches the journal. The read can be
 * old by the time it is applied: an operation of this document may have been confirmed and acknowledged meanwhile,
 * and applying the older record would bring that operation, its base and its text back. When the record changed,
 * the head and record are read again together. Returns `null` when the request is no longer current.
 */
export async function settleRecoveryTarget<T extends { draft: RecoveryRecord | undefined }>(input: {
  target: T;
  readDraft(): Promise<RecoveryRecord | undefined>;
  readTarget(): Promise<T | null>;
  isCurrent(): boolean;
  maxRereads?: number;
}): Promise<T | null> {
  let target = input.target;
  const limit = input.maxRereads ?? 3;
  for (let attempt = 0; ; attempt += 1) {
    const latest = await input.readDraft();
    if (!input.isCurrent()) return null;
    if (sameRecoverySnapshot(target.draft, latest)) return target;
    if (attempt >= limit) throw new Error('回復記録が更新され続けているため、文書を開けませんでした。もう一度お試しください。');
    const reread = await input.readTarget();
    if (!reread) return null;
    target = reread;
  }
}

/**
 * Brings a read document to the point where it may be applied: the source is protected (when a transition grant is
 * needed), the read is checked against the journal, and the grant is confirmed in the same synchronous step that
 * applies the document. Every await in between can outdate either side: the read (an operation was acknowledged) or
 * the grant (more input, a composition began, a newer selection). When the grant no longer holds the source is
 * protected again and the read is checked again, a bounded number of times. Returns `null` when the document must not
 * be applied (the request is no longer current, the transition was refused, or the source's own conditions changed), and
 * otherwise what `apply` returned.
 */
export async function readyTargetForApply<T extends { draft: RecoveryRecord | undefined }, R>(input: {
  target: T;
  /** Protects the source and obtains a grant. Absent for a refresh of the open document, which has no grant. */
  protect?: () => Promise<boolean>;
  /** Whether the grant (or, without one, the source's own conditions) still holds. */
  confirm(): boolean;
  /**
   * Applies the document. It runs in the same synchronous step as the confirmation that just succeeded, with no await
   * between them, so nothing that was already queued can run between the two. It must be synchronous.
   */
  apply(target: T): R;
  readDraft(): Promise<RecoveryRecord | undefined>;
  readTarget(): Promise<T | null>;
  isCurrent(): boolean;
  maxAttempts?: number;
}): Promise<R | null> {
  let target = input.target;
  const attempts = input.maxAttempts ?? 3;
  for (let attempt = 0; ; attempt += 1) {
    if (input.protect && (!(await input.protect()) || !input.isCurrent())) return null;
    const settled = await settleRecoveryTarget({
      target,
      readDraft: input.readDraft,
      readTarget: input.readTarget,
      isCurrent: input.isCurrent,
    });
    if (!settled || !input.isCurrent()) return null;
    target = settled;
    if (input.confirm()) return input.apply(target);
    // Without a grant there is nothing to ask for again: the source changed, so the refresh is dropped.
    if (!input.protect) return null;
    if (attempt + 1 >= attempts) throw new EditedDuringProtectionError();
  }
}
