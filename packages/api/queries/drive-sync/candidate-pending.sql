SELECT id, project_id AS "projectId", document_id AS "documentId", kind, status, base_revision_id AS "baseRevisionId",
  local_revision_id AS "localRevisionId", markdown, sha256, remote_version AS "remoteVersion",
  change_set_id AS "changeSetId", detected_at AS "detectedAt"
FROM codexia_drive_sync.candidate WHERE project_id = $1 AND status = 'pending'
