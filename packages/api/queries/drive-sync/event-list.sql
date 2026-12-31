SELECT document_id AS "documentId", source, result, revision_id AS "revisionId", actor_id AS "actorId",
  occurred_at AS "occurredAt"
FROM codexia_drive_sync.event WHERE project_id = $1 ORDER BY id DESC LIMIT 50
