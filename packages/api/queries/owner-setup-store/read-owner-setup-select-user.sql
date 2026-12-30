
    SELECT setup.grant_id, setup.grant_digest, setup.expires_at, setup.consumed_at, setup.owner_id,
      (SELECT count(*)::int FROM "user") AS owner_count,
      EXISTS (SELECT 1 FROM "passkey" WHERE "userId" = setup.owner_id)
        AND EXISTS (SELECT 1 FROM "user" WHERE id = setup.owner_id) AS has_owner_passkey
    FROM owner_setup setup WHERE setup.id = $1
