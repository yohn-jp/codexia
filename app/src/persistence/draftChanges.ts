import type { PersistenceSaveRequest } from '../application/persistence-save-protocol';
import type { ActiveDocument } from '../application/persistence-save-state';
import { applyTextChanges, composeTextChanges, type TextChange } from '../editor/evidence';
import type { PersistenceDraftTextChanges } from '../storage/journal';

/** A save operation that was started and may still need its receipt reconciled. */
export type PendingSave = PersistenceSaveRequest;

export function composeDraftChanges(
  current: Pick<ActiveDocument, 'baseMarkdown' | 'markdown' | 'textChanges'>,
  pending: PendingSave | undefined,
  markdown: string,
  changes: TextChange[],
): PersistenceDraftTextChanges {
  const baseMarkdown = pending?.markdown ?? current.baseMarkdown;
  const afterSaveKey = pending?.idempotencyKey;
  if (markdown === baseMarkdown) return { changes: [], afterSaveKey };
  const previous = current.textChanges;
  const preceding =
    current.markdown === baseMarkdown
      ? []
      : previous && previous.afterSaveKey === afterSaveKey
        ? previous.changes
        : minimalTextChanges(baseMarkdown, current.markdown);
  return {
    changes: composeTextChanges(baseMarkdown, preceding, changes).filter(
      change => baseMarkdown.slice(change.from, change.to) !== change.insert,
    ),
    afterSaveKey,
  };
}

export function recoveredTextChanges(
  value: PersistenceDraftTextChanges | undefined,
  base: string,
  markdown: string,
  pending: PendingSave | undefined,
): PersistenceDraftTextChanges | undefined {
  if (!value || !Array.isArray(value.changes)) return undefined;
  if (value.afterSaveKey !== undefined) {
    if (!pending || value.afterSaveKey !== pending.idempotencyKey) return undefined;
    base = pending.markdown;
  }
  let previousEnd = 0;
  for (const change of value.changes) {
    if (
      !change ||
      !Number.isSafeInteger(change.from) ||
      !Number.isSafeInteger(change.to) ||
      change.from < previousEnd ||
      change.to < change.from ||
      change.to > base.length ||
      typeof change.insert !== 'string'
    )
      return undefined;
    previousEnd = change.to;
  }
  return applyTextChanges(base, value.changes) === markdown ? value : undefined;
}

export function minimalTextChanges(source: string, target: string): TextChange[] {
  if (source === target) return [];
  const sourcePoints = Array.from(source);
  const targetPoints = Array.from(target);
  let prefix = 0;
  while (prefix < sourcePoints.length && prefix < targetPoints.length && sourcePoints[prefix] === targetPoints[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < sourcePoints.length - prefix &&
    suffix < targetPoints.length - prefix &&
    sourcePoints[sourcePoints.length - suffix - 1] === targetPoints[targetPoints.length - suffix - 1]
  )
    suffix += 1;
  const from = sourcePoints.slice(0, prefix).join('').length;
  const to = sourcePoints.slice(0, sourcePoints.length - suffix).join('').length;
  const insert = targetPoints.slice(prefix, targetPoints.length - suffix).join('');
  return [{ from, to, insert }];
}
