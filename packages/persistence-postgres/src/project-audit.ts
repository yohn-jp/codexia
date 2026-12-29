import type { ProjectAuditCursor, ProjectAuditEntry, ProjectAuditPage, ProjectId } from '@codexia/persistence-contracts';
import type { PoolClient } from 'pg';
import { validationError } from './persistence-errors.js';

/** Existing revision/change-set/application receipts are the authority. Only missing owner receipts are new rows. */
export async function listProjectAudit(
  client: PoolClient,
  projectId: ProjectId,
  limit: number,
  cursor?: ProjectAuditCursor,
): Promise<ProjectAuditPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validationError('Invalid project audit page size');
  const [before, beforeId] = cursor ?? [null, null];
  const result = await client.query<{ entry: ProjectAuditEntry; sort_at: string }>(
    `WITH native AS (
       SELECT * FROM change_set WHERE project_id = $1 AND status = 'applied'
     ), core AS (
       SELECT DISTINCT ON (receipt->>'operationId', receipt->>'generation', operation_identity)
          m.key, m.value->'proposal'->>'id' AS proposal_id, m.value->'coauthor' AS coauthor, receipt,
          CASE WHEN count(*) OVER (PARTITION BY receipt->>'operationId', receipt->>'generation', COALESCE(receipt->>'operationDigest', m.key))=1
            THEN m.value->'createdBy' END AS creator,
          COALESCE(receipt->>'operationDigest', m.key) AS operation_identity
       FROM module_record m
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(m.value->'applications', '[]'::jsonb)) AS app(receipt)
       WHERE m.project_id = $1 AND m.module_id = 'core.authority.proposals' AND m.key LIKE 'proposal:%'
       ORDER BY receipt->>'operationId', receipt->>'generation', operation_identity, (m.value->'coauthor' IS NOT NULL) DESC, m.key
     ), imported AS (
       SELECT created_at,value FROM module_record WHERE project_id=$1 AND module_id='core.portable.archive' AND key='import-receipt'
     ), entries AS (
       SELECT 'owner:' || id AS id, 'owner-operation' AS source, operation, 'owner' AS actor_kind,
          actor_id, NULL::text AS client_id, created_at AS occurred_at, created_at AS sort_at, targets,
          before_version, after_version, CASE WHEN jsonb_array_length(targets)=1 AND targets->0->>'resource'='document' THEN targets->0->>'id' END AS document_id, NULL::text AS base_revision_id,
          NULL::text AS revision_id, NULL::text AS change_set_id, NULL::text AS proposal_id, NULL::jsonb AS proposer
       FROM project_operation_audit WHERE project_id = $1
       UNION ALL
       SELECT 'import:' || (value->>'payloadSha256'), 'owner-operation', 'project.import',
          CASE WHEN value->>'auditActorId' IS NULL THEN 'unknown' ELSE 'owner' END,
          value->>'auditActorId', NULL::text, created_at, created_at,
          jsonb_build_array(jsonb_build_object('resource','project','id',$1::uuid)), NULL::integer,
          (value->>'appliedProjectVersion')::integer, NULL::text,NULL::text,NULL::text,NULL::text,NULL::text,NULL::jsonb
       FROM imported
       UNION ALL
       SELECT 'merge:' || m.key,'owner-operation','knowledge.merge',
          CASE WHEN m.value->>'auditActorId' IS NULL THEN 'unknown' ELSE 'owner' END,
          COALESCE(m.value->>'auditActorId',m.value->>'authorId'),NULL::text,m.created_at,m.created_at,
          jsonb_build_array(jsonb_build_object('resource','knowledge_node','id',m.value->>'sourceId'),
            jsonb_build_object('resource','knowledge_node','id',m.value->>'targetId')),
          (m.value->'plan'->>'projectVersion')::integer,(m.value->>'appliedProjectVersion')::integer,
          NULL::text,NULL::text,NULL::text,NULL::text,NULL::text,NULL::jsonb
       FROM module_record m WHERE m.project_id=$1 AND m.module_id='core.knowledge-merge'
         AND NOT EXISTS(SELECT FROM imported i WHERE i.created_at >= m.created_at)
         AND NOT EXISTS(SELECT FROM native n, LATERAL jsonb_array_elements(n.application_result->'results') nr WHERE nr->>'auditId'=m.key)
       UNION ALL
       SELECT 'native:' || id, 'native-change-set',
          CASE WHEN jsonb_array_length(operations)=1 THEN operations->0->>'type' ELSE 'native.change-set.apply' END,
          CASE WHEN provenance->'details'->>'mode'='coauthor' THEN 'external-agent' ELSE 'owner' END,
          CASE WHEN provenance->'details'->>'mode'='coauthor' THEN provenance->'details'->>'subject'
            ELSE COALESCE(application_result->>'appliedBy', approved_by) END,
          CASE WHEN provenance->'details'->>'mode'='coauthor' THEN provenance->'details'->>'clientId' END,
          applied_at, applied_at, write_set,
          (application_result->>'beforeProjectVersion')::integer,
          COALESCE((application_result->>'afterProjectVersion')::integer, (provenance->'details'->>'appliedProjectVersion')::integer),
          NULL::text, NULL::text, NULL::text, id::text, NULL::text,
          CASE WHEN author_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
            'actorId',CASE WHEN provenance->'details'->>'mode'='coauthor' THEN COALESCE(provenance->'details'->>'subject',author_id) ELSE author_id END,
            'clientId',CASE WHEN provenance->'details'->>'mode'='coauthor' THEN provenance->'details'->>'clientId' END)) END
       FROM native
       UNION ALL
       SELECT 'core:' || jsonb_build_array(receipt->>'operationId',receipt->>'generation',operation_identity)::text, 'core-proposal',
          'core.proposal.apply', CASE WHEN coauthor IS NOT NULL THEN 'external-agent' WHEN receipt->>'appliedBy' IS NULL THEN 'unknown' ELSE 'owner' END,
          COALESCE(coauthor->>'subject', receipt->>'appliedBy'), coauthor->>'clientId',
          (receipt->>'appliedAt')::timestamptz, COALESCE((receipt->>'appliedAt')::timestamptz,'epoch'::timestamptz),
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('resource','path','id',r->>'path')), '[]'::jsonb)
           FROM jsonb_array_elements(receipt->'revisions') r),
          COALESCE((coauthor->>'beforeProjectVersion')::integer,(receipt->>'beforeProjectVersion')::integer),
          COALESCE((coauthor->>'afterProjectVersion')::integer,(receipt->>'projectVersion')::integer),
          NULL::text, NULL::text, NULL::text, NULL::text, proposal_id,
          CASE WHEN creator->>'subject' IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
            'actorId',creator->>'subject', 'clientId',creator->>'clientId')) END
       FROM core
       UNION ALL
       SELECT 'edit:' || e.document_id || ':' || e.new_revision_id, 'edit-operation', operation_type, CASE WHEN e.audit_actor_id IS NULL THEN 'unknown' ELSE 'owner' END, COALESCE(e.audit_actor_id,r.author_id), NULL::text,
          e.created_at, e.created_at, jsonb_build_array(jsonb_build_object('resource','document','id',e.document_id)),
          e.before_project_version, e.after_project_version, e.document_id::text, e.base_revision_id::text, e.new_revision_id::text,
          NULL::text, NULL::text, NULL::jsonb
       FROM edit_operation e JOIN document_revision r
         ON r.project_id=e.project_id AND r.document_id=e.document_id AND r.id=e.new_revision_id
       WHERE e.project_id=$1
         AND NOT EXISTS (SELECT FROM native n, LATERAL jsonb_array_elements(n.application_result->'results') nr
           WHERE nr->'revision'->>'id'=e.new_revision_id::text)
         AND (e.audit_actor_id IS NOT NULL OR NOT EXISTS (
           SELECT FROM core c
           WHERE (e.operation_type='document.create' AND e.idempotency_key=(c.receipt->>'operationDigest') || ':' || e.document_id::text)
              OR (e.operation_type='document.save' AND EXISTS(
                SELECT FROM jsonb_array_elements(c.receipt->'revisions') cr
                WHERE cr->>'revision'=r.sha256::text
                  AND e.idempotency_key=(c.receipt->>'operationDigest') || ':' || encode(sha256(convert_to(cr->>'path','UTF8')),'hex')))))
         AND (e.audit_actor_id IS NOT NULL OR NOT EXISTS(SELECT FROM imported i
           WHERE e.idempotency_key='portable:' || (i.value->>'payloadSha256') || ':' || e.document_id))
     )
     SELECT jsonb_build_object(
       'id',id,'source',source,'operation',operation,'actorKind',CASE WHEN member_actor THEN 'unknown' ELSE actor_kind END,
       'actorId',actor_id,'clientId',client_id,
       'occurredAt', CASE WHEN occurred_at IS NULL THEN NULL ELSE to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END,
       'targets',targets,'beforeVersion',before_version,'afterVersion',after_version,
       'documentId',document_id,'baseRevisionId',base_revision_id,'revisionId',revision_id,'changeSetId',change_set_id,'proposalId',proposal_id
     ) || CASE WHEN proposer IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('proposer',proposer) END
       || CASE WHEN member_actor THEN '{"actorMember":true}'::jsonb ELSE '{}'::jsonb END AS entry,
       to_char(sort_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_at
     FROM entries
     CROSS JOIN LATERAL (SELECT actor_kind = 'owner' AND EXISTS(SELECT FROM member m WHERE m.user_id = actor_id) AS member_actor) actor
     WHERE $2::timestamptz IS NULL OR (sort_at,id) < ($2::timestamptz,$3::text)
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
