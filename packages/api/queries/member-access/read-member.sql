SELECT m.user_id, m.active, m.create_projects, p.project_id::text AS project_id, p.permissions
FROM public.member m LEFT JOIN public.project_member p ON p.user_id = m.user_id
WHERE m.user_id = $1
