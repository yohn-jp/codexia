SELECT * FROM project
       WHERE ($4::uuid[] IS NULL OR id = ANY($4::uuid[])) AND ($2::timestamptz IS NULL OR date_trunc('milliseconds',updated_at) < $2::timestamptz OR
         (date_trunc('milliseconds',updated_at) = $2::timestamptz AND id > $3::uuid))
       ORDER BY date_trunc('milliseconds',updated_at) DESC, id ASC
       LIMIT $1