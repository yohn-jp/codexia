SELECT (SELECT COALESCE(sum(octet_length(to_jsonb(c)::text) + 1), 0) FROM codexia_activity.cursor c) AS cursor_bytes,
            (SELECT COALESCE(sum(octet_length(to_jsonb(w)::text) + 1), 0) FROM codexia_activity.writer w) AS order_bytes
