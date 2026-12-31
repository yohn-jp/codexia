-- Held while writing on behalf of one connection: a replacement or disconnect waits, and later writes of it fail.
SELECT 1 FROM codexia_drive_sync.connection WHERE id = 'owner' AND connected_at::text = $1 FOR SHARE
