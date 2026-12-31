SELECT credential, status, retry_at AS "retryAt", last_error AS "lastError", connected_at::text AS generation
FROM codexia_drive_sync.connection WHERE id = 'owner'
