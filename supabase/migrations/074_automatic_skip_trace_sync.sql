-- NextCrest migration 074
-- Automatic loading of skip-trace results from Land Portal.
--
-- A scheduled Edge Function (supabase/functions/skiptrace-sync, run by pg_cron every 10 minutes) lists the account's completed
-- skip-trace jobs, downloads the output of each one not yet loaded, and sends its rows to skip_trace_ingest(). Nobody has to
-- run a command.
--
--   skip_trace_match()        the matching and saving, shared by the manual file import (071) and the automatic sync. Internal.
--   skip_trace_import()       the manual import (unchanged for callers): checks the role, then uses skip_trace_match().
--   skip_trace_ingest()       the sync's entry point. Service role only. Saves a job and logs it.
--   skip_trace_sync_note()    the sync records a job it skipped (too large, no output) or that failed. Service role only.
--   skip_trace_unhandled()    which of these Land Portal job ids still need loading. Service role only.
--   skip_trace_sync_log       one row per job the sync has handled: loaded, skipped or failed, with counts and the reason.
--
-- A job is loaded once: its rows are saved with the Land Portal job id, and a repeat is ignored (ON CONFLICT DO NOTHING).
-- A job that fails is retried on the next run, up to 5 attempts, then marked skipped with the reason.

BEGIN;

CREATE TABLE IF NOT EXISTS skip_trace_sync_log (
  job_id TEXT PRIMARY KEY,                  -- the Land Portal skip_trace_id
  status TEXT NOT NULL CHECK (status IN ('loaded', 'skipped', 'failed')),
  note TEXT,
  rows_total INT,
  owners INT,
  phones_added INT,
  attempts INT NOT NULL DEFAULT 1,
  checked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

ALTER TABLE skip_trace_sync_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS skip_trace_sync_log_read ON skip_trace_sync_log;
CREATE POLICY skip_trace_sync_log_read ON skip_trace_sync_log FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'owner', 'data_manager')));
GRANT SELECT ON skip_trace_sync_log TO authenticated;
REVOKE ALL ON skip_trace_sync_log FROM anon;

-- ----------------------------------------------------------------------------
-- The matching and saving. See migration 071 for the rules. p_apply = false only counts.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION skip_trace_match(p_job_id TEXT, p_rows JSONB, p_apply BOOLEAN, p_traced_at TIMESTAMP WITH TIME ZONE DEFAULT now())
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total INT := jsonb_array_length(p_rows);
  v_by_column INT;
  v_by_parcel INT;
  v_by_name INT;
  v_unmatched INT;
  v_owners INT;
  v_owners_with_phone INT;
  v_owners_known INT;
  v_phones INT;
  v_added INT := 0;
BEGIN
  DROP TABLE IF EXISTS _sti_rows;
  DROP TABLE IF EXISTS _sti_parcels;
  DROP TABLE IF EXISTS _sti_resolved;
  DROP TABLE IF EXISTS _sti_phones;

  CREATE TEMP TABLE _sti_rows ON COMMIT DROP AS
  SELECT
    e.ord::int AS ord,
    nullif(btrim(e.value->>'owner_key'), '') AS file_owner_key,
    smartercontact_norm_apn(e.value->>'apn') AS napn,
    upper(btrim(coalesce(e.value->>'state', ''))) AS st,
    lower(regexp_replace(btrim(coalesce(e.value->>'county', '')), '\s+county$', '', 'i')) AS co,
    sc_owner_key(e.value->>'name', e.value->>'mail_address', NULL, e.value->>'mail_state', e.value->>'mail_zip') AS name_key,
    CASE WHEN e.value->>'property_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (e.value->>'property_id')::uuid END AS file_property_id,
    CASE WHEN jsonb_typeof(e.value->'phones') = 'array' THEN e.value->'phones' ELSE '[]'::jsonb END AS phones
  FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(value, ord);

  CREATE TEMP TABLE _sti_parcels ON COMMIT DROP AS
  SELECT
    upper(btrim(p.state)) AS st,
    lower(regexp_replace(btrim(coalesce(p.county, '')), '\s+county$', '', 'i')) AS co,
    smartercontact_norm_apn(p.apn_raw) AS napn,
    (array_agg(p.id))[1] AS property_id,
    (array_agg(p.owner_key))[1] AS owner_key,
    count(*) AS n
  FROM properties p
  WHERE upper(btrim(p.state)) IN (SELECT DISTINCT st FROM _sti_rows)
    AND p.apn_raw IS NOT NULL
  GROUP BY 1, 2, 3;

  CREATE TEMP TABLE _sti_resolved ON COMMIT DROP AS
  SELECT
    r.ord,
    r.phones,
    coalesce(r.file_owner_key, CASE WHEN pc.n = 1 THEN pc.owner_key END, r.name_key) AS owner_key,
    CASE
      WHEN r.file_owner_key IS NOT NULL THEN 'column'
      WHEN pc.n = 1 AND pc.owner_key IS NOT NULL THEN 'parcel'
      WHEN r.name_key IS NOT NULL THEN 'name_address'
    END AS via,
    CASE WHEN pc.n = 1 THEN pc.property_id ELSE r.file_property_id END AS property_id
  FROM _sti_rows r
  LEFT JOIN _sti_parcels pc ON pc.st = r.st AND pc.co = r.co AND pc.napn = r.napn AND r.napn <> '';

  CREATE TEMP TABLE _sti_phones ON COMMIT DROP AS
  SELECT DISTINCT ON (x.owner_key, x.phone) x.owner_key, x.phone, x.rank, x.line_type, x.dnc_flags
  FROM (
    SELECT
      z.owner_key,
      right(regexp_replace(coalesce(p->>'phone', ''), '\D', '', 'g'), 10) AS phone,
      least(greatest(coalesce((p->>'rank')::int, 6), 1), 6) AS rank,
      nullif(p->>'lineType', '') AS line_type,
      ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(p->'dncFlags') = 'array' THEN p->'dncFlags' ELSE '[]'::jsonb END)) AS dnc_flags
    FROM _sti_resolved z
    CROSS JOIN LATERAL jsonb_array_elements(z.phones) AS p
    WHERE z.owner_key IS NOT NULL
  ) x
  WHERE x.phone ~ '^[0-9]{10}$'
  ORDER BY x.owner_key, x.phone, x.rank;

  SELECT count(*) FILTER (WHERE via = 'column'), count(*) FILTER (WHERE via = 'parcel'), count(*) FILTER (WHERE via = 'name_address'),
         count(*) FILTER (WHERE via IS NULL)
    INTO v_by_column, v_by_parcel, v_by_name, v_unmatched
    FROM _sti_resolved;
  SELECT count(DISTINCT owner_key) INTO v_owners FROM _sti_resolved WHERE owner_key IS NOT NULL;
  SELECT count(DISTINCT z.owner_key) INTO v_owners_with_phone FROM _sti_resolved z WHERE z.owner_key IN (SELECT owner_key FROM _sti_phones);
  SELECT count(*) INTO v_phones FROM _sti_phones;
  SELECT count(DISTINCT z.owner_key) INTO v_owners_known
    FROM _sti_resolved z
    WHERE z.owner_key IS NOT NULL
      AND EXISTS (SELECT 1 FROM skip_trace_results r WHERE r.owner_key = z.owner_key AND r.skip_trace_job_id <> p_job_id);

  IF p_apply THEN
    INSERT INTO skip_trace_results (owner_key, property_id, skip_trace_job_id, outcome, phone_count, traced_at)
    SELECT o.owner_key, o.property_id, p_job_id,
           CASE WHEN coalesce(ph.n, 0) > 0 THEN 'matched' ELSE 'no_match' END, coalesce(ph.n, 0)::int, coalesce(p_traced_at, now())
    FROM (
      SELECT z.owner_key, (array_agg(z.property_id) FILTER (WHERE z.property_id IS NOT NULL))[1] AS property_id
      FROM _sti_resolved z WHERE z.owner_key IS NOT NULL GROUP BY z.owner_key
    ) o
    LEFT JOIN (SELECT owner_key, count(*) AS n FROM _sti_phones GROUP BY owner_key) ph ON ph.owner_key = o.owner_key
    ON CONFLICT (owner_key, skip_trace_job_id) DO NOTHING;

    INSERT INTO skip_trace_phones (owner_key, skip_trace_job_id, phone_number, phone_rank, line_type, dnc_flags)
    SELECT owner_key, p_job_id, phone, rank, line_type, dnc_flags FROM _sti_phones
    ON CONFLICT (owner_key, skip_trace_job_id, phone_number) DO NOTHING;
    GET DIAGNOSTICS v_added = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'rows_total', v_total,
    'via_column', v_by_column,
    'via_parcel', v_by_parcel,
    'via_name_address', v_by_name,
    'unmatched', v_unmatched,
    'owners', v_owners,
    'owners_with_phone', v_owners_with_phone,
    'owners_already_traced', v_owners_known,
    'phones', v_phones,
    'phones_added', v_added
  );
END;
$$;

-- Internal: only the functions below (which run as the owner) call it.
REVOKE ALL ON FUNCTION skip_trace_match(TEXT, JSONB, BOOLEAN, TIMESTAMP WITH TIME ZONE) FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- The manual import (071), now using skip_trace_match(). Same checks, same result.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION skip_trace_import(p_filename TEXT, p_provider TEXT, p_job_id TEXT, p_rows JSONB, p_apply BOOLEAN DEFAULT false)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_total INT;
  v_already BOOLEAN;
  v_apply BOOLEAN;
  v_result JSONB;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sign in to import skip-trace results';
  END IF;
  SELECT role INTO v_role FROM profiles WHERE id = v_uid;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot import skip-trace results';
  END IF;
  IF coalesce(btrim(p_filename), '') = '' OR coalesce(btrim(p_provider), '') = '' THEN
    RAISE EXCEPTION 'The file name and the provider are required';
  END IF;
  IF p_job_id IS NULL OR p_job_id !~ '^import:[0-9a-f]{16,64}$' THEN
    RAISE EXCEPTION 'The file id is not valid';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'The rows must be a list';
  END IF;
  v_total := jsonb_array_length(p_rows);
  IF v_total = 0 OR v_total > 50000 THEN
    RAISE EXCEPTION 'A file must have between 1 and 50,000 rows';
  END IF;

  SELECT EXISTS (SELECT 1 FROM skip_trace_imports WHERE job_id = p_job_id) INTO v_already;
  v_apply := p_apply AND NOT v_already;
  v_result := skip_trace_match(p_job_id, p_rows, v_apply, now());

  IF v_apply THEN
    INSERT INTO skip_trace_imports (created_by, job_id, filename, provider, rows_total, rows_matched, rows_unmatched, owners, phones_added)
    VALUES (v_uid, p_job_id, btrim(p_filename), btrim(p_provider), v_total, v_total - (v_result->>'unmatched')::int,
            (v_result->>'unmatched')::int, (v_result->>'owners')::int, (v_result->>'phones_added')::int);
  END IF;

  RETURN v_result || jsonb_build_object('applied', v_apply, 'already_imported', v_already);
END;
$$;

REVOKE ALL ON FUNCTION skip_trace_import(TEXT, TEXT, TEXT, JSONB, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION skip_trace_import(TEXT, TEXT, TEXT, JSONB, BOOLEAN) TO authenticated;

-- ----------------------------------------------------------------------------
-- The automatic sync. Service role only.
-- ----------------------------------------------------------------------------

-- Saves a Land Portal job's rows and logs it. A repeat adds nothing. p_traced_at is when Land Portal finished the job.
CREATE OR REPLACE FUNCTION skip_trace_ingest(p_job_id TEXT, p_rows JSONB, p_traced_at TIMESTAMP WITH TIME ZONE DEFAULT now())
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result JSONB;
BEGIN
  IF coalesce(btrim(p_job_id), '') = '' THEN
    RAISE EXCEPTION 'The job id is required';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 OR jsonb_array_length(p_rows) > 50000 THEN
    RAISE EXCEPTION 'A job must have between 1 and 50,000 rows';
  END IF;

  v_result := skip_trace_match(btrim(p_job_id), p_rows, true, p_traced_at);

  INSERT INTO skip_trace_sync_log (job_id, status, note, rows_total, owners, phones_added)
  VALUES (btrim(p_job_id), 'loaded',
          format('%s rows: %s by parcel, %s by name and address, %s by owner key, %s not matched',
                 v_result->>'rows_total', v_result->>'via_parcel', v_result->>'via_name_address', v_result->>'via_column', v_result->>'unmatched'),
          (v_result->>'rows_total')::int, (v_result->>'owners')::int, (v_result->>'phones_added')::int)
  ON CONFLICT (job_id) DO UPDATE
    SET status = 'loaded', note = EXCLUDED.note, rows_total = EXCLUDED.rows_total, owners = EXCLUDED.owners,
        phones_added = EXCLUDED.phones_added, attempts = skip_trace_sync_log.attempts + 1, checked_at = now();

  PERFORM write_activity('skiptrace.synced', 'skip_trace_job', btrim(p_job_id), NULL,
    jsonb_build_object('rows', (v_result->>'rows_total')::int, 'owners', (v_result->>'owners')::int, 'phones', (v_result->>'phones_added')::int, 'provider', 'Land Portal (automatic)'), 'sync');
  RETURN v_result;
END;
$$;

-- Records a job the sync skipped (too large, no output) or that failed. A job that fails 5 times is marked skipped.
CREATE OR REPLACE FUNCTION skip_trace_sync_note(p_job_id TEXT, p_status TEXT, p_note TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_status NOT IN ('skipped', 'failed') THEN
    RAISE EXCEPTION 'The status must be skipped or failed';
  END IF;
  INSERT INTO skip_trace_sync_log (job_id, status, note)
  VALUES (btrim(p_job_id), p_status, left(p_note, 500))
  ON CONFLICT (job_id) DO UPDATE
    SET status = CASE WHEN EXCLUDED.status = 'failed' AND skip_trace_sync_log.attempts + 1 >= 5 THEN 'skipped' ELSE EXCLUDED.status END,
        note = CASE WHEN EXCLUDED.status = 'failed' AND skip_trace_sync_log.attempts + 1 >= 5 THEN 'Gave up after 5 attempts: ' || left(p_note, 450) ELSE EXCLUDED.note END,
        attempts = skip_trace_sync_log.attempts + 1,
        checked_at = now()
    WHERE skip_trace_sync_log.status <> 'loaded';
END;
$$;

-- Which of these Land Portal job ids still need loading: no results saved and not handled by the sync.
CREATE OR REPLACE FUNCTION skip_trace_unhandled(p_job_ids TEXT[])
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(array_agg(j), '{}')
  FROM unnest(p_job_ids) AS j
  WHERE NOT EXISTS (SELECT 1 FROM skip_trace_results r WHERE r.skip_trace_job_id = j)
    AND NOT EXISTS (SELECT 1 FROM skip_trace_sync_log l WHERE l.job_id = j AND l.status IN ('loaded', 'skipped'))
$$;

REVOKE ALL ON FUNCTION skip_trace_ingest(TEXT, JSONB, TIMESTAMP WITH TIME ZONE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION skip_trace_sync_note(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION skip_trace_unhandled(TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION skip_trace_ingest(TEXT, JSONB, TIMESTAMP WITH TIME ZONE) TO service_role;
GRANT EXECUTE ON FUNCTION skip_trace_sync_note(TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION skip_trace_unhandled(TEXT[]) TO service_role;

-- ----------------------------------------------------------------------------
-- The schedule: every 10 minutes, calling the function the same way the SmarterContact sync is called. The command is
-- copied inside the database from that job (so the cron secret is never typed anywhere) with the function name changed.
-- Skipped, with a notice, where pg_cron or that job is not there.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_cmd TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    RAISE NOTICE 'pg_cron is not installed: schedule skiptrace-sync by hand.';
    RETURN;
  END IF;
  SELECT command INTO v_cmd FROM cron.job WHERE command LIKE '%/functions/v1/smartercontact-sync%' ORDER BY jobid LIMIT 1;
  IF v_cmd IS NULL THEN
    RAISE NOTICE 'No SmarterContact cron job to copy: schedule skiptrace-sync by hand.';
    RETURN;
  END IF;
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'skiptrace-sync';
  PERFORM cron.schedule('skiptrace-sync', '*/10 * * * *', replace(v_cmd, '/functions/v1/smartercontact-sync', '/functions/v1/skiptrace-sync'));
END
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
