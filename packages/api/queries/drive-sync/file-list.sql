-- Every manuscript to publish, with what was last done for it.
SELECT d.id AS "documentId", d.title, d.head_revision_id AS "headRevisionId", f.file_id AS "fileId",
  f.revision_id AS "revisionId", f.title AS "publishedTitle", f.file_version AS "fileVersion", f.error,
  f.synced_at AS "syncedAt"
FROM public.document d
LEFT JOIN codexia_drive_sync.file f ON f.project_id = d.project_id AND f.document_id = d.id
WHERE d.project_id = $1 AND d.kind = 'scene' AND d.deleted_at IS NULL AND d.head_revision_id IS NOT NULL
ORDER BY d.order_key, d.id
