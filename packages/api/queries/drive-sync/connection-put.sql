INSERT INTO codexia_drive_sync.connection (id, credential, status)
VALUES ('owner', $1, 'active')
ON CONFLICT (id) DO UPDATE SET credential = excluded.credential, status = 'active', retry_at = NULL,
  last_error = NULL, connected_at = clock_timestamp()
