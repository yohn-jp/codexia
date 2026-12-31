-- Held only while a write is initiated: a disconnect or reconnect that already happened refuses it.
SELECT 1 FROM codexia_drive_sync.connection
WHERE id = 'owner' AND connected_at::text = $1 AND status = 'active' FOR SHARE
