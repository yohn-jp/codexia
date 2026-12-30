INSERT INTO codexia_auth.member_audit (id, actor_id, user_id, operation, detail, created_at)
               VALUES ($1, 'anonymous', NULL, 'member.sign-in.denied', $2, now())
