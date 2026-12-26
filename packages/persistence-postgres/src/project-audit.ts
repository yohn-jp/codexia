import type { ProjectAuditEntry, ProjectAuditPage, ProjectId } from '@codexia/persistence-contracts';
import type { PoolClient } from 'pg';
import { validationError } from './persistence-errors.js';

function decodeCursor(cursor: string | undefined): readonly [string, string] | readonly [null, null] {
  if (cursor === undefined) return [null, null];
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(value[0]) &&
      Number.isFinite(Date.parse(value[0])) &&
      value[1].length > 0 &&
      value[1].length <= 1024 &&
      !value[1].includes('\0')
    )
      return [value[0], value[1]];
  } catch {
    // Invalid cursors fail closed.
  }
  throw validationError('Invalid project audit cursor');
}

/** Existing revision/change-set/application receipts are the authority. Only missing owner receipts are new rows. */
export async function listProjectAudit(
  client: PoolClient,
  projectId: ProjectId,
  limit: number,
  cursor?: string,
): Promise<ProjectAuditPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('Invalid project audit page size');
  const [before, beforeId] = decodeCursor(cursor);
  const result = await client.query<{ entry: ProjectAuditEntry; sort_at: string }>(
    `WITH native AS (
       SELECT * FROM change_set WHERE project_id = $1 AND status = 'applied'
     ), core AS (
       SELECT DISTINCT ON (receipt->>'operationId', receipt->>'generation', operation_payload)
          m.key, m.value, m.updated_at, receipt
       FROM module_record m
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(m.value->'applications', '[]'::jsonb)) AS app(receipt)
       CROSS JOIN LATERAL jsonb_array_elements(m.value->'proposal'->'operations') AS ops(operation_payload)
       WHERE m.project_id = $1 AND m.module_id = 'core.authority.proposals' AND m.key LIKE 'proposal:%'
         AND operation_payload->>'id'=receipt->>'operationId' AND operation_payload->>'generation'=receipt->>'generation'
       ORDER BY receipt->>'operationId', receipt->>'generation', operation_payload, m.key
     ), entries AS (
       SELECT 'owner:' || id AS id, 'owner-operation' AS source, operation, 'owner' AS actor_kind,
          actor_id, NULL::text AS client_id, created_at AS occurred_at, created_at AS sort_at, targets,
          before_version, after_version, CASE WHEN jsonb_array_length(targets)=1 AND targets->0->>'resource'='document' THEN targets->0->>'id' END AS document_id, NULL::text AS base_revision_id,
          NULL::text AS revision_id, NULL::text AS change_set_id, NULL::text AS proposal_id
       FROM project_operation_audit WHERE project_id = $1
       UNION ALL
       SELECT 'native:' || id, 'native-change-set',
          CASE WHEN jsonb_array_length(operations)=1 THEN operations->0->>'type' ELSE 'native.change-set.apply' END,
          CASE WHEN provenance->'details'->>'mode'='coauthor' THEN 'external-agent' ELSE 'owner' END,
          CASE WHEN provenance->'details'->>'mode'='coauthor' THEN provenance->'details'->>'subject' ELSE approved_by END,
          CASE WHEN provenance->'details'->>'mode'='coauthor' THEN provenance->'details'->>'clientId' END,
          applied_at, applied_at, write_set,
          (application_result->>'beforeProjectVersion')::integer,
          COALESCE((application_result->>'afterProjectVersion')::integer, (provenance->'details'->>'appliedProjectVersion')::integer),
          NULL::text, NULL::text, NULL::text, id::text, NULL::text
       FROM native
       UNION ALL
       SELECT 'core:' || jsonb_build_array(receipt->>'operationId',receipt->>'generation',COALESCE(receipt->>'operationDigest',key))::text, 'core-proposal',
          'core.proposal.apply', CASE WHEN receipt->>'appliedBy' IS NULL THEN 'unknown' ELSE 'owner' END,
          receipt->>'appliedBy', NULL::text,
          (receipt->>'appliedAt')::timestamptz, COALESCE((receipt->>'appliedAt')::timestamptz,updated_at),
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('resource','path','id',r->>'path')), '[]'::jsonb)
           FROM jsonb_array_elements(receipt->'revisions') r),
          (receipt->>'beforeProjectVersion')::integer, (receipt->>'projectVersion')::integer,
          NULL::text, NULL::text, NULL::text, NULL::text, value->'proposal'->>'id'
       FROM core
       UNION ALL
       SELECT 'edit:' || e.idempotency_key, 'edit-operation', operation_type, CASE WHEN e.audit_actor_id IS NULL THEN 'unknown' ELSE 'owner' END, COALESCE(e.audit_actor_id,r.author_id), NULL::text,
          e.created_at, e.created_at, jsonb_build_array(jsonb_build_object('resource','document','id',e.document_id)),
          e.before_project_version, e.after_project_version, e.document_id::text, e.base_revision_id::text, e.new_revision_id::text,
          NULL::text, NULL::text
       FROM edit_operation e JOIN document_revision r
         ON r.project_id=e.project_id AND r.document_id=e.document_id AND r.id=e.new_revision_id
       WHERE e.project_id=$1
         AND NOT EXISTS (SELECT FROM native n, LATERAL jsonb_array_elements(n.application_result->'results') nr
           WHERE nr->'revision'->>'id'=e.new_revision_id::text)
         AND NOT EXISTS (SELECT FROM core c WHERE c.receipt->>'operationDigest'=split_part(e.idempotency_key,':',1))
     )
     SELECT jsonb_build_object(
       'id',id,'source',source,'operation',operation,'actorKind',actor_kind,'actorId',actor_id,'clientId',client_id,
       'occurredAt', CASE WHEN occurred_at IS NULL THEN NULL ELSE to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END,
       'targets',targets,'beforeVersion',before_version,'afterVersion',after_version,
       'documentId',document_id,'baseRevisionId',base_revision_id,'revisionId',revision_id,'changeSetId',change_set_id,'proposalId',proposal_id
     ) AS entry, to_char(sort_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_at
     FROM entries WHERE $2::timestamptz IS NULL OR (sort_at,id) < ($2::timestamptz,$3::text)
     ORDER BY sort_at DESC,id DESC LIMIT $4`,
    [projectId, before, beforeId, limit + 1],
  );
  const rows = result.rows.slice(0, limit);
  const last = rows.at(-1);
  return {
    entries: rows.map(row => row.entry),
    nextCursor:
      result.rows.length > limit && last ? Buffer.from(JSON.stringify([last.sort_at, last.entry.id])).toString('base64url') : null,
  };
}
