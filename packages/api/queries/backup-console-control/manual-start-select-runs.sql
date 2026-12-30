SELECT revision, maintenance_window_id, state, phase, source_sha, image_digest FROM codexia_backup.runs WHERE id = $1 AND kind = 'manual' FOR UPDATE
