import { createHash } from 'node:crypto';
import type { StoryEntity } from '../domain/types.js';
import type { ObjectValue } from '../operations.js';

export const STORY_STATE_ROOT = 'meta/scriptorium/modules/story';
export const STATE_PROPOSALS_PATH = `${STORY_STATE_ROOT}/state-proposals.jsonl`;

export function manuscriptTextHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function requestedOperationId(input: ObjectValue): string | undefined {
  const value = input.operationId ?? input.operation_id;
  if (value === undefined) return undefined;
  return stringValue(value, 'operationId');
}

export function assertSourceRevision(input: ObjectValue, current: string, label = 'base_revision'): void {
  const expected = input.baseRevision ?? input.base_revision;
  if (expected !== undefined && expected !== current) {
    throw Object.assign(new Error(`Stale ${label}: the Story data changed after the selected snapshot`), {
      code: 'operation_precondition_conflict',
    });
  }
}

export function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

export function slugifyHint(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

export function contentRevision(value: unknown): string {
  return `"sha256-${createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')}"`;
}
export function sourceEntityRevision(entity: Pick<StoryEntity, 'raw' | 'body'>): string {
  return contentRevision({ raw: entity.raw, body: entity.body ?? null });
}

export function entityCollectionRevision(entities: Iterable<Pick<StoryEntity, 'id' | 'raw' | 'body'>>): string {
  return contentRevision(
    [...entities].map(entity => [entity.id, sourceEntityRevision(entity)]).sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}
