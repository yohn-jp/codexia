-- Held while writing on behalf of one connection: a replacement or disconnect waits, and later writes of it fail.
-- A manuscript commit ($2) additionally needs the connection to be usable.
SELECT 1 FROM codexia_drive_sync.connection
WHERE id = 'owner' AND connected_at::text = $1 AND (NOT $2 OR status = 'active') FOR SHARE
