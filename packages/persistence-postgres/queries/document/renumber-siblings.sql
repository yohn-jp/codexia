UPDATE document d SET order_key = ranked.order_key, version = d.version + (d.id IS DISTINCT FROM $4::uuid)::integer,
       updated_at = clock_timestamp() FROM unnest($2::uuid[], $3::text[]) AS ranked(id, order_key)
       WHERE d.project_id = $1 AND d.id = ranked.id AND d.order_key <> ranked.order_key
       RETURNING d.id, d.version