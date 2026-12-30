SELECT request_sha256, response_document, new_revision_id, document_id, after_project_version
FROM edit_operation WHERE project_id = $1 AND idempotency_key = $2
