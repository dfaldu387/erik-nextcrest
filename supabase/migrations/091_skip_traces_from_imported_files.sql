-- NextCrest migration 091
-- Record the skip traces that came inside imported Land Portal "traced" files, so they are never paid for again.
--
-- Problem (found validating the imported files, Dec 2026): every import so far was a Land Portal export with skip-trace
-- results inside (Phone, Alt Phone 1-5, DNC flags; files named *_traced_data.csv). The phones were saved to the
-- properties, but no skip-trace result was recorded. The skip-trace order screen (skip_trace_candidates, migration 070)
-- only treats an owner as "traced" when skip_trace_results has a row, so all 157,321 orderable owners showed as "new" and
-- could be ordered and paid for again - 131,981 of them already had phones, and 25,340 had already come back empty.
--
-- record_import_skip_traces(batch) records one skip-trace result per owner of an import batch: outcome 'matched' when the
-- owner's parcels from that batch have phones, 'no_match' when the trace found nothing. The job id is
-- 'landportal-file:<batch id>', the provider is the one given (default 'landportal'), and the trace date is when the batch
-- was imported. Running it again for the same batch adds nothing (unique owner_key + job id). The properties' last skip
-- trace date and provider follow automatically (trigger from migration 088).
--
-- The app calls it after every import that brought phones (src/services/nextcrestData.ts commitImport). The existing
-- batches are backfilled separately, one batch at a time, after approval:
--     SELECT record_import_skip_traces(id) FROM import_batches WHERE filename ILIKE '%traced%';
--
-- Rollback: DROP FUNCTION record_import_skip_traces(UUID, TEXT);
--           DELETE FROM skip_trace_results WHERE skip_trace_job_id LIKE 'landportal-file:%';  (only if ever needed)

BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION record_import_skip_traces(p_batch UUID, p_provider TEXT DEFAULT 'landportal')
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_job TEXT := 'landportal-file:' || p_batch;
  v_at TIMESTAMPTZ;
  v_added INT;
  v_owners INT;
BEGIN
  -- A signed-in user needs a data role; the server (no user, e.g. a backfill) may always run it.
  IF v_uid IS NOT NULL THEN
    SELECT role INTO v_role FROM profiles WHERE id = v_uid;
    IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
      RAISE EXCEPTION 'Your account cannot record skip traces' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT created_at INTO v_at FROM import_batches WHERE id = p_batch;
  IF v_at IS NULL THEN
    RAISE EXCEPTION 'Import batch not found' USING ERRCODE = '22023';
  END IF;

  WITH props AS (
    SELECT p.id, p.owner_key, p.acreage,
           (SELECT count(*) FROM property_phones pp WHERE pp.property_id = p.id)::int AS phones
    FROM properties p
    WHERE p.import_batch_id = p_batch AND p.owner_key IS NOT NULL
  ),
  owners AS (
    SELECT owner_key,
           (array_agg(id ORDER BY phones DESC, acreage DESC NULLS LAST, id))[1] AS property_id,
           max(phones) AS phone_count
    FROM props
    GROUP BY owner_key
  ),
  added AS (
    INSERT INTO skip_trace_results (owner_key, property_id, skip_trace_job_id, outcome, phone_count, traced_at, provider)
    SELECT o.owner_key, o.property_id, v_job,
           CASE WHEN o.phone_count > 0 THEN 'matched' ELSE 'no_match' END,
           o.phone_count, v_at, coalesce(nullif(btrim(p_provider), ''), 'landportal')
    FROM owners o
    ON CONFLICT (owner_key, skip_trace_job_id) DO NOTHING
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM added), (SELECT count(*) FROM owners) INTO v_added, v_owners;

  RETURN jsonb_build_object('batch', p_batch, 'job_id', v_job, 'owners', v_owners, 'recorded', v_added, 'traced_at', v_at);
END;
$$;

REVOKE ALL ON FUNCTION record_import_skip_traces(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION record_import_skip_traces(UUID, TEXT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
