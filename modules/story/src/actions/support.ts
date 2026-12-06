import type { ObjectValue } from '../operations.js';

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
