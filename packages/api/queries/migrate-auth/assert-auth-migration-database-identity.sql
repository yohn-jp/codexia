SELECT current_schema() AS schema_name, current_user AS role_name,
       (SELECT pg_get_userbyid(nspowner) = current_user FROM pg_namespace WHERE nspname = $1) AS owns_schema
