-- A rotated token is kept only while its connection is still the current one.
UPDATE codexia_drive_sync.connection SET credential = $1 WHERE id = 'owner' AND connected_at::text = $2
