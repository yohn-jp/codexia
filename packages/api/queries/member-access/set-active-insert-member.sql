INSERT INTO public.member(user_id, active) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active = EXCLUDED.active, updated_at = clock_timestamp()
