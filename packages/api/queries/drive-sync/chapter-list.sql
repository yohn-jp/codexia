SELECT id AS "documentId", title FROM public.document
WHERE project_id = $1 AND kind = 'chapter' AND deleted_at IS NULL ORDER BY order_key, id
