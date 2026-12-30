import type { ProjectAuditCursor, ProjectId, ProjectPageCursor, ReviewReference } from '@codexia/persistence-contracts';

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function encodeProjectPageCursor(cursor: ProjectPageCursor): string {
  return Buffer.from(JSON.stringify({ updatedAt: cursor.updatedAt, id: cursor.id }), 'utf8').toString('base64url');
}

// Both project and audit continuations are bounded canonical base64url JSON.
function decodeCursorJson(value: string): unknown {
  if (value.length < 1 || value.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error('Invalid project cursor');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error('Invalid project cursor');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid project cursor');
  }
}

export function decodeProjectPageCursor(value: string | null): ProjectPageCursor | undefined {
  if (value === null) return undefined;
  const parsed = decodeCursorJson(value);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid project cursor');
  const cursor = parsed as Record<string, unknown>;
  if (
    Object.keys(cursor).length !== 2 ||
    !Object.hasOwn(cursor, 'updatedAt') ||
    !Object.hasOwn(cursor, 'id') ||
    typeof cursor.updatedAt !== 'string' ||
    typeof cursor.id !== 'string' ||
    !PROJECT_ID.test(cursor.id)
  ) {
    throw new Error('Invalid project cursor');
  }
  const time = Date.parse(cursor.updatedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== cursor.updatedAt) throw new Error('Invalid project cursor');
  return { updatedAt: cursor.updatedAt, id: cursor.id as ProjectId };
}

export function decodeProjectAuditCursor(cursor: string | null): ProjectAuditCursor | undefined {
  if (cursor === null) return undefined;
  try {
    const value = decodeCursorJson(cursor);
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(value[0]) &&
      !value[0].startsWith('0000-') &&
      Number.isFinite(Date.parse(value[0])) &&
      new Date(value[0]).toISOString().slice(0, 23) === value[0].slice(0, 23) &&
      value[1].length > 0 &&
      value[1].length <= 1024 &&
      !value[1].includes('\0')
    )
      return [value[0], value[1]];
  } catch {
    // Invalid cursors fail closed.
  }
  throw new Error('Invalid project audit cursor');
}

export function encodeReviewFeedCursor({ kind, id, createdAt }: ReviewReference): string {
  return Buffer.from(JSON.stringify([kind, id, createdAt]), 'utf8').toString('base64url');
}

export function decodeReviewFeedCursor(cursor: string | null): ReviewReference | undefined {
  if (cursor === null) return undefined;
  const value = decodeCursorJson(cursor);
  if (Array.isArray(value) && value.length === 3) {
    const [kind, id, createdAt] = value as unknown[];
    if (
      (kind === 'core-proposal' || kind === 'native-change-set') &&
      typeof id === 'string' &&
      id.length > 0 &&
      id.length <= 256 &&
      !id.includes('\0') &&
      typeof createdAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(createdAt) &&
      Number.isFinite(Date.parse(createdAt))
    )
      return { kind, id, createdAt };
  }
  throw new Error('Invalid review cursor');
}
