INSERT INTO codexia_drive_sync.incoming (project_id, file_id, name, status)
VALUES ($1, $2, $3, 'pending') ON CONFLICT (project_id, file_id) DO UPDATE SET name = excluded.name
