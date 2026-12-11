CREATE TABLE job (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,128}$'),
  kind text NOT NULL CHECK (kind IN ('worker', 'domain')),
  owner_key char(64) NOT NULL CHECK (owner_key ~ '^[a-f0-9]{64}$'),
  project_key char(64) NOT NULL CHECK (project_key ~ '^[a-f0-9]{64}$'),
  type text NOT NULL CHECK (type ~ '^[A-Za-z0-9._:-]{1,160}$'),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'error')),
  progress double precision CHECK (progress IS NULL OR (progress >= 0 AND progress <= 1)),
  result jsonb CHECK (result IS NULL OR octet_length(result::text) <= 8388608),
  error text CHECK (error IS NULL OR length(error) <= 16384),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Za-z0-9_.-]{1,128}$'),
  retryable boolean,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  finished_at timestamptz,
  -- Logical size of the retained record (compact JSON, UTF-8), computed once when the job finishes; unfinished jobs are counted at their reservation.
  retained_bytes bigint CHECK (retained_bytes IS NULL OR retained_bytes BETWEEN 1 AND 8392704),
  CHECK ((status IN ('done', 'error')) = (finished_at IS NOT NULL)),
  CHECK ((finished_at IS NOT NULL) = (retained_bytes IS NOT NULL))
);

CREATE INDEX job_created_idx ON job (created_at DESC, id DESC);

-- No foreign key to job: a notification outlives its job's retention.
CREATE TABLE inbox (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  position integer NOT NULL CHECK (position >= 0 AND position < 200),
  kind text NOT NULL CHECK (kind = 'job-complete'),
  job_id text NOT NULL CHECK (job_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  job_type text NOT NULL CHECK (job_type ~ '^[A-Za-z0-9._:-]{1,160}$'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 4096),
  body text NOT NULL CHECK (length(body) <= 16384),
  status text NOT NULL CHECK (status IN ('done', 'error')),
  read boolean NOT NULL,
  user_id text CHECK (user_id IS NULL OR user_id = 'owner'),
  project_key char(64) NOT NULL CHECK (project_key ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL
);

CREATE INDEX inbox_position_idx ON inbox (position);
