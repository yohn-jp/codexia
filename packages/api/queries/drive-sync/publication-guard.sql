-- Held only while a write is initiated: a disconnect, reconnect, pause (even if resumed since), unlink or folder change refuses it.
SELECT 1 FROM codexia_drive_sync.connection c, codexia_drive_sync.work w
WHERE c.id = 'owner' AND c.connected_at::text = $1 AND c.status = 'active' AND w.project_id = $2 AND NOT w.paused AND w.version = $3 AND w.folder_id = $4
FOR SHARE
