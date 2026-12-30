INSERT INTO document_revision(project_id, document_id, id, parent_revision_id, markdown, sha256, author_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *