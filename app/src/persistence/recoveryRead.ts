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
