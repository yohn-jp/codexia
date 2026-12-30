SELECT count(*) AS n FROM (SELECT DISTINCT owner_key, project_id FROM codexia_activity.cursor) partitions
