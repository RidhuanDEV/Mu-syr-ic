-- name: CountOpenJobsForUser :one
SELECT count(*)::int FROM download_jobs WHERE user_id = @user_id AND status IN ('PENDING', 'PROCESSING');

-- name: CreateJob :one
INSERT INTO download_jobs (user_id, collection_id, artist, album, request)
VALUES (@user_id, @collection_id, @artist, @album, @request)
RETURNING *;

-- Claims the oldest runnable job, or a PROCESSING job whose lease expired (its runner died).
-- A user whose other job is running with a live lease waits, so one friend cannot take every slot.
-- name: ClaimJob :one
WITH next AS (
  SELECT j.id FROM download_jobs j
  WHERE j.attempts < j.max_attempts
    AND (j.status = 'PENDING' OR (j.status = 'PROCESSING' AND j.lease_until <= now()))
    AND NOT EXISTS (
      SELECT 1 FROM download_jobs o
      WHERE o.user_id = j.user_id AND o.id <> j.id AND o.status = 'PROCESSING' AND o.lease_until > now())
  ORDER BY j.created_at, j.id
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE download_jobs d
SET status = 'PROCESSING', generation = d.generation + 1, attempts = d.attempts + 1,
    lease_until = now() + make_interval(secs => @lease_seconds::int), updated_at = now()
FROM next WHERE d.id = next.id
RETURNING d.*;

-- Jobs whose runner died on the last attempt are never claimed again; close them.
-- name: FailAbandonedJobs :execrows
UPDATE download_jobs
SET status = 'FAILED', error = 'The download stopped unexpectedly. Try again.', lease_until = NULL,
    finished_at = now(), updated_at = now()
WHERE attempts >= max_attempts AND status = 'PROCESSING' AND lease_until <= now();

-- Zero rows means this runner lost ownership and must stop the job.
-- name: RenewJob :one
UPDATE download_jobs
SET lease_until = now() + make_interval(secs => @lease_seconds::int), progress = @progress, updated_at = now()
WHERE id = @id AND generation = @generation AND status = 'PROCESSING'
RETURNING cancel_requested;

-- name: FinishJob :execrows
UPDATE download_jobs
SET status = @status, progress = @progress, summary = @summary, error = @error, lease_until = NULL,
    finished_at = now(), updated_at = now()
WHERE id = @id AND generation = @generation AND status = 'PROCESSING';

-- Puts a job back in the queue after a temporary failure; the attempt limit still applies.
-- name: ReleaseJob :execrows
UPDATE download_jobs
SET status = 'PENDING', error = @error, lease_until = NULL, updated_at = now()
WHERE id = @id AND generation = @generation AND status = 'PROCESSING';

-- name: ListJobsForUser :many
SELECT * FROM download_jobs WHERE user_id = @user_id ORDER BY created_at DESC, id DESC LIMIT @row_limit::int;

-- name: GetJobForUser :one
SELECT * FROM download_jobs WHERE id = @id AND user_id = @user_id;

-- name: CancelPendingJob :execrows
UPDATE download_jobs SET status = 'CANCELLED', finished_at = now(), updated_at = now()
WHERE id = @id AND user_id = @user_id AND status = 'PENDING';

-- name: RequestCancel :execrows
UPDATE download_jobs SET cancel_requested = true, updated_at = now()
WHERE id = @id AND user_id = @user_id AND status = 'PROCESSING';

-- name: DeleteFinishedJobsBefore :execrows
DELETE FROM download_jobs
WHERE id IN (
  SELECT old.id FROM download_jobs old
  WHERE old.status IN ('DONE', 'FAILED', 'CANCELLED') AND old.finished_at < @cutoff::timestamptz
  ORDER BY old.finished_at LIMIT 500
);
