SELECT * FROM text_anchor
       WHERE project_id = $1 AND document_id = $2 AND ($3::uuid IS NULL OR current_revision_id = $3)
       ORDER BY from_utf16, id LIMIT $4