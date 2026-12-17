-- +goose Up
-- Album download jobs, one per request, processed by the in-process job runner (internal/musyric).
-- A claim bumps `generation`; every later write must match it, so a runner that lost its lease
-- (crash, pause, slow renewal) can no longer change the job.
CREATE TABLE download_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collection_id bigint NOT NULL,
  artist text NOT NULL,
  album text NOT NULL,
  request jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'FAILED', 'CANCELLED')),
  cancel_requested boolean NOT NULL DEFAULT false,
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 3,
  generation bigint NOT NULL DEFAULT 0,
  lease_until timestamptz(3),
  progress jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary jsonb,
  error text,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  finished_at timestamptz(3)
);
CREATE INDEX download_jobs_claimable_idx ON download_jobs (created_at, id)
  WHERE status IN ('PENDING', 'PROCESSING');
CREATE INDEX download_jobs_user_idx ON download_jobs (user_id, created_at DESC);

-- +goose Down
DROP TABLE download_jobs;
