SELECT f.project_id AS "projectId", f.document_id AS "documentId", f.file_id AS "fileId", f.name,
  f.base_revision_id AS "baseRevisionId", f.remote_version AS "remoteVersion", f.remote_sha256 AS "remoteSha256",
  f.remote_validator AS "remoteValidator",
  f.held_revision_id AS "heldRevisionId", f.detached, f.check_pending AS "checkPending", f.remote_name AS "remoteName", f.upload, f.attention, f.attempts, f.retry_at AS "retryAt",
  f.last_error AS "lastError", f.synced_at AS "syncedAt", d.title, f.synced_title AS "syncedTitle", d.head_revision_id AS "headRevisionId", d.deleted_at IS NOT NULL AS deleted,
  r.created_at AS "headCreatedAt", c.id AS "candidateId", CASE WHEN c.local_revision_id = d.head_revision_id THEN c.kind WHEN c.id IS NOT NULL THEN 'conflict' END AS "candidateKind"
FROM codexia_drive_sync.file f
JOIN public.document d ON d.project_id = f.project_id AND d.id = f.document_id
LEFT JOIN public.document_revision r ON r.project_id = d.project_id AND r.document_id = d.id AND r.id = d.head_revision_id
LEFT JOIN codexia_drive_sync.candidate c ON c.project_id = f.project_id AND c.document_id = f.document_id AND c.status = 'pending'
WHERE f.project_id = $1 AND f.document_id = $2
