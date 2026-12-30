WITH sized AS (
  SELECT i.id, i.created_at,
    (107
      + octet_length(to_jsonb(i.id::text)::text) + octet_length(to_jsonb(i.kind::text)::text)
      + octet_length(to_jsonb(i.job_id::text)::text) + octet_length(to_jsonb(i.job_type::text)::text)
      + octet_length(to_jsonb(i.title::text)::text) + octet_length(to_jsonb(i.body::text)::text)
      + octet_length(to_jsonb(i.status::text)::text)
      + CASE WHEN i.read THEN 4 ELSE 5 END
      + CASE WHEN i.user_id IS NULL THEN 4 ELSE octet_length(to_jsonb(i.user_id::text)::text) END
      + octet_length(to_jsonb(i.project_key::text)::text) + 26)::bigint + 1 AS cost
  FROM codexia_job_history.inbox i
), totals AS (
  SELECT count(*) AS n, coalesce(sum(cost), 0) AS total FROM sized
), ranked AS (
  SELECT id, coalesce(sum(cost) OVER w, 0) AS before_cost,
    row_number() OVER (ORDER BY created_at, id COLLATE "C") - 1 AS before_n
  FROM sized WHERE id <> $1
  WINDOW w AS (ORDER BY created_at, id COLLATE "C" ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
)
DELETE FROM codexia_job_history.inbox USING ranked, totals
WHERE inbox.id = ranked.id
  AND (totals.total - ranked.before_cost > 4194304 OR totals.n - ranked.before_n > 200)
