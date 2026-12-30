SELECT revision, state FROM codexia_backup.runs WHERE id = $1 AND kind = 'deploy'
