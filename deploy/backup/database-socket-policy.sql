SELECT current_setting('unix_socket_directories') || '|' ||
       current_setting('hba_file') || '|' ||
       (SELECT bool_and(auth_method='scram-sha-256' AND error IS NULL)::text
          FROM pg_hba_file_rules);
