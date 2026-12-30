SELECT * FROM text_anchor
       WHERE project_id = $1 AND document_id = $2 AND current_revision_id = $3
       ORDER BY id FOR UPDATE