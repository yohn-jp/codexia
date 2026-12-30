INSERT INTO project_member(project_id, user_id, permissions)
         SELECT $1, user_id, ARRAY['read', 'write', 'propose', 'approve', 'publish', 'manage']
         FROM member WHERE user_id = $2 AND active AND create_projects FOR SHARE