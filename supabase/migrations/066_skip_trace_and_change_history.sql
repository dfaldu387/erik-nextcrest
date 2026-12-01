-- NextCrest migration 066
-- Skip-trace history, property change history and upload tags.
--
-- Rules this migration follows (see docs/BUSINESS_RULES.md "Preserve source data and audit trail"):
--   - Nothing here is deleted by a merge or a re-import. The history tables have no foreign keys to properties,
--     so a property merge or delete cannot remove the history that points at it.
--   - property_change_history and skip_trace_results can be added to, never updated or deleted.
--   - Owner-level skip-trace results are keyed on properties.owner_key (name + mailing address, migration 048),
--     so one owner's skip trace is reused across all of that owner's parcels, in any county or state.
--
-- Not included: a backfill of history for existing properties. Existing rows get history from their next change.

BEGIN;

-- 1. Upload tags on each import batch (for example "Lafayette 2026", "direct mail wave 3").
ALTER TABLE import_batches ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';

-- 2. Skip-trace results: one row per owner per skip-trace job.
--    outcome 'matched' = at least one phone found; 'no_match' = the owner was traced and no phone was found.
--    Recording no_match matters: those owners were still paid for and must not be ordered again.
CREATE TABLE IF NOT EXISTS skip_trace_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  owner_key TEXT NOT NULL,
  property_id UUID,                          -- the property the owner was traced from (no foreign key: history survives merges)
  skip_trace_job_id TEXT NOT NULL,           -- Land Portal skip trace id
  outcome TEXT NOT NULL CHECK (outcome IN ('matched', 'no_match')),
  phone_count INT NOT NULL DEFAULT 0 CHECK (phone_count >= 0),
  traced_at TIMESTAMP WITH TIME ZONE,        -- when the job finished, as reported by Land Portal
  synced_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  UNIQUE (owner_key, skip_trace_job_id)
);

CREATE INDEX IF NOT EXISTS idx_skip_trace_results_owner ON skip_trace_results (owner_key);
CREATE INDEX IF NOT EXISTS idx_skip_trace_results_job ON skip_trace_results (skip_trace_job_id);

-- 3. Phones returned by a skip trace, in Land Portal priority order (1 = Phone, 2..6 = Alt Phone 1..5).
CREATE TABLE IF NOT EXISTS skip_trace_phones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  owner_key TEXT NOT NULL,
  skip_trace_job_id TEXT NOT NULL,
  phone_number TEXT NOT NULL,                -- 10 digits, as normalised by the app
  phone_rank INT NOT NULL CHECK (phone_rank BETWEEN 1 AND 6),
  line_type TEXT,
  dnc_flags TEXT[] NOT NULL DEFAULT '{}',    -- e.g. {DNC,"DNC Litigator"}; empty when the number is clean
  UNIQUE (owner_key, skip_trace_job_id, phone_number)
);

CREATE INDEX IF NOT EXISTS idx_skip_trace_phones_owner ON skip_trace_phones (owner_key);

ALTER TABLE skip_trace_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE skip_trace_phones ENABLE ROW LEVEL SECURITY;

-- Skip-trace data is contact data: admins and data managers only, the same roles that may run Land Portal searches.
DROP POLICY IF EXISTS skip_trace_results_read ON skip_trace_results;
CREATE POLICY skip_trace_results_read ON skip_trace_results
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'data_manager')));

DROP POLICY IF EXISTS skip_trace_phones_read ON skip_trace_phones;
CREATE POLICY skip_trace_phones_read ON skip_trace_phones
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.role IN ('admin', 'data_manager')));

-- Only the server (service role) writes these tables.
GRANT SELECT ON skip_trace_results, skip_trace_phones TO authenticated;

-- The pre-order check: which of these owner keys have already been skip traced? Returns one row per owner.
CREATE OR REPLACE FUNCTION skip_traced_owner_keys(p_keys TEXT[])
RETURNS TABLE (owner_key TEXT, skip_trace_job_id TEXT, outcome TEXT, traced_at TIMESTAMP WITH TIME ZONE)
LANGUAGE sql
STABLE
AS $$
  SELECT DISTINCT ON (r.owner_key) r.owner_key, r.skip_trace_job_id, r.outcome, r.traced_at
  FROM skip_trace_results r
  WHERE r.owner_key = ANY (p_keys)
  ORDER BY r.owner_key, r.traced_at DESC NULLS LAST
$$;

GRANT EXECUTE ON FUNCTION skip_traced_owner_keys(TEXT[]) TO authenticated;

-- 4. Property change history: every change to the status and owner fields, with who made it and when.
CREATE TABLE IF NOT EXISTS property_change_history (
  id BIGSERIAL PRIMARY KEY,
  changed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  changed_by UUID,                           -- null for changes made by the server or a background job
  property_id UUID NOT NULL,                 -- no foreign key: history survives merges and deletes
  field TEXT NOT NULL CHECK (field IN ('marketing_status', 'owner_name', 'owner_key', 'mailing_address', 'mailing_city', 'mailing_state', 'mailing_zip')),
  old_value TEXT,                            -- null on the first value a property received
  new_value TEXT
);

CREATE INDEX IF NOT EXISTS idx_property_change_history_property ON property_change_history (property_id, changed_at);

CREATE OR REPLACE FUNCTION record_property_changes()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  f TEXT;
  o TEXT;
  n TEXT;
  tracked TEXT[] := ARRAY['marketing_status', 'owner_name', 'owner_key', 'mailing_address', 'mailing_city', 'mailing_state', 'mailing_zip'];
BEGIN
  FOREACH f IN ARRAY tracked LOOP
    o := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ->> f ELSE NULL END;
    n := to_jsonb(NEW) ->> f;
    IF TG_OP = 'INSERT' AND n IS NULL THEN CONTINUE; END IF;
    IF TG_OP = 'UPDATE' AND o IS NOT DISTINCT FROM n THEN CONTINUE; END IF;
    INSERT INTO property_change_history (changed_by, property_id, field, old_value, new_value)
    VALUES (auth.uid(), NEW.id, f, o, n);
  END LOOP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_properties_change_history ON properties;
CREATE TRIGGER trg_properties_change_history
  AFTER INSERT OR UPDATE ON properties
  FOR EACH ROW EXECUTE FUNCTION record_property_changes();

-- History is append-only: no update and no delete, from anyone.
CREATE OR REPLACE FUNCTION block_property_change_history_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'property_change_history is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_property_change_history_immutable ON property_change_history;
CREATE TRIGGER trg_property_change_history_immutable
  BEFORE UPDATE OR DELETE ON property_change_history
  FOR EACH ROW EXECUTE FUNCTION block_property_change_history_edits();

ALTER TABLE property_change_history ENABLE ROW LEVEL SECURITY;

-- Readable wherever the property itself is readable (migration 063).
DROP POLICY IF EXISTS property_change_history_read ON property_change_history;
CREATE POLICY property_change_history_read ON property_change_history
  FOR SELECT TO authenticated
  USING (can_see_property(property_id));

GRANT SELECT ON property_change_history TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
