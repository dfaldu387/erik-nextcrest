-- NextCrest migration 088
-- Skip-trace source tracking, wrong-number recovery and the 90-day data refresh.
--
-- 1. Provider of imported skip-trace files. skip_trace_import (migration 074) stored every result with the column default
--    'landportal', even for a Direct Skip file. The provider typed on the import is now copied to the job's results, and
--    existing imported results are corrected from skip_trace_imports.provider.
-- 2. Last skip trace per property. properties.last_skip_traced_at / last_skip_trace_provider are kept up to date from
--    skip_trace_results (by owner_key and by property_id) and backfilled. The property's own data source
--    (properties.source, e.g. land_portal) is never changed by a skip trace: the two histories stay separate.
-- 3. Phones returned by a skip trace are added to the property's phone list (property_phones), after the numbers it
--    already has, for every property of that owner. Nothing is removed or replaced: earlier numbers and their history stay.
--    A number already marked as a wrong number is not added back. DNC flags from the provider become 'dnc' suppressions.
--    property_phones.source / skip_trace_job_id record where each number came from.
-- 4. mark_phone_wrong_number(): marks one number as a wrong number (phone_suppressions 'wrong_number'). When a property is
--    left with no usable number, its marketing status becomes wrong_number so it shows in the re-skip list.
-- 5. Refresh period setting (sc_follow_up_rules.refresh_days, default 90, admin-editable like the other rules).
-- 6. refresh_candidates() / refresh_summary(): records whose data or skip trace is older than the period, never skip
--    traced, or with wrong numbers. Read-only; nothing is purchased or skip traced automatically.
--
-- Rollback: drop the functions and triggers named below; the added columns can stay (they are only read by this feature).
--   DROP TRIGGER trg_skip_trace_import_provider ON skip_trace_imports; DROP TRIGGER trg_skip_trace_results_last ON skip_trace_results;
--   DROP TRIGGER trg_skip_trace_phones_to_property ON skip_trace_phones;
--   DROP FUNCTION mark_phone_wrong_number(TEXT, UUID), refresh_candidates(TEXT, TEXT, TEXT, INT, UUID, INT), refresh_summary(INT);

BEGIN;

-- Live database: give up quickly if a table is locked by app traffic (retry later), but allow time for index builds/backfill.
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '15min';

-- ============================================================ 1. Provider of imported files
CREATE OR REPLACE FUNCTION set_skip_trace_import_provider()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE skip_trace_results
  SET provider = NEW.provider
  WHERE skip_trace_job_id = NEW.job_id AND provider IS DISTINCT FROM NEW.provider;
  UPDATE properties p
  SET last_skip_trace_provider = NEW.provider
  WHERE p.owner_key IN (SELECT r.owner_key FROM skip_trace_results r WHERE r.skip_trace_job_id = NEW.job_id)
    AND p.last_skip_traced_at IS NOT DISTINCT FROM (
      SELECT max(coalesce(r.traced_at, r.synced_at)) FROM skip_trace_results r WHERE r.owner_key = p.owner_key
    );
  RETURN NEW;
END;
$$;

-- ============================================================ 2. Last skip trace per property
ALTER TABLE properties ADD COLUMN IF NOT EXISTS last_skip_traced_at TIMESTAMPTZ;
ALTER TABLE properties ADD COLUMN IF NOT EXISTS last_skip_trace_provider TEXT;
CREATE INDEX IF NOT EXISTS idx_properties_last_skip_traced ON properties (last_skip_traced_at NULLS FIRST);
-- The "last data update" used by the refresh list.
CREATE INDEX IF NOT EXISTS idx_properties_last_data_update
  ON properties ((coalesce(last_updated_by_import_at, first_acquired_at, created_at)));
CREATE INDEX IF NOT EXISTS idx_properties_owner_key ON properties (owner_key) WHERE owner_key IS NOT NULL;

CREATE OR REPLACE FUNCTION set_property_last_skip_trace()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  WITH latest AS (
    SELECT DISTINCT ON (k.owner_key, k.property_id) k.owner_key, k.property_id, k.at, k.provider
    FROM (
      SELECT n.owner_key, n.property_id, coalesce(n.traced_at, n.synced_at, now()) AS at, n.provider FROM added n
    ) k
    ORDER BY k.owner_key, k.property_id, k.at DESC
  )
  UPDATE properties p
  SET last_skip_traced_at = l.at,
      last_skip_trace_provider = l.provider
  FROM latest l
  WHERE (p.owner_key = l.owner_key OR p.id = l.property_id)
    AND (p.last_skip_traced_at IS NULL OR p.last_skip_traced_at <= l.at);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_skip_trace_results_last ON skip_trace_results;
CREATE TRIGGER trg_skip_trace_results_last
  AFTER INSERT ON skip_trace_results
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION set_property_last_skip_trace();

DROP TRIGGER IF EXISTS trg_skip_trace_import_provider ON skip_trace_imports;
CREATE TRIGGER trg_skip_trace_import_provider
  AFTER INSERT ON skip_trace_imports
  FOR EACH ROW EXECUTE FUNCTION set_skip_trace_import_provider();

-- Backfill (data correction, nothing about the parcels changes, so the history / updated_at triggers are not fired).
UPDATE skip_trace_results r
SET provider = i.provider
FROM skip_trace_imports i
WHERE r.skip_trace_job_id = i.job_id AND r.provider IS DISTINCT FROM i.provider;

ALTER TABLE properties DISABLE TRIGGER USER;
WITH by_owner AS (
  SELECT DISTINCT ON (r.owner_key) r.owner_key, coalesce(r.traced_at, r.synced_at) AS at, r.provider
  FROM skip_trace_results r
  ORDER BY r.owner_key, coalesce(r.traced_at, r.synced_at) DESC
)
UPDATE properties p
SET last_skip_traced_at = b.at, last_skip_trace_provider = b.provider
FROM by_owner b
WHERE p.owner_key = b.owner_key AND p.last_skip_traced_at IS DISTINCT FROM b.at;
WITH by_property AS (
  SELECT DISTINCT ON (r.property_id) r.property_id, coalesce(r.traced_at, r.synced_at) AS at, r.provider
  FROM skip_trace_results r
  WHERE r.property_id IS NOT NULL
  ORDER BY r.property_id, coalesce(r.traced_at, r.synced_at) DESC
)
UPDATE properties p
SET last_skip_traced_at = b.at, last_skip_trace_provider = b.provider
FROM by_property b
WHERE p.id = b.property_id AND (p.last_skip_traced_at IS NULL OR p.last_skip_traced_at < b.at);
ALTER TABLE properties ENABLE TRIGGER USER;

-- ============================================================ 3. Skip-trace phones -> property phone list
ALTER TABLE property_phones ADD COLUMN IF NOT EXISTS source TEXT;              -- 'import' or 'skip_trace'
ALTER TABLE property_phones ADD COLUMN IF NOT EXISTS skip_trace_job_id TEXT;   -- the skip-trace job that returned it

CREATE OR REPLACE FUNCTION add_skip_trace_phones_to_properties()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO phone_numbers (phone_number)
  SELECT DISTINCT a.phone_number FROM added a
  ON CONFLICT (phone_number) DO NOTHING;

  -- Provider DNC flags: turned on, never off (same rule as imports, migration 012).
  UPDATE phone_numbers pn
  SET dnc = true
  FROM added a
  WHERE pn.phone_number = a.phone_number AND cardinality(a.dnc_flags) > 0 AND NOT pn.dnc;
  INSERT INTO phone_suppressions (phone_number_id, suppression_type, source)
  SELECT DISTINCT pn.id, 'dnc', 'skip_trace:' || a.skip_trace_job_id
  FROM added a JOIN phone_numbers pn ON pn.phone_number = a.phone_number
  WHERE cardinality(a.dnc_flags) > 0
  ON CONFLICT (phone_number_id, suppression_type) DO NOTHING;

  INSERT INTO property_phones (property_id, phone_number_id, position, source, skip_trace_job_id)
  SELECT p.id, pn.id,
         least(50, coalesce((SELECT max(x.position) FROM property_phones x WHERE x.property_id = p.id), 0) + a.phone_rank),
         'skip_trace', a.skip_trace_job_id
  FROM added a
  JOIN properties p ON p.owner_key = a.owner_key
  JOIN phone_numbers pn ON pn.phone_number = a.phone_number
  WHERE NOT EXISTS (
    SELECT 1 FROM phone_suppressions s WHERE s.phone_number_id = pn.id AND s.suppression_type = 'wrong_number'
  )
  ON CONFLICT (property_id, phone_number_id) DO NOTHING;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_skip_trace_phones_to_property ON skip_trace_phones;
CREATE TRIGGER trg_skip_trace_phones_to_property
  AFTER INSERT ON skip_trace_phones
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION add_skip_trace_phones_to_properties();

REVOKE ALL ON FUNCTION add_skip_trace_phones_to_properties() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION set_property_last_skip_trace() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION set_skip_trace_import_provider() FROM PUBLIC, anon, authenticated;

-- ============================================================ 4. Mark a wrong number
CREATE OR REPLACE FUNCTION mark_phone_wrong_number(p_phone TEXT, p_property_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_phone TEXT := right(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), 10);
  v_phone_id UUID;
  v_left INT := NULL;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in to mark wrong numbers' USING ERRCODE = '42501'; END IF;
  SELECT role INTO v_role FROM profiles WHERE id = v_uid;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager', 'marketing_user') THEN
    RAISE EXCEPTION 'Your account cannot mark wrong numbers' USING ERRCODE = '42501';
  END IF;
  IF v_phone !~ '^[0-9]{10}$' THEN RAISE EXCEPTION 'Enter a 10-digit phone number' USING ERRCODE = '22023'; END IF;
  IF p_property_id IS NOT NULL AND NOT can_see_property(p_property_id) THEN
    RAISE EXCEPTION 'Property not found' USING ERRCODE = '42501';
  END IF;

  INSERT INTO phone_numbers (phone_number) VALUES (v_phone) ON CONFLICT (phone_number) DO NOTHING;
  SELECT id INTO v_phone_id FROM phone_numbers WHERE phone_number = v_phone;
  INSERT INTO phone_suppressions (phone_number_id, suppression_type, source)
  VALUES (v_phone_id, 'wrong_number', 'manual:' || v_uid)
  ON CONFLICT (phone_number_id, suppression_type) DO NOTHING;

  IF p_property_id IS NOT NULL THEN
    -- Usable numbers left on the property: linked, and not suppressed for any reason.
    SELECT count(*) INTO v_left
    FROM property_phones pp
    WHERE pp.property_id = p_property_id
      AND NOT EXISTS (SELECT 1 FROM phone_suppressions s WHERE s.phone_number_id = pp.phone_number_id);
    IF v_left = 0 THEN
      UPDATE properties SET marketing_status = 'wrong_number'
      WHERE id = p_property_id AND coalesce(marketing_status, '') NOT IN ('opted_out', 'wrong_number');
    END IF;
  END IF;

  RETURN jsonb_build_object('phone', v_phone, 'usable_numbers_left', v_left);
END;
$$;

REVOKE ALL ON FUNCTION mark_phone_wrong_number(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION mark_phone_wrong_number(TEXT, UUID) TO authenticated;

-- ============================================================ 5. Refresh period setting
ALTER TABLE sc_follow_up_rules ADD COLUMN IF NOT EXISTS refresh_days INT NOT NULL DEFAULT 90;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sc_follow_up_rules_refresh_days_check') THEN
    ALTER TABLE sc_follow_up_rules ADD CONSTRAINT sc_follow_up_rules_refresh_days_check CHECK (refresh_days BETWEEN 7 AND 730);
  END IF;
END $$;

-- ============================================================ 6. Records that need a refresh
-- p_need: 'any' (default), 'data' (property data older than the period), 'skip' (skip trace older than the period),
--         'never_skipped', 'wrong_number'. Keyset paging by id: pass the last id of a page as p_after.
CREATE OR REPLACE FUNCTION refresh_candidates(
  p_need TEXT DEFAULT 'any',
  p_state TEXT DEFAULT NULL,
  p_county TEXT DEFAULT NULL,
  p_days INT DEFAULT NULL,
  p_after UUID DEFAULT NULL,
  p_limit INT DEFAULT 100
)
RETURNS TABLE (
  id UUID,
  apn TEXT,
  owner_name TEXT,
  owner_key TEXT,
  state TEXT,
  county TEXT,
  property_address TEXT,
  property_city TEXT,
  zip_code TEXT,
  mailing_address TEXT,
  mailing_city TEXT,
  mailing_state TEXT,
  mailing_zip TEXT,
  data_source TEXT,
  last_data_update TIMESTAMPTZ,
  last_skip_traced_at TIMESTAMPTZ,
  last_skip_trace_provider TEXT,
  phone_count INT,
  wrong_number_count INT,
  marketing_status TEXT,
  needs TEXT[]
)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  v_days INT := coalesce(p_days, (SELECT r.refresh_days FROM sc_follow_up_rules r WHERE r.id = 1), 90);
  v_cut TIMESTAMPTZ := now() - make_interval(days => greatest(v_days, 1));
  v_need TEXT := coalesce(nullif(p_need, ''), 'any');
  v_limit INT := least(greatest(coalesce(p_limit, 100), 1), 1000);
BEGIN
  IF v_need NOT IN ('any', 'data', 'skip', 'never_skipped', 'wrong_number') THEN
    RAISE EXCEPTION 'Unknown refresh filter: %', p_need USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH base AS (
    SELECT p.*,
           coalesce(p.last_updated_by_import_at, p.first_acquired_at, p.created_at) AS data_at,
           ph.total AS phones,
           ph.wrong AS wrong
    FROM properties p
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM phone_suppressions s WHERE s.phone_number_id = pp.phone_number_id AND s.suppression_type = 'wrong_number'
             ))::int AS wrong
      FROM property_phones pp WHERE pp.property_id = p.id
    ) ph
    WHERE (p_after IS NULL OR p.id > p_after)
      AND (p_state IS NULL OR p.state = p_state)
      AND (p_county IS NULL OR p.county = p_county)
  ),
  flagged AS (
    SELECT b.*,
           array_remove(ARRAY[
             CASE WHEN b.data_at < v_cut THEN 'data' END,
             CASE WHEN b.last_skip_traced_at IS NOT NULL AND b.last_skip_traced_at < v_cut THEN 'skip' END,
             CASE WHEN b.last_skip_traced_at IS NULL THEN 'never_skipped' END,
             CASE WHEN b.wrong > 0 OR b.marketing_status = 'wrong_number' THEN 'wrong_number' END
           ], NULL) AS need_list
    FROM base b
  )
  SELECT f.id, COALESCE(f.apn_raw, f.internal_id), f.owner_name, f.owner_key, f.state, f.county,
         f.address, f.city, f.zip_code, f.mailing_address, f.mailing_city, f.mailing_state, f.mailing_zip,
         f.source, f.data_at, f.last_skip_traced_at, f.last_skip_trace_provider, f.phones, f.wrong, f.marketing_status,
         f.need_list
  FROM flagged f
  WHERE CASE v_need
          WHEN 'any' THEN cardinality(f.need_list) > 0
          ELSE v_need = ANY (f.need_list)
        END
  ORDER BY f.id
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION refresh_candidates(TEXT, TEXT, TEXT, INT, UUID, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION refresh_candidates(TEXT, TEXT, TEXT, INT, UUID, INT) TO authenticated;

-- Counts for the top of the Data Refresh page. Each count is one indexed pass.
CREATE OR REPLACE FUNCTION refresh_summary(p_days INT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_days INT := coalesce(p_days, (SELECT r.refresh_days FROM sc_follow_up_rules r WHERE r.id = 1), 90);
  v_cut TIMESTAMPTZ := now() - make_interval(days => greatest(v_days, 1));
  v_out JSONB;
BEGIN
  SELECT jsonb_build_object(
    'days', v_days,
    'total', (SELECT count(*) FROM properties),
    'data_stale', (SELECT count(*) FROM properties p WHERE coalesce(p.last_updated_by_import_at, p.first_acquired_at, p.created_at) < v_cut),
    'skip_stale', (SELECT count(*) FROM properties p WHERE p.last_skip_traced_at < v_cut),
    'never_skipped', (SELECT count(*) FROM properties p WHERE p.last_skip_traced_at IS NULL),
    'wrong_number', (
      SELECT count(*) FROM (
        SELECT pp.property_id
        FROM phone_suppressions s JOIN property_phones pp ON pp.phone_number_id = s.phone_number_id
        WHERE s.suppression_type = 'wrong_number'
        UNION
        SELECT p.id FROM properties p WHERE p.marketing_status = 'wrong_number'
      ) w
      WHERE EXISTS (SELECT 1 FROM properties p WHERE p.id = w.property_id)
    )
  ) INTO v_out;
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION refresh_summary(INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION refresh_summary(INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
