UPDATE project SET title = COALESCE($3, title), settings = COALESCE($4::jsonb, settings),
       updated_at = clock_timestamp() WHERE id = $1 AND version = $2 RETURNING *