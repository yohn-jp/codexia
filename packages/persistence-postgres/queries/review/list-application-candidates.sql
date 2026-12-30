SELECT * FROM module_record
       WHERE project_id = $1 AND module_id = $2 AND key LIKE 'proposal:%'
         AND (jsonb_typeof(value->'approvedOperationIds') IS DISTINCT FROM 'array'
           OR value->'approvedOperationIds' @> jsonb_build_array($3::text))
       ORDER BY key