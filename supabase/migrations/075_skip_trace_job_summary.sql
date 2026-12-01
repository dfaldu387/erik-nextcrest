-- NextCrest migration 075
-- Per-job totals of the skip-trace results we hold, so the Skip Trace page can list Land Portal's jobs next to what is already
-- in our database. Read only. Runs as the caller, so skip_trace_results' row security applies (admins, owners and data managers).

BEGIN;

CREATE OR REPLACE FUNCTION skip_trace_job_summary()
RETURNS TABLE (
  job_id TEXT,
  owners BIGINT,
  owners_with_phone BIGINT,
  phones BIGINT,
  traced_at TIMESTAMP WITH TIME ZONE
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    r.skip_trace_job_id AS job_id,
    count(*) AS owners,
    count(*) FILTER (WHERE r.outcome = 'matched') AS owners_with_phone,
    coalesce(sum(r.phone_count), 0)::bigint AS phones,
    max(r.traced_at) AS traced_at
  FROM skip_trace_results r
  GROUP BY r.skip_trace_job_id
$$;

REVOKE ALL ON FUNCTION skip_trace_job_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION skip_trace_job_summary() TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
