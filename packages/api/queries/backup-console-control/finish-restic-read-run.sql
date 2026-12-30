SELECT revision, state, reason_code, evidence FROM codexia_backup.runs
         WHERE id = $1 AND (($2 = 'deploy' AND kind = 'deploy') OR ($2 <> 'deploy' AND kind IN ('manual', 'scheduled'))) FOR UPDATE
