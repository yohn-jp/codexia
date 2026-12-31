SELECT project_id AS "projectId", folder_id AS "folderId", folder_name AS "folderName", paused, version,
  checked_at AS "checkedAt", succeeded_at AS "succeededAt"
FROM codexia_drive_sync.work WHERE project_id = $1
