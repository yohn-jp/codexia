INSERT INTO project_operation_audit(project_id,id,actor_id,operation,targets,before_version,after_version)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)