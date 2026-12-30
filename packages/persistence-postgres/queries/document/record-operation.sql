INSERT INTO edit_operation(
         project_id, idempotency_key, operation_type, document_id, base_revision_id, new_revision_id,
         request_sha256, change_desc, client_id, response_document, audit_actor_id, before_project_version, after_project_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, $12, $13)