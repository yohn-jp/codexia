SELECT DISTINCT module_id
FROM module_record
WHERE project_id = $1
  AND module_id LIKE 'core.authority.%'
ORDER BY module_id
LIMIT $2