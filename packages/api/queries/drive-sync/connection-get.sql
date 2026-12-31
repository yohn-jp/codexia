SELECT credential, status, conditional_update AS "conditionalUpdate", changes_cursor AS "changesCursor", channel,
  requested_at AS "requestedAt", polled_at AS "polledAt", succeeded_at AS "succeededAt", retry_at AS "retryAt",
  last_error AS "lastError", version,
  connected_at::text AS generation
FROM codexia_drive_sync.connection WHERE id = 'owner'
