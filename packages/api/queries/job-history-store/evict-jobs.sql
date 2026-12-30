WITH sized AS (
  SELECT j.id, j.finished_at,
    (CASE WHEN j.finished_at IS NULL THEN
       (CASE WHEN j.kind = 'domain' THEN $2::bigint ELSE $3::bigint END)
     ELSE j.retained_bytes END + 1) AS cost
  FROM codexia_job_history.job j
), totals AS (
  SELECT count(*) + 1 AS n, coalesce(sum(cost), 0) + $1::bigint AS total FROM sized
), ranked AS (
  SELECT id, cost,
    coalesce(sum(cost) OVER w, 0) AS before_cost,
    row_number() OVER (ORDER BY finished_at, id COLLATE "C") - 1 AS before_n
  FROM sized WHERE finished_at IS NOT NULL
  WINDOW w AS (ORDER BY finished_at, id COLLATE "C" ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
), doomed AS (
  SELECT r.id, r.cost FROM ranked r, totals t
  WHERE t.total - r.before_cost > $4::bigint OR t.n - r.before_n > $5::bigint
), gone AS (
  DELETE FROM codexia_job_history.job USING doomed WHERE job.id = doomed.id RETURNING job.id
)
SELECT ((SELECT total FROM totals) - coalesce((SELECT sum(cost) FROM doomed), 0))::float8 AS total,
       ((SELECT n FROM totals) - (SELECT count(*) FROM doomed))::int AS n
