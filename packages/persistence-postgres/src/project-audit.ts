import type { ProjectAuditCursor, ProjectAuditEntry, ProjectAuditPage, ProjectId } from '@codexia/persistence-contracts';
import type { PoolClient } from 'pg';
import { validationError } from './persistence-errors.js';
import { readQuery } from './query-assets.js';

const LIST_PROJECT_AUDIT_SQL = readQuery('project/list-audit');

/** Existing revision/change-set/application receipts are the authority. Only missing owner receipts are new rows. */
export async function listProjectAudit(
  client: PoolClient,
  projectId: ProjectId,
  limit: number,
  cursor?: ProjectAuditCursor,
): Promise<ProjectAuditPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('Invalid project audit page size');
  const [before, beforeId] = cursor ?? [null, null];
  const result = await client.query<{ entry: ProjectAuditEntry; sort_at: string }>(LIST_PROJECT_AUDIT_SQL, [
    projectId,
    before,
    beforeId,
    limit + 1,
  ]);
  const rows = result.rows.slice(0, limit);
  const last = rows.at(-1);
  return {
    entries: rows.map(row => row.entry),
    nextCursor:
      result.rows.length > limit && last ? Buffer.from(JSON.stringify([last.sort_at, last.entry.id])).toString('base64url') : null,
  };
}
