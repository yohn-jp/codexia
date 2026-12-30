SELECT * FROM assertion
       WHERE project_id = $1
         AND ($4::uuid IS NULL OR id > $4::uuid)
         AND (perspective = $2::text
           OR jsonb_path_exists(proposition, 'strict $.** ? (@ == $node)', jsonb_build_object('node', $2::text))
           OR jsonb_path_exists(narrative_time, 'strict $.** ? (@ == $node)', jsonb_build_object('node', $2::text)))
       ORDER BY id LIMIT $3