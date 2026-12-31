SELECT c.id, c.project_id AS "projectId", c.document_id AS "documentId",
  -- A change that did not conflict when it arrived does once the document has been saved again.
  CASE WHEN c.local_revision_id = d.head_revision_id THEN c.kind ELSE 'conflict' END AS kind, c.status,
  c.base_revision_id AS "baseRevisionId", c.local_revision_id AS "localRevisionId", c.markdown, c.sha256,
  c.remote_version AS "remoteVersion", c.change_set_id AS "changeSetId", c.approval_required AS "approvalRequired", c.detected_at AS "detectedAt"
FROM codexia_drive_sync.candidate c
JOIN public.document d ON d.project_id = c.project_id AND d.id = c.document_id
WHERE c.project_id = $1 AND c.status = 'pending'
