SELECT project_id AS "projectId", folder_id AS "folderId", folder_name AS "folderName", auto_apply AS "autoApply",
  paused, version, succeeded_at AS "succeededAt"
FROM codexia_drive_sync.work WHERE project_id = $1
