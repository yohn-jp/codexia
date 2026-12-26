export const POSTGRES_REVISION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function isPostgresRevisionId(value: unknown): value is string {
  return typeof value === 'string' && POSTGRES_REVISION_ID.test(value);
}
