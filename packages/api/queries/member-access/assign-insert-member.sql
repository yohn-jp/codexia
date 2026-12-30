INSERT INTO public.member(user_id, create_projects) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET create_projects = EXCLUDED.create_projects, updated_at = clock_timestamp()
