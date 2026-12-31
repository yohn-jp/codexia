SELECT d.id AS "documentId", d.title
FROM public.document d
WHERE d.project_id = $1 AND d.kind = 'scene' AND d.deleted_at IS NULL AND d.head_revision_id IS NOT NULL
  AND NOT EXISTS (SELECT FROM codexia_drive_sync.file f WHERE f.project_id = d.project_id AND f.document_id = d.id)
ORDER BY d.order_key, d.id
