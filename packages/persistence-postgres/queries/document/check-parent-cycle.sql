WITH RECURSIVE ancestors AS (
           SELECT id, parent_id FROM document WHERE project_id = $1 AND id = $2
           UNION SELECT d.id, d.parent_id FROM document d JOIN ancestors a ON d.id = a.parent_id WHERE d.project_id = $1
         ) SELECT 1 FROM ancestors WHERE id = $3