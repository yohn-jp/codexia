-- Held while committing manuscript text: pause, unlink and policy changes wait. $2 asks for automatic application.
SELECT 1 FROM codexia_drive_sync.work WHERE project_id = $1 AND (NOT $2 OR (auto_apply AND NOT paused)) FOR SHARE
