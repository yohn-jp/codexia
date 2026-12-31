INSERT INTO codexia_drive_sync.connection (id, credential, status, conditional_update, changes_cursor)
VALUES ('owner', $1, 'active', 'unknown', NULL)
ON CONFLICT (id) DO UPDATE SET credential = excluded.credential, status = 'active', conditional_update = 'unknown',
  channel = NULL, retry_at = NULL, last_error = NULL, connected_at = clock_timestamp(),
  version = codexia_drive_sync.connection.version + 1
